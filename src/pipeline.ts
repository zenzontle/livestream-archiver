import { mkdir, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { slugify, type ChannelConfig, type Config, type UploadTarget } from './config.js';
import type { StreamRow, Store, UploadRow } from './db.js';
import type { Logger } from './logger.js';
import { monitorChannel } from './monitor.js';
import { finalizeRecording, type FinalRecording } from './postprocess.js';
import type { Recorder } from './recorder.js';
import { watchUrl, type LiveInfo, type Streamlink } from './streamlink.js';
import { formatUploadDate, render, youtubeDescription, youtubeTitle } from './template.js';
import { UploadError, type Uploader } from './uploaders/types.js';

/** Stored as JSON with each stream. */
interface RecordingMetadata {
  title?: string;
  channel?: string;
  webpageUrl?: string;
  /** Only set on recordings made before the switch from yt-dlp to streamlink. */
  description?: string;
  /** YYYYMMDD; only set on recordings made before the switch, like `description`. */
  uploadDate?: string;
}

export interface PipelineDeps {
  config: Config;
  store: Store;
  streamlink: Pick<Streamlink, 'probe'>;
  /** Built by the pipeline's owner with `pipeline.onRecorded` as its callback. */
  recorder: Recorder;
  uploaders: Map<string, Uploader>;
  log: Logger;
  finalize?: (dir: string) => Promise<FinalRecording>;
  freeBytes?: (dir: string) => Promise<number>;
  removeDir?: (dir: string) => Promise<void>;
  now?: () => Date;
}

const maxUploadAttempts = 10;
const uploadIdleCheckMs = 60_000;

export function uploadBackoffMs(attempts: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 6 * 60 * 60_000);
}

async function defaultFreeBytes(dir: string): Promise<number> {
  const stats = await statfs(dir);
  return stats.bavail * stats.bsize;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class Pipeline {
  private readonly controller = new AbortController();
  private readonly tasks: Promise<unknown>[] = [];
  private readonly finalizing = new Map<string, Promise<void>>();
  private wakeUploads: (() => void) | undefined;
  private readonly log: Logger;

  constructor(private readonly deps: PipelineDeps) {
    this.log = deps.log;
  }

  private get signal(): AbortSignal {
    return this.controller.signal;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private channel(name: string): ChannelConfig | undefined {
    return this.deps.config.channels.find((channel) => channel.name === name);
  }

  /** Resumes interrupted work, then starts channel monitors and the upload worker. */
  async start(): Promise<void> {
    await mkdir(join(this.deps.config.dataDir, 'recordings'), { recursive: true });
    this.reconcile();
    const intervalMs = this.deps.config.pollIntervalSeconds * 1000;
    for (const channel of this.deps.config.channels.filter((entry) => entry.enabled)) {
      this.tasks.push(
        monitorChannel(
          channel,
          {
            probe: (url, signal) => this.deps.streamlink.probe(url, { signal }),
            onLive: (live, info) => this.onLive(live, info),
            intervalMs,
            log: this.log,
          },
          this.signal,
        ),
      );
    }
    this.tasks.push(this.uploadWorker());
    this.log.info('Started', {
      channels: this.deps.config.channels.filter((entry) => entry.enabled).length,
    });
  }

  async stop(): Promise<void> {
    this.controller.abort();
    this.wakeUploads?.();
    await this.deps.recorder.stopAll();
    await Promise.allSettled([...this.tasks, ...this.finalizing.values()]);
  }

  reconcile(): void {
    const reset = this.deps.store.resetInterruptedUploads();
    if (reset) this.log.info('Resuming interrupted uploads', { count: reset });
    for (const stream of this.deps.store.streamsWithStatus('recording')) {
      this.log.info('Checking a recording interrupted by a restart', { videoId: stream.videoId });
      this.deps.recorder.start(stream, true);
    }
    for (const stream of this.deps.store.streamsWithStatus('recorded')) {
      this.onRecorded(stream.videoId);
    }
  }

  async onLive(channel: ChannelConfig, info: LiveInfo & { videoId: string }): Promise<void> {
    const existing = this.deps.store.getStream(info.videoId);
    if (existing) {
      if (existing.status === 'recording' && !this.deps.recorder.isRecording(info.videoId)) {
        this.deps.recorder.start(existing, true);
      }
      return;
    }

    const recordings = join(this.deps.config.dataDir, 'recordings');
    const free = await (this.deps.freeBytes ?? defaultFreeBytes)(recordings);
    const required = this.deps.config.minFreeDiskGB * 1024 ** 3;
    if (free < required) {
      this.log.error('Not enough free disk space to record; will retry on the next check', {
        channel: channel.name,
        videoId: info.videoId,
        freeGB: Math.round((free / 1024 ** 3) * 10) / 10,
        minFreeDiskGB: this.deps.config.minFreeDiskGB,
      });
      return;
    }

    const date = this.now().toISOString().slice(0, 10).replaceAll('-', '');
    const stream = this.deps.store.insertStream({
      videoId: info.videoId,
      channel: channel.name,
      title: info.title ?? info.videoId,
      url: info.webpageUrl ?? watchUrl(info.videoId),
      outputDir: join(recordings, slugify(channel.name), `${date}_${info.videoId}`),
    });
    const metadata: RecordingMetadata = {
      ...(info.title ? { title: info.title } : {}),
      ...(info.channel ? { channel: info.channel } : {}),
      ...(info.webpageUrl ? { webpageUrl: info.webpageUrl } : {}),
    };
    this.deps.store.updateStream(info.videoId, { metadata: JSON.stringify(metadata) });
    this.log.info('Livestream detected', {
      channel: channel.name,
      videoId: info.videoId,
      title: stream.title,
    });
    this.deps.recorder.start(stream);
  }

  /** Recorder callback: post-process the file and queue its uploads. */
  onRecorded = (videoId: string): void => {
    if (this.finalizing.has(videoId)) return;
    const task = this.finalize(videoId)
      .catch((error: unknown) => {
        this.log.error('Post-processing failed', { videoId, error });
        this.deps.store.updateStream(videoId, { status: 'failed', error: errorMessage(error) });
      })
      .finally(() => this.finalizing.delete(videoId));
    this.finalizing.set(videoId, task);
  };

  private async finalize(videoId: string): Promise<void> {
    const stream = this.deps.store.getStream(videoId);
    if (!stream || stream.status !== 'recorded') return;
    const finalize =
      this.deps.finalize ??
      ((dir: string) => finalizeRecording(dir, this.deps.config.ffmpegPath, this.log));
    const result = await finalize(stream.outputDir);

    const channel = this.channel(stream.channel);
    const targets = channel?.upload ?? [];
    for (const target of targets) {
      this.deps.store.insertUpload(videoId, target.destination, target);
    }
    this.deps.store.updateStream(videoId, {
      status: targets.length ? 'ready' : 'done',
      filePath: result.filePath,
      thumbnailPath: result.thumbnailPath ?? null,
      error: null,
    });
    this.log.info('Recording ready', { videoId, file: result.filePath, uploads: targets.length });
    if (!channel)
      this.log.warn('Channel is no longer in the config; nothing to upload', { videoId });
    this.wakeUploads?.();
  }

  private async uploadWorker(): Promise<void> {
    while (!this.signal.aborted) {
      const due = this.deps.store.dueUploads();
      for (const upload of due) {
        if (this.signal.aborted) return;
        await this.runUpload(upload);
      }
      if (due.length) continue;

      const next = this.deps.store.nextUploadAttempt();
      const waitMs = next
        ? Math.max(1000, Math.min(Date.parse(next) - this.now().getTime(), uploadIdleCheckMs))
        : uploadIdleCheckMs;
      const wake = new Promise<void>((resolve) => (this.wakeUploads = resolve));
      try {
        await Promise.race([sleep(waitMs, undefined, { signal: this.signal }), wake]);
      } catch {
        return;
      }
    }
  }

  private async runUpload(upload: UploadRow): Promise<void> {
    const { videoId, destination } = upload;
    const log = this.log.child({ videoId, destination });
    const stream = this.deps.store.getStream(videoId);
    const uploader = this.deps.uploaders.get(destination);
    const fail = (message: string) => {
      log.error('Upload failed permanently', { error: message });
      this.deps.store.updateUpload(videoId, destination, { status: 'failed', error: message });
    };
    if (!stream?.filePath) return fail('The recording has no final file');
    if (!uploader) return fail(`Destination "${destination}" is not configured`);

    const attempts = upload.attempts + 1;
    this.deps.store.updateUpload(videoId, destination, { status: 'uploading', attempts });
    log.info('Uploading', { file: stream.filePath, attempt: attempts });

    let lastLoggedPercent = -10;
    try {
      const job = {
        filePath: stream.filePath,
        metadata: this.metadataFor(stream, JSON.parse(upload.target) as UploadTarget),
        signal: this.signal,
        onSession: (sessionUri: string | null) =>
          this.deps.store.updateUpload(videoId, destination, { sessionUri, bytesSent: 0 }),
        onProgress: (bytesSent: number, total: number) => {
          this.deps.store.updateUpload(videoId, destination, { bytesSent });
          const percent = Math.floor((bytesSent / total) * 100);
          if (percent >= lastLoggedPercent + 10) {
            lastLoggedPercent = percent;
            log.info('Upload progress', { percent });
          }
        },
        ...(upload.sessionUri ? { sessionUri: upload.sessionUri } : {}),
        ...(stream.thumbnailPath ? { thumbnailPath: stream.thumbnailPath } : {}),
      };
      const result = await uploader.upload(job);
      this.deps.store.updateUpload(videoId, destination, {
        status: 'done',
        remoteId: result.remoteId,
        sessionUri: null,
        error: null,
      });
      log.info('Uploaded', { url: result.url });
    } catch (error) {
      if (this.signal.aborted) {
        // Shutdown: leave it pending with its session so the next start resumes it.
        this.deps.store.updateUpload(videoId, destination, { status: 'pending' });
        return;
      }
      const retryable = !(error instanceof UploadError) || error.retryable;
      if (!retryable || attempts >= maxUploadAttempts) return fail(errorMessage(error));
      const retryAt =
        error instanceof UploadError && error.retryAfter
          ? error.retryAfter
          : new Date(this.now().getTime() + uploadBackoffMs(attempts));
      log.warn('Upload failed; will retry', { error, retryAt: retryAt.toISOString() });
      this.deps.store.updateUpload(videoId, destination, {
        status: 'pending',
        error: errorMessage(error),
        nextAttemptAt: retryAt.toISOString(),
      });
      return;
    }
    // Outside the upload's try: a cleanup error must never send a finished upload back to the queue.
    await this.completeIfDone(stream);
  }

  metadataFor(stream: StreamRow, target: UploadTarget) {
    const metadata = (stream.metadata ? JSON.parse(stream.metadata) : {}) as RecordingMetadata;
    const vars = {
      title: metadata.title ?? stream.title,
      channel: metadata.channel ?? stream.channel,
      date: formatUploadDate(metadata.uploadDate) ?? stream.startedAt.slice(0, 10),
      url: metadata.webpageUrl ?? stream.url,
      videoId: stream.videoId,
      description: metadata.description ?? '',
    };
    return {
      title: youtubeTitle(render(target.titleTemplate, vars)),
      description: youtubeDescription(render(target.descriptionTemplate, vars)),
      privacy: target.privacy,
      tags: target.tags,
      categoryId: target.categoryId,
    };
  }

  private async completeIfDone(stream: StreamRow): Promise<void> {
    const uploads = this.deps.store.uploadsFor(stream.videoId);
    if (!uploads.every((upload) => upload.status === 'done')) return;
    this.deps.store.updateStream(stream.videoId, { status: 'done' });
    if (!this.channel(stream.channel)?.deleteAfterUpload) return;
    try {
      await (this.deps.removeDir ?? ((dir) => rm(dir, { recursive: true, force: true })))(
        stream.outputDir,
      );
      this.log.info('Deleted local recording after upload', { videoId: stream.videoId });
    } catch (error) {
      this.log.warn('Could not delete the local recording', {
        videoId: stream.videoId,
        outputDir: stream.outputDir,
        error,
      });
    }
  }
}
