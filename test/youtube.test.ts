import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../src/logger.js';
import { UploadError, type UploadJob } from '../src/uploaders/types.js';
import { YouTubeUploader, nextPacificMidnight } from '../src/uploaders/youtube.js';

const chunkSize = 256 * 1024;

interface FakeYouTube {
  received: Buffer;
  total: number;
  sessions: number;
  /** Chunk PUTs seen so far (status queries excluded). */
  chunkRequests: number;
  thumbnails: number;
  metadata?: unknown;
  /** Return true to drop the connection instead of answering this chunk. */
  dropChunk?: (index: number) => boolean;
  /** Accept only part of this chunk, like a server that stored fewer bytes than sent. */
  partialChunk?: (index: number) => boolean;
  failCreate?: { status: number; reason: string };
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function startServer(state: FakeYouTube): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const body = await readBody(request);
    const authorized = request.headers.authorization === 'Bearer test-token';
    if (!authorized) return response.writeHead(401).end();

    if (request.method === 'POST' && url.pathname === '/upload/youtube/v3/videos') {
      if (state.failCreate) {
        const { status, reason } = state.failCreate;
        return response
          .writeHead(status, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ error: { message: reason, errors: [{ reason }] } }));
      }
      state.sessions++;
      state.total = Number(request.headers['x-upload-content-length']);
      state.received = Buffer.alloc(0);
      state.metadata = JSON.parse(body.toString('utf8'));
      const { port } = server.address() as AddressInfo;
      return response
        .writeHead(200, { Location: `http://127.0.0.1:${port}/session/${state.sessions}` })
        .end();
    }

    if (request.method === 'POST' && url.pathname === '/upload/youtube/v3/thumbnails/set') {
      state.thumbnails++;
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    }

    if (request.method === 'PUT' && url.pathname === `/session/${state.sessions}`) {
      const range = request.headers['content-range'] ?? '';
      const status = () => {
        if (state.received.length === state.total) {
          return response
            .writeHead(201, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ id: 'remote-video-id' }));
        }
        const headers: Record<string, string> = {};
        if (state.received.length) headers.Range = `bytes=0-${state.received.length - 1}`;
        return response.writeHead(308, headers).end();
      };
      if (range.startsWith('bytes */')) return status();

      const index = state.chunkRequests++;
      if (state.dropChunk?.(index)) {
        request.socket.destroy();
        return;
      }
      const start = Number(/bytes (\d+)-/.exec(range)?.[1]);
      if (start !== state.received.length) return status();
      const accepted = state.partialChunk?.(index) ? body.subarray(0, body.length / 2) : body;
      state.received = Buffer.concat([state.received, accepted]);
      return status();
    }

    response.writeHead(404).end();
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    }),
  );
}

describe('YouTubeUploader', () => {
  let state: FakeYouTube;
  let server: Server;
  let baseUrl: string;
  let file: Buffer;
  let filePath: string;
  let thumbnailPath: string;

  beforeEach(async () => {
    state = { received: Buffer.alloc(0), total: 0, sessions: 0, chunkRequests: 0, thumbnails: 0 };
    ({ server, baseUrl } = await startServer(state));
    const dir = mkdtempSync(join(tmpdir(), 'upload-test-'));
    file = randomBytes(chunkSize * 4 + 1234);
    filePath = join(dir, 'recording.mp4');
    thumbnailPath = join(dir, 'part1.jpg');
    writeFileSync(filePath, file);
    writeFileSync(thumbnailPath, randomBytes(1000));
  });

  afterEach(() => {
    server.close();
  });

  const uploader = () =>
    new YouTubeUploader({
      getAccessToken: async () => 'test-token',
      log: silentLogger,
      baseUrl,
      chunkSize,
      retryDelayMs: () => 1,
    });

  const job = (overrides: Partial<UploadJob> = {}): UploadJob & { sessions: (string | null)[] } => {
    const sessions: (string | null)[] = [];
    return {
      filePath,
      thumbnailPath,
      metadata: {
        title: 'Title',
        description: 'Description',
        privacy: 'private',
        tags: ['live'],
        categoryId: '22',
      },
      onSession: (uri) => sessions.push(uri),
      onProgress: () => {},
      signal: new AbortController().signal,
      sessions,
      ...overrides,
    };
  };

  it('uploads the whole file in chunks and sets the thumbnail', async () => {
    const uploadJob = job();
    const result = await uploader().upload(uploadJob);
    expect(result).toEqual({
      remoteId: 'remote-video-id',
      url: 'https://youtu.be/remote-video-id',
    });
    expect(state.received.equals(file)).toBe(true);
    expect(state.chunkRequests).toBe(5);
    expect(state.thumbnails).toBe(1);
    expect(state.metadata).toMatchObject({
      snippet: { title: 'Title', tags: ['live'] },
      status: { privacyStatus: 'private' },
    });
    expect(uploadJob.sessions.at(-1)).toMatch(/\/session\/1$/);
  });

  it('recovers from a dropped connection by asking the server for its offset', async () => {
    state.dropChunk = (index) => index === 2;
    await uploader().upload(job());
    expect(state.received.equals(file)).toBe(true);
    expect(state.sessions).toBe(1);
  });

  it('continues from where the server says it stopped after a partial chunk', async () => {
    state.partialChunk = (index) => index === 1;
    await uploader().upload(job());
    expect(state.received.equals(file)).toBe(true);
  });

  it('resumes a saved session after a restart instead of starting over', async () => {
    const controller = new AbortController();
    const first = job({
      signal: controller.signal,
      onProgress: (sent) => {
        if (sent >= chunkSize * 2) controller.abort();
      },
    });
    await expect(uploader().upload(first)).rejects.toThrow();
    const saved = first.sessions.at(-1)!;
    const sentBefore = state.received.length;
    expect(sentBefore).toBe(chunkSize * 2);

    const requestsBefore = state.chunkRequests;
    await uploader().upload(job({ sessionUri: saved }));
    expect(state.sessions).toBe(1);
    expect(state.chunkRequests - requestsBefore).toBe(3);
    expect(state.received.equals(file)).toBe(true);
  });

  it('starts a new session when the saved one has expired', async () => {
    const uploadJob = job({ sessionUri: `${baseUrl}/session/expired` });
    await uploader().upload(uploadJob);
    expect(state.received.equals(file)).toBe(true);
    expect(uploadJob.sessions[0]).toBeNull();
  });

  it('waits for the Pacific-time quota reset when quota is exhausted', async () => {
    state.failCreate = { status: 403, reason: 'quotaExceeded' };
    const error = await uploader()
      .upload(job())
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UploadError);
    expect((error as UploadError).retryable).toBe(true);
    expect((error as UploadError).retryAfter).toBeInstanceOf(Date);
  });

  it('does not retry rejected metadata', async () => {
    state.failCreate = { status: 400, reason: 'invalidTitle' };
    const error = await uploader()
      .upload(job())
      .catch((caught: unknown) => caught);
    expect((error as UploadError).retryable).toBe(false);
  });
});

describe('nextPacificMidnight', () => {
  it('handles standard time (UTC-8)', () => {
    const now = new Date('2026-11-19T20:00:00Z');
    expect(nextPacificMidnight(now).toISOString()).toBe('2026-11-20T08:00:00.000Z');
  });

  it('handles daylight time (UTC-7)', () => {
    const now = new Date('2026-07-01T20:00:00Z');
    expect(nextPacificMidnight(now).toISOString()).toBe('2026-07-02T07:00:00.000Z');
  });

  it('uses the Pacific date, not the UTC date', () => {
    // 03:00 UTC on the 20th is still the evening of the 19th in Los Angeles.
    const now = new Date('2026-11-20T03:00:00Z');
    expect(nextPacificMidnight(now).toISOString()).toBe('2026-11-20T08:00:00.000Z');
  });
});
