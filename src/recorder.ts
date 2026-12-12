import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { StreamRow, Store } from './db.js';
import type { Logger } from './logger.js';
import { scanParts, thumbnailName } from './postprocess.js';
import { ProbeError, watchUrl, type Streamlink } from './streamlink.js';

export interface RecorderOptions {
  /** Debug aid: stop each recording after this many seconds and treat it as finished. */
  maxRecordSeconds?: number;
  /** How many times in a row streamlink may exit early on one stream before giving up. */
  maxRestarts?: number;
  restartDelayMs?: number;
  /** A part that recorded for at least this long resets the restart count. */
  healthyPartMs?: number;
  /** How often to check on a stream whose broadcaster dropped out, and for how long. */
  offlinePollMs?: number;
  offlineLimitMs?: number;
  saveThumbnail?: (videoId: string, path: string) => Promise<void>;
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
    private readonly streamlink: Pick<Streamlink, 'record' | 'probe'>,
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

  /** Stops every recording (streamlink gets SIGINT) and leaves them in "recording" to resume later. */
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
    this.options
      .saveThumbnail?.(stream.videoId, join(stream.outputDir, thumbnailName))
      .catch((error: unknown) => log.warn('Could not save the thumbnail', { error }));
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
      const partStarted = Date.now();
      const result = await this.streamlink
        .record({
          url,
          outputDir: stream.outputDir,
          part,
          signal: partController.signal,
          onLine: (line) => {
            if (/^error:|^\[[^\]]+\]\[(warning|error|critical)\]/.test(line)) {
              log.warn('streamlink', { line });
            } else if (
              line.startsWith('[download]') &&
              Date.now() - lastProgressLog > progressLogIntervalMs
            ) {
              lastProgressLog = Date.now();
              log.info('streamlink progress', { line });
            } else log.debug('streamlink', { line });
          },
        })
        .finally(() => {
          if (limit) clearTimeout(limit);
          signal.removeEventListener('abort', onAbort);
        });

      // Measured before the probes below, which can take longer than the recording did.
      const ranMs = Date.now() - partStarted;
      if (signal.aborted) return;
      log.info('streamlink exited', { part, code: result.code, signal: result.signal });
      if (hitLimit) {
        log.info('Reached maxRecordSeconds; treating the recording as finished');
        break;
      }
      if (!(await this.stillLive(url, signal, log))) break;
      if (signal.aborted) return;
      // Long streams need restarts now and then, for example when YouTube's playlist URL expires.
      const healthy =
        ranMs >= (this.options.healthyPartMs ?? 60_000) &&
        (await scanParts(stream.outputDir)).some((entry) => entry.part === part);
      if (healthy) restarts = 0;
      if (++restarts > maxRestarts) {
        log.error('streamlink keeps exiting while the stream is live; giving up on new parts', {
          restarts: maxRestarts,
        });
        break;
      }
      log.warn('Stream is still live; restarting streamlink', { restarts });
      // Restarting within about 30 seconds leaves no gap, so don't wait after a healthy part.
      if (healthy) continue;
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

  /**
   * True if recording should go on, false if the stream is over. While the broadcaster has dropped
   * out, this waits for them to come back. Repeated probe failures count as live.
   */
  private async stillLive(url: string, signal: AbortSignal, log: Logger): Promise<boolean> {
    const offlineLimitMs = this.options.offlineLimitMs ?? 60 * 60_000;
    let offlineSince: number | undefined;
    let failures = 0;
    for (;;) {
      let delay: number;
      try {
        const info = await this.streamlink.probe(url, { signal });
        if (info.status === 'is_live') return true;
        if (info.status !== 'is_upcoming') return false;
        failures = 0;
        if (offlineSince === undefined) {
          offlineSince = Date.now();
          log.info('Stream is offline but has not ended; waiting for it to come back');
        } else if (Date.now() - offlineSince >= offlineLimitMs) {
          log.warn('Stream did not come back; treating it as ended');
          return false;
        }
        delay = this.options.offlinePollMs ?? 30_000;
      } catch (error) {
        if (signal.aborted) return true;
        if (error instanceof ProbeError && error.kind === 'unavailable') return false;
        failures++;
        log.warn('Could not check whether the stream is still live', { error, attempt: failures });
        delay = this.options.probeRetryDelayMs ?? 15_000;
      }
      try {
        await sleep(delay, undefined, { signal });
      } catch {
        return true;
      }
      if (failures >= 3) return true;
    }
  }
}
