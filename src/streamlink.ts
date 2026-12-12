import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from './config.js';
import { run, type RunOptions, type RunResult } from './process.js';

export type LiveStatus = 'is_live' | 'is_upcoming' | 'was_live' | 'not_live';

export interface LiveInfo {
  status: LiveStatus;
  videoId?: string;
  title?: string;
  channel?: string;
  webpageUrl?: string;
  /** Unix seconds when an upcoming stream is scheduled to start (approximate). */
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

type Output = Pick<RunResult, 'code' | 'stdout' | 'stderr'>;

const unitSeconds: Record<string, number> = { minute: 60, hour: 3600, day: 86_400 };

/** Turns "This live event will begin in 8 minutes." into a start time. */
function parseUpcoming(reason: string, now: number): LiveInfo {
  const match = /\bin (\d+) (minute|hour|day)s?\b/i.exec(reason);
  if (match) {
    const seconds = Number(match[1]) * unitSeconds[match[2]!.toLowerCase()]!;
    return { status: 'is_upcoming', releaseTimestamp: Math.floor(now / 1000) + seconds };
  }
  // "in a few moments" or "shortly": due now.
  if (/moments|shortly/i.test(reason)) {
    return { status: 'is_upcoming', releaseTimestamp: Math.floor(now / 1000) };
  }
  return { status: 'is_upcoming' };
}

/**
 * Interprets streamlink's debug log for a channel's /live URL or a watch URL. The log is used
 * because `--json` reports a bot check, a scheduled stream, and an offline channel all as
 * "No playable streams found".
 */
export function parseProbeLog(result: Output, now = Date.now()): LiveInfo {
  const output = `${result.stdout}\n${result.stderr}`;
  const refusal = /Could not get video info - (\w+): (.*)/.exec(output);
  if (refusal) {
    const [message, status, reason] = refusal as unknown as [string, string, string];
    if (/not a bot|sign in to confirm/i.test(reason)) throw new ProbeError(message, 'blocked');
    if (/will begin|premieres? /i.test(reason)) return parseUpcoming(reason, now);
    if (/recording is not available|has ended/i.test(reason)) return { status: 'was_live' };
    // Offline without an end notice: the broadcaster may have dropped out and can come back.
    if (status === 'LIVE_STREAM_OFFLINE') return { status: 'is_upcoming' };
    if (/private|unavailable|removed|members[- ]only|terminated/i.test(reason)) {
      throw new ProbeError(message, 'unavailable');
    }
    throw new ProbeError(message, 'failed');
  }

  const isLive = output.includes('This video is live.');
  if (result.code === 0) return { status: isLive ? 'is_live' : 'was_live' };
  if (!isLive) {
    if (/does not support (protected videos|VOD content)/.test(output)) {
      return { status: 'was_live' };
    }
    // A channel page instead of a video means nothing is live or scheduled.
    if (output.includes('No playable streams found')) return { status: 'not_live' };
  }
  const lines = output.split(/\r?\n/).filter((line) => line.trim());
  const error = lines.filter((line) => /^error:|\[error\]/.test(line)).at(-1);
  throw new ProbeError(error ?? lines.at(-1) ?? 'streamlink failed', 'failed');
}

/** Reads the video's details from `streamlink --json`. */
export function parseMetadata(result: Output): LiveInfo & { videoId: string } {
  let data: { error?: unknown; metadata?: Record<string, unknown> };
  try {
    data = JSON.parse(result.stdout) as typeof data;
  } catch {
    throw new ProbeError('streamlink printed no JSON', 'failed');
  }
  const { id, title, author } = data.metadata ?? {};
  if (typeof id !== 'string') {
    const message = typeof data.error === 'string' ? data.error : 'streamlink found no video ID';
    throw new ProbeError(message, 'failed');
  }
  return {
    status: 'is_live',
    videoId: id,
    webpageUrl: watchUrl(id),
    ...(typeof title === 'string' ? { title } : {}),
    ...(typeof author === 'string' ? { channel: author } : {}),
  };
}

export function watchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

export type StreamlinkSettings = Pick<
  Config,
  'streamlinkPath' | 'cookiesFile' | 'quality' | 'streamlinkExtraArgs'
>;

export interface RecordOptions {
  url: string;
  outputDir: string;
  part: number;
  signal?: AbortSignal;
  onLine?: (line: string) => void;
}

export class Streamlink {
  constructor(
    private readonly settings: StreamlinkSettings,
    private readonly runner: typeof run = run,
  ) {}

  private commonArgs(): string[] {
    const args = this.settings.cookiesFile
      ? ['--http-cookies-file', this.settings.cookiesFile]
      : [];
    return [...args, ...this.settings.streamlinkExtraArgs];
  }

  probeArgs(url: string): string[] {
    return [...this.commonArgs(), '--loglevel', 'debug', url];
  }

  metadataArgs(url: string): string[] {
    return [...this.commonArgs(), '--json', url];
  }

  async probe(url: string, options: Pick<RunOptions, 'signal'> = {}): Promise<LiveInfo> {
    const runOptions: RunOptions = { ...options, timeoutMs: 120_000 };
    const { streamlinkPath } = this.settings;
    const info = parseProbeLog(await this.runner(streamlinkPath, this.probeArgs(url), runOptions));
    if (info.status !== 'is_live') return info;
    return parseMetadata(await this.runner(streamlinkPath, this.metadataArgs(url), runOptions));
  }

  recordArgs(options: RecordOptions): string[] {
    return [
      ...this.commonArgs(),
      // Starts as far back as YouTube's playlist goes, which is about 30 seconds.
      '--hls-live-restart',
      '--progress',
      'force',
      // Without --force, so streamlink refuses to overwrite an existing part.
      '--output',
      join(options.outputDir, `part${options.part}.ts`),
      options.url,
      this.settings.quality,
    ];
  }

  /** Records until the stream ends, streamlink fails, or the signal aborts (SIGINT closes the file cleanly). */
  record(options: RecordOptions): Promise<RunResult> {
    const runOptions: RunOptions = { killSignal: 'SIGINT', killGraceMs: 120_000 };
    if (options.signal) runOptions.signal = options.signal;
    if (options.onLine) runOptions.onLine = options.onLine;
    return this.runner(this.settings.streamlinkPath, this.recordArgs(options), runOptions);
  }
}

/** Saves the video's thumbnail; streamlink doesn't download it. */
export async function saveThumbnail(
  videoId: string,
  path: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  // maxresdefault doesn't exist for every video; hqdefault does.
  for (const name of ['maxresdefault', 'hqdefault']) {
    const url = `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/${name}.jpg`;
    const response = await fetcher(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) continue;
    await writeFile(path, Buffer.from(await response.arrayBuffer()));
    return;
  }
  throw new Error('YouTube returned no thumbnail');
}
