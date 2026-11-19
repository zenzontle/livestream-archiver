import { join } from 'node:path';
import type { Config } from './config.js';
import { run, type RunOptions, type RunResult } from './process.js';

export type LiveStatus = 'is_live' | 'is_upcoming' | 'was_live' | 'post_live' | 'not_live';

export interface LiveInfo {
  status: LiveStatus;
  videoId?: string;
  title?: string;
  channel?: string;
  webpageUrl?: string;
  /** Unix seconds when an upcoming stream is scheduled to start. */
  releaseTimestamp?: number;
}

export type ProbeErrorKind = 'blocked' | 'unavailable' | 'failed';

export class ProbeError extends Error {
  constructor(
    message: string,
    readonly kind: ProbeErrorKind,
  ) {
    super(message);
    this.name = 'ProbeError';
  }
}

const liveStatuses = new Set<string>([
  'is_live',
  'is_upcoming',
  'was_live',
  'post_live',
  'not_live',
]);

function lastErrorLine(stderr: string): string {
  const lines = stderr.split(/\r?\n/).filter((line) => line.startsWith('ERROR:'));
  return lines.at(-1) ?? stderr.trim().split(/\r?\n/).at(-1) ?? 'yt-dlp failed';
}

/** yt-dlp prints one JSON document; anything printed before it is skipped. */
function parseJsonOutput(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse()];
  for (const candidate of candidates) {
    if (!candidate.trimStart().startsWith('{')) continue;
    try {
      return JSON.parse(candidate) as Record<string, unknown>;
    } catch {
      // Try the next candidate.
    }
  }
  throw new ProbeError('yt-dlp printed no JSON', 'failed');
}

/** Interprets the result of `yt-dlp --dump-json` on a channel's /live URL or a watch URL. */
export function parseProbeResult(result: Pick<RunResult, 'code' | 'stdout' | 'stderr'>): LiveInfo {
  if (result.code !== 0) {
    const stderr = result.stderr;
    if (/not currently live|UserNotLive/i.test(stderr)) return { status: 'not_live' };
    if (/live event will begin|premieres in|will begin in/i.test(stderr)) {
      return { status: 'is_upcoming' };
    }
    if (/confirm you.re not a bot|sign in to confirm/i.test(stderr)) {
      throw new ProbeError(lastErrorLine(stderr), 'blocked');
    }
    if (/private video|video unavailable|has been removed|members-only/i.test(stderr)) {
      throw new ProbeError(lastErrorLine(stderr), 'unavailable');
    }
    throw new ProbeError(lastErrorLine(stderr), 'failed');
  }

  const data = parseJsonOutput(result.stdout);
  // A channel page instead of a video means nothing is live or scheduled.
  if (data._type === 'playlist') return { status: 'not_live' };

  const rawStatus = typeof data.live_status === 'string' ? data.live_status : undefined;
  const status: LiveStatus =
    rawStatus && liveStatuses.has(rawStatus)
      ? (rawStatus as LiveStatus)
      : data.is_live === true
        ? 'is_live'
        : 'not_live';

  const info: LiveInfo = { status };
  if (typeof data.id === 'string') info.videoId = data.id;
  // For live streams, yt-dlp appends the current time to title; fulltitle is the original.
  const title = data.fulltitle ?? data.title;
  if (typeof title === 'string') info.title = title;
  if (typeof data.channel === 'string') info.channel = data.channel;
  if (typeof data.webpage_url === 'string') info.webpageUrl = data.webpage_url;
  if (typeof data.release_timestamp === 'number') info.releaseTimestamp = data.release_timestamp;
  return info;
}

export function watchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

export type YtDlpSettings = Pick<
  Config,
  'ytdlpPath' | 'cookiesFile' | 'jsRuntime' | 'format' | 'ytdlpExtraArgs'
>;

export interface RecordOptions {
  url: string;
  outputDir: string;
  part: number;
  signal?: AbortSignal;
  onStderrLine?: (line: string) => void;
}

export class YtDlp {
  constructor(
    private readonly settings: YtDlpSettings,
    private readonly runner: typeof run = run,
  ) {}

  private commonArgs(): string[] {
    const args = ['--no-colors', '--js-runtimes', this.settings.jsRuntime];
    if (this.settings.cookiesFile) args.push('--cookies', this.settings.cookiesFile);
    return [...args, ...this.settings.ytdlpExtraArgs];
  }

  probeArgs(url: string): string[] {
    return [
      ...this.commonArgs(),
      // A channel page that isn't live comes back as one playlist object, without listing videos.
      '--dump-single-json',
      '--flat-playlist',
      '--skip-download',
      // Lets upcoming streams return metadata (with release_timestamp) instead of an error.
      '--ignore-no-formats-error',
      '--no-playlist',
      url,
    ];
  }

  async probe(url: string, options: Pick<RunOptions, 'signal'> = {}): Promise<LiveInfo> {
    const result = await this.runner(this.settings.ytdlpPath, this.probeArgs(url), {
      ...options,
      timeoutMs: 120_000,
    });
    return parseProbeResult(result);
  }

  recordArgs(options: RecordOptions): string[] {
    return [
      ...this.commonArgs(),
      '--live-from-start',
      '--wait-for-video',
      '30',
      '--no-playlist',
      '--format',
      this.settings.format,
      '--merge-output-format',
      'mkv',
      '--write-info-json',
      '--write-thumbnail',
      '--convert-thumbnails',
      'jpg',
      '--newline',
      '--no-part',
      '--output',
      join(options.outputDir, `part${options.part}.%(ext)s`),
      options.url,
    ];
  }

  /** Records until the stream ends, yt-dlp fails, or the signal aborts (SIGINT, so files are finalized). */
  record(options: RecordOptions): Promise<RunResult> {
    const runOptions: RunOptions = { killSignal: 'SIGINT', killGraceMs: 120_000 };
    if (options.signal) runOptions.signal = options.signal;
    if (options.onStderrLine) runOptions.onStderrLine = options.onStderrLine;
    return this.runner(this.settings.ytdlpPath, this.recordArgs(options), runOptions);
  }
}
