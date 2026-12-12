import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig, type Config } from '../src/config.js';
import { Store } from '../src/db.js';
import { silentLogger } from '../src/logger.js';
import { Pipeline } from '../src/pipeline.js';
import { Recorder } from '../src/recorder.js';
import { UploadError, type UploadJob, type Uploader } from '../src/uploaders/types.js';
import { FakeStreamlink, waitFor } from './helpers.js';

class FakeUploader implements Uploader {
  readonly jobs: UploadJob[] = [];
  constructor(private readonly outcome: () => Error | undefined = () => undefined) {}
  async upload(job: UploadJob) {
    this.jobs.push(job);
    job.onSession('https://upload/session');
    const error = this.outcome();
    if (error) throw error;
    return { remoteId: 'yt1', url: 'https://youtu.be/yt1' };
  }
}

const live = {
  status: 'is_live' as const,
  videoId: 'v1',
  title: 'Big stream',
  channel: 'Example Official',
};

function makeConfig(dataDir: string, overrides: Record<string, unknown> = {}): Config {
  return parseConfig({
    dataDir,
    destinations: { main: { type: 'youtube', tokenFile: join(dataDir, 'token.json') } },
    channels: [
      {
        name: 'Example',
        url: 'https://www.youtube.com/@example',
        upload: [
          {
            destination: 'main',
            titleTemplate: '{title} - {channel} [{date}]',
            privacy: 'unlisted',
          },
        ],
        ...overrides,
      },
    ],
  });
}

const pipelines: Pipeline[] = [];
afterEach(async () => {
  await Promise.all(pipelines.splice(0).map((pipeline) => pipeline.stop()));
});

function setup(
  options: {
    uploader?: Uploader;
    freeBytes?: number;
    removeDir?: (dir: string) => Promise<void>;
    channel?: Record<string, unknown>;
  } = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'pipeline-'));
  const config = makeConfig(dataDir, options.channel);
  const store = new Store(':memory:', () => new Date('2026-11-19T10:00:00Z'));
  // After streamlink exits, the stream is over.
  const streamlink = new FakeStreamlink([], { status: 'was_live' });
  const uploader = options.uploader ?? new FakeUploader();
  const recorder = new Recorder(streamlink, store, silentLogger, (id) => pipeline.onRecorded(id), {
    restartDelayMs: 1,
    probeRetryDelayMs: 1,
  });
  const pipeline = new Pipeline({
    config,
    store,
    streamlink,
    recorder,
    uploaders: new Map([['main', uploader]]),
    log: silentLogger,
    freeBytes: async () => options.freeBytes ?? 100 * 1024 ** 3,
    ...(options.removeDir ? { removeDir: options.removeDir } : {}),
    finalize: async (dir) => {
      mkdirSync(dir, { recursive: true });
      return {
        filePath: join(dir, 'recording.mp4'),
        thumbnailPath: join(dir, 'thumbnail.jpg'),
      };
    },
  });
  pipelines.push(pipeline);
  return { config, store, streamlink, uploader, pipeline, recorder };
}

describe('Pipeline', () => {
  it('records a live stream, then uploads it with the channel template', async () => {
    const uploader = new FakeUploader();
    const { store, pipeline, streamlink, config } = setup({ uploader });
    await pipeline.start();
    await pipeline.onLive(config.channels[0]!, live);

    await waitFor(() => store.getStream('v1')?.status === 'done');
    expect(streamlink.recorded).toHaveLength(1);
    expect(uploader.jobs).toHaveLength(1);
    expect(uploader.jobs[0]!.metadata).toEqual({
      title: 'Big stream - Example Official [2026-11-19]',
      description: 'Recorded from https://www.youtube.com/watch?v=v1',
      privacy: 'unlisted',
      tags: [],
      categoryId: '22',
    });
    expect(store.uploadsFor('v1')[0]).toMatchObject({
      status: 'done',
      remoteId: 'yt1',
      sessionUri: null,
    });
  });

  it('ignores a stream it already knows about', async () => {
    const { store, pipeline, streamlink, config } = setup();
    await pipeline.start();
    await pipeline.onLive(config.channels[0]!, live);
    await waitFor(() => store.getStream('v1')?.status === 'done');
    await pipeline.onLive(config.channels[0]!, live);
    expect(streamlink.recorded).toHaveLength(1);
  });

  it('deletes the local files after upload when configured', async () => {
    const { store, pipeline, config } = setup({ channel: { deleteAfterUpload: true } });
    await pipeline.start();
    await pipeline.onLive(config.channels[0]!, live);
    await waitFor(() => store.getStream('v1')?.status === 'done');
    await waitFor(() => !existsSync(store.getStream('v1')!.outputDir));
  });

  it('does not re-upload when deleting the local files fails', async () => {
    const uploader = new FakeUploader();
    const { store, pipeline, config } = setup({
      uploader,
      channel: { deleteAfterUpload: true },
      removeDir: async () => {
        throw new Error('EBUSY');
      },
    });
    await pipeline.start();
    await pipeline.onLive(config.channels[0]!, live);
    await waitFor(() => store.getStream('v1')?.status === 'done');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(uploader.jobs).toHaveLength(1);
    expect(store.uploadsFor('v1')[0]!.status).toBe('done');
  });

  it('keeps record-only streams without uploading', async () => {
    const { store, pipeline, config } = setup({ channel: { upload: [] } });
    await pipeline.start();
    await pipeline.onLive(config.channels[0]!, live);
    await waitFor(() => store.getStream('v1')?.status === 'done');
    expect(store.uploadsFor('v1')).toEqual([]);
  });

  it('does not start recording when the disk is nearly full', async () => {
    const { store, pipeline, streamlink, config } = setup({ freeBytes: 1024 });
    await pipeline.onLive(config.channels[0]!, live);
    expect(store.getStream('v1')).toBeUndefined();
    expect(streamlink.recorded).toHaveLength(0);
  });

  it('schedules a retry for retryable upload errors, keeping the session', async () => {
    const uploader = new FakeUploader(() => new UploadError('quota', true, new Date('2030-01-01')));
    const { store, pipeline, config } = setup({ uploader });
    await pipeline.start();
    await pipeline.onLive(config.channels[0]!, live);
    await waitFor(() => store.uploadsFor('v1')[0]?.error === 'quota');
    expect(store.uploadsFor('v1')[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      sessionUri: 'https://upload/session',
      nextAttemptAt: '2030-01-01T00:00:00.000Z',
    });
    expect(store.getStream('v1')!.status).toBe('ready');
  });

  it('marks uploads failed on errors a retry cannot fix', async () => {
    const uploader = new FakeUploader(() => new UploadError('bad title', false));
    const { store, pipeline, config } = setup({ uploader });
    await pipeline.start();
    await pipeline.onLive(config.channels[0]!, live);
    await waitFor(() => store.uploadsFor('v1')[0]?.status === 'failed');
    expect(store.uploadsFor('v1')[0]!.error).toBe('bad title');
  });

  it('after a restart, finishes interrupted recordings and resumes uploads', async () => {
    const uploader = new FakeUploader();
    const { store, pipeline } = setup({ uploader });
    const outputDir = join(tmpdir(), 'interrupted');
    // A recording cut off by a restart, whose stream has since ended.
    store.insertStream({ videoId: 'r1', channel: 'Example', title: 'R', url: 'u', outputDir });
    // An upload cut off mid-transfer.
    store.insertStream({ videoId: 'u1', channel: 'Example', title: 'U', url: 'u', outputDir });
    store.updateStream('u1', { status: 'ready', filePath: '/data/u1.mp4' });
    store.insertUpload('u1', 'main', {
      destination: 'main',
      privacy: 'private',
      titleTemplate: '{title}',
      descriptionTemplate: '',
      tags: [],
      categoryId: '22',
    });
    store.updateUpload('u1', 'main', { status: 'uploading', sessionUri: 'https://saved' });

    await pipeline.start();
    await waitFor(
      () => store.getStream('r1')?.status === 'done' && store.getStream('u1')?.status === 'done',
    );
    const resumed = uploader.jobs.find((job) => job.filePath === '/data/u1.mp4');
    expect(resumed?.sessionUri).toBe('https://saved');
  });
});
