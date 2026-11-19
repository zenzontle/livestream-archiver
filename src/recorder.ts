import { mkdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { StreamRow, Store } from './db.js';
import type { Logger } from './logger.js';
import { ProbeError, watchUrl, type YtDlp } from './ytdlp.js';

export interface RecorderOptions {
  /** Debug aid: stop each recording after this many seconds and treat it as finished. */
  maxRecordSeconds?: number;
  /** How many times yt-dlp is restarted for one stream before giving up. */
  maxRestarts?: number;
  restartDelayMs?: number;
  probeRetryDelayMs?: number;
}

interface Active {
  controller: AbortController;
  done: Promise<void>;
}

const progressLogIntervalMs = 5 * 60_000;

export class Recorder {
  private readonly active = new Map<string, Active>();

  constructor(
    private readonly ytdlp: Pick<YtDlp, 'record' | 'probe'>,
    private readonly store: Store,
    private readonly log: Logger,
    /** Called once a stream has ended and its recording is complete. */
    private readonly onRecorded: (videoId: string) => void,
    private readonly options: RecorderOptions = {},
  ) {}

  isRecording(videoId: string): boolean {
    return this.active.has(videoId);
  }

  get activeCount(): number {
    return this.active.size;
  }

  /**
   * Starts recording a stream row in status "recording". With `resume`, it first checks the
   * stream is still live (used after a restart), and finishes right away if it isn't.
   */
  start(stream: StreamRow, resume = false): void {
    if (this.active.has(stream.videoId)) return;
    const controller = new AbortController();
    const log = this.log.child({ videoId: stream.videoId, channel: stream.channel });
    const done = this.loop(stream, resume, controller.signal, log)
      .catch((error: unknown) => {
        log.error('Recording failed', { error });
        this.store.updateStream(stream.videoId, {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => this.active.delete(stream.videoId));
    this.active.set(stream.videoId, { controller, done });
  }

  /** Stops every recording (yt-dlp gets SIGINT) and leaves them in "recording" to resume later. */
  async stopAll(): Promise<void> {
    const recordings = [...this.active.values()];
    for (const recording of recordings) recording.controller.abort();
    await Promise.all(recordings.map((recording) => recording.done));
  }

  private async loop(
    stream: StreamRow,
    resume: boolean,
    signal: AbortSignal,
    log: Logger,
  ): Promise<void> {
    const url = watchUrl(stream.videoId);
    const maxRestarts = this.options.maxRestarts ?? 20;
    let part = stream.parts;
    let restarts = 0;

    if (resume && !(await this.stillLive(url, signal, log))) {
      if (signal.aborted) return;
      log.info('Stream ended while the app was stopped');
      return this.finish(stream.videoId, part, log);
    }

    await mkdir(stream.outputDir, { recursive: true });
    while (!signal.aborted) {
      part++;
      this.store.updateStream(stream.videoId, { parts: part });
      log.info('Recording', { part, outputDir: stream.outputDir });

      const partController = new AbortController();
      const onAbort = () => partController.abort();
      signal.addEventListener('abort', onAbort, { once: true });
      let hitLimit = false;
      const limit = this.options.maxRecordSeconds
        ? setTimeout(() => {
            hitLimit = true;
            partController.abort();
          }, this.options.maxRecordSeconds * 1000)
        : undefined;

      let lastProgressLog = 0;
      const result = await this.ytdlp
        .record({
          url,
          outputDir: stream.outputDir,
          part,
          signal: partController.signal,
          onStderrLine: (line) => {
            if (/^(ERROR|WARNING):/.test(line)) log.warn('yt-dlp', { line });
            else if (
              line.startsWith('[download]') &&
              Date.now() - lastProgressLog > progressLogIntervalMs
            ) {
              lastProgressLog = Date.now();
              log.info('yt-dlp progress', { line });
            } else log.debug('yt-dlp', { line });
          },
        })
        .finally(() => {
          if (limit) clearTimeout(limit);
          signal.removeEventListener('abort', onAbort);
        });

      if (signal.aborted) return;
      log.info('yt-dlp exited', { part, code: result.code, signal: result.signal });
      if (hitLimit) {
        log.info('Reached maxRecordSeconds; treating the recording as finished');
        break;
      }
      if (!(await this.stillLive(url, signal, log))) break;
      if (signal.aborted) return;
      if (++restarts > maxRestarts) {
        log.error('yt-dlp keeps exiting while the stream is live; giving up on new parts', {
          restarts: maxRestarts,
        });
        break;
      }
      log.warn('Stream is still live; restarting yt-dlp', { restarts });
      try {
        await sleep(this.options.restartDelayMs ?? 10_000, undefined, { signal });
      } catch {
        return;
      }
    }
    if (signal.aborted) return;
    this.finish(stream.videoId, part, log);
  }

  private finish(videoId: string, parts: number, log: Logger): void {
    this.store.updateStream(videoId, { status: 'recorded', endedAt: new Date().toISOString() });
    log.info('Recording finished', { parts });
    this.onRecorded(videoId);
  }

  /** True while the stream is live or about to start. Repeated probe failures count as live. */
  private async stillLive(url: string, signal: AbortSignal, log: Logger): Promise<boolean> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const info = await this.ytdlp.probe(url, { signal });
        return info.status === 'is_live' || info.status === 'is_upcoming';
      } catch (error) {
        if (signal.aborted) return true;
        if (error instanceof ProbeError && error.kind === 'unavailable') return false;
        log.warn('Could not check whether the stream is still live', { error, attempt });
        try {
          await sleep(this.options.probeRetryDelayMs ?? 15_000, undefined, { signal });
        } catch {
          return true;
        }
      }
    }
    return true;
  }
}
