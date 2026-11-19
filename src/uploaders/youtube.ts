import { open, readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from '../logger.js';
import { UploadError, type UploadJob, type UploadResult, type Uploader } from './types.js';

export interface YouTubeUploaderOptions {
  getAccessToken: () => Promise<string>;
  log: Logger;
  fetch?: typeof fetch;
  baseUrl?: string;
  /** Bytes per PUT; must be a multiple of 256 KiB. */
  chunkSize?: number;
  /** Consecutive failed chunks before the attempt is abandoned (and retried later). */
  maxChunkRetries?: number;
  retryDelayMs?: (failures: number) => number;
  now?: () => Date;
}

type SessionStatus =
  { kind: 'incomplete'; offset: number } | { kind: 'complete'; id: string } | { kind: 'expired' };

const chunkUnit = 256 * 1024;
const maxThumbnailBytes = 2 * 1024 * 1024;

/** The next midnight in America/Los_Angeles, when YouTube API quotas reset. */
export function nextPacificMidnight(now: Date): Date {
  const timeZone = 'America/Los_Angeles';
  const dateParts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(now);
  const part = (type: string) => Number(dateParts.find((entry) => entry.type === type)?.value);
  const hourIn = (date: Date) =>
    Number(
      new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(
        date,
      ),
    );
  // Midnight Pacific is 07:00 UTC in daylight time and 08:00 UTC in standard time.
  for (const offsetHours of [7, 8]) {
    const candidate = new Date(
      Date.UTC(part('year'), part('month') - 1, part('day') + 1, offsetHours),
    );
    if (hourIn(candidate) === 0 && candidate > now) return candidate;
  }
  return new Date(now.getTime() + 24 * 60 * 60_000);
}

interface ApiError {
  status: number;
  reason?: string;
  message: string;
}

async function readApiError(response: Response): Promise<ApiError> {
  const text = await response.text().catch(() => '');
  try {
    const body = JSON.parse(text) as {
      error?: { message?: string; errors?: { reason?: string }[] };
    };
    const error: ApiError = {
      status: response.status,
      message: body.error?.message ?? (text.slice(0, 500) || response.statusText),
    };
    const reason = body.error?.errors?.[0]?.reason;
    if (reason) error.reason = reason;
    return error;
  } catch {
    return { status: response.status, message: text.slice(0, 500) || response.statusText };
  }
}

/** Uploads to YouTube with the resumable protocol, so large files survive restarts. */
export class YouTubeUploader implements Uploader {
  private readonly fetch: typeof fetch;
  private readonly baseUrl: string;
  private readonly chunkSize: number;

  constructor(private readonly options: YouTubeUploaderOptions) {
    this.fetch = options.fetch ?? fetch;
    this.baseUrl = options.baseUrl ?? 'https://www.googleapis.com';
    this.chunkSize = options.chunkSize ?? 32 * 1024 * 1024;
    if (this.chunkSize <= 0 || this.chunkSize % chunkUnit !== 0) {
      throw new Error('chunkSize must be a positive multiple of 256 KiB');
    }
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private async authHeader(): Promise<string> {
    try {
      return `Bearer ${await this.options.getAccessToken()}`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/invalid_grant|invalid_client|unauthorized_client/i.test(message)) {
        throw new UploadError(
          `YouTube authorization is no longer valid (${message}); run the auth command again`,
          false,
        );
      }
      throw new UploadError(`Could not get a YouTube access token: ${message}`, true);
    }
  }

  private classify(error: ApiError, during: string): UploadError {
    const message = `${during} failed (${error.status}${error.reason ? ` ${error.reason}` : ''}): ${error.message}`;
    if (error.reason === 'quotaExceeded' || error.reason === 'uploadLimitExceeded') {
      return new UploadError(message, true, nextPacificMidnight(this.now()));
    }
    if (
      error.status === 401 ||
      error.status === 408 ||
      error.status === 429 ||
      error.status >= 500 ||
      error.reason === 'rateLimitExceeded' ||
      error.reason === 'userRateLimitExceeded'
    ) {
      return new UploadError(message, true);
    }
    return new UploadError(message, false);
  }

  private async createSession(job: UploadJob, size: number): Promise<string> {
    const url = `${this.baseUrl}/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`;
    const response = await this.fetch(url, {
      method: 'POST',
      headers: {
        Authorization: await this.authHeader(),
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(size),
        'X-Upload-Content-Type': 'video/*',
      },
      body: JSON.stringify({
        snippet: {
          title: job.metadata.title,
          description: job.metadata.description,
          tags: job.metadata.tags,
          categoryId: job.metadata.categoryId,
        },
        status: { privacyStatus: job.metadata.privacy, selfDeclaredMadeForKids: false },
      }),
      signal: job.signal,
    });
    if (!response.ok) throw this.classify(await readApiError(response), 'Starting the upload');
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (!location) throw new UploadError('YouTube did not return an upload session URL', true);
    return location;
  }

  private async queryStatus(session: string, size: number, signal: AbortSignal) {
    const response = await this.fetch(session, {
      method: 'PUT',
      headers: { Authorization: await this.authHeader(), 'Content-Range': `bytes */${size}` },
      signal,
    });
    return this.interpret(response, 'Checking upload progress');
  }

  private async interpret(response: Response, during: string): Promise<SessionStatus> {
    if (response.status === 200 || response.status === 201) {
      const body = (await response.json()) as { id?: string };
      if (!body.id) throw new UploadError('YouTube finished the upload without a video ID', false);
      return { kind: 'complete', id: body.id };
    }
    if (response.status === 308) {
      await response.body?.cancel();
      const range = /bytes=0-(\d+)/.exec(response.headers.get('range') ?? '');
      return { kind: 'incomplete', offset: range ? Number(range[1]) + 1 : 0 };
    }
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel();
      return { kind: 'expired' };
    }
    throw this.classify(await readApiError(response), during);
  }

  async upload(job: UploadJob): Promise<UploadResult> {
    const { size } = await stat(job.filePath);
    if (size === 0) throw new UploadError(`${job.filePath} is empty`, false);
    const log = this.options.log;
    const maxRetries = this.options.maxChunkRetries ?? 5;
    const retryDelay =
      this.options.retryDelayMs ?? ((failures: number) => Math.min(2 ** failures * 1000, 60_000));

    let session = job.sessionUri;
    let status: SessionStatus = { kind: 'expired' };
    if (session) {
      status = await this.queryStatus(session, size, job.signal);
      if (status.kind === 'expired') log.info('Upload session expired; starting over');
      else if (status.kind === 'incomplete') {
        log.info('Resuming upload', { offset: status.offset, size });
      }
    }

    const file = await open(job.filePath, 'r');
    try {
      let failures = 0;
      let sessionsStarted = 0;
      while (status.kind !== 'complete') {
        job.signal.throwIfAborted();
        if (status.kind === 'expired' || !session) {
          if (++sessionsStarted > 3) {
            throw new UploadError('YouTube keeps discarding the upload session', true);
          }
          job.onSession(null);
          session = await this.createSession(job, size);
          job.onSession(session);
          status = { kind: 'incomplete', offset: 0 };
        }
        const offset = status.offset;
        const end = Math.min(offset + this.chunkSize, size);
        const chunk = Buffer.alloc(end - offset);
        await file.read(chunk, 0, chunk.length, offset);

        try {
          const response = await this.fetch(session, {
            method: 'PUT',
            headers: {
              Authorization: await this.authHeader(),
              'Content-Range': `bytes ${offset}-${end - 1}/${size}`,
            },
            body: chunk,
            signal: job.signal,
          });
          status = await this.interpret(response, 'Uploading');
          failures = 0;
          if (status.kind === 'incomplete') job.onProgress(status.offset, size);
          continue;
        } catch (error) {
          if (job.signal.aborted) throw error;
          if (error instanceof UploadError && !error.retryable) throw error;
          if (error instanceof UploadError && error.retryAfter) throw error;
          if (++failures > maxRetries) {
            throw new UploadError(
              `Upload failed ${failures} times in a row: ${error instanceof Error ? error.message : String(error)}`,
              true,
            );
          }
          log.warn('Upload chunk failed; retrying', { error, failures, offset });
        }

        await sleep(retryDelay(failures), undefined, { signal: job.signal });
        try {
          status = await this.queryStatus(session, size, job.signal);
        } catch (error) {
          if (job.signal.aborted) throw error;
          if (error instanceof UploadError && !error.retryable) throw error;
          // Can't learn the offset right now; resend the same chunk on the next pass.
          status = { kind: 'incomplete', offset };
        }
      }

      job.onProgress(size, size);
      await this.setThumbnail(status.id, job);
      return { remoteId: status.id, url: `https://youtu.be/${status.id}` };
    } finally {
      await file.close();
    }
  }

  /** Best effort: custom thumbnails need a verified channel, so failures only log. */
  private async setThumbnail(videoId: string, job: UploadJob): Promise<void> {
    if (!job.thumbnailPath) return;
    const log = this.options.log;
    try {
      const image = await readFile(job.thumbnailPath);
      if (image.length > maxThumbnailBytes) {
        log.warn('Thumbnail is over 2 MB; skipping it', { file: job.thumbnailPath });
        return;
      }
      const ext = extname(job.thumbnailPath).toLowerCase();
      const response = await this.fetch(
        `${this.baseUrl}/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}&uploadType=media`,
        {
          method: 'POST',
          headers: {
            Authorization: await this.authHeader(),
            'Content-Type': ext === '.png' ? 'image/png' : 'image/jpeg',
          },
          body: image,
          signal: job.signal,
        },
      );
      if (!response.ok) {
        const error = await readApiError(response);
        log.warn('Could not set the thumbnail', { status: error.status, message: error.message });
      } else {
        await response.body?.cancel();
      }
    } catch (error) {
      if (job.signal.aborted) throw error;
      log.warn('Could not set the thumbnail', { error });
    }
  }
}
