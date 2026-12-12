import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/db.js';
import { silentLogger } from '../src/logger.js';
import { Recorder, type RecorderOptions } from '../src/recorder.js';
import { FakeStreamlink, waitFor } from './helpers.js';

function setup(streamlink: FakeStreamlink, maxRestarts = 5, extra: RecorderOptions = {}) {
  const store = new Store(':memory:');
  const outputDir = join(mkdtempSync(join(tmpdir(), 'rec-')), 'v1');
  const stream = store.insertStream({
    videoId: 'v1',
    channel: 'Example',
    title: 'Stream',
    url: 'https://www.youtube.com/watch?v=v1',
    outputDir,
  });
  const finished: string[] = [];
  const recorder = new Recorder(streamlink, store, silentLogger, (id) => finished.push(id), {
    maxRestarts,
    restartDelayMs: 1,
    probeRetryDelayMs: 1,
    ...extra,
  });
  return { store, stream, finished, recorder };
}

describe('Recorder', () => {
  it('finishes when streamlink exits and the stream is over', async () => {
    const streamlink = new FakeStreamlink([{ status: 'was_live' }]);
    const { store, stream, finished, recorder } = setup(streamlink);
    recorder.start(stream);
    await waitFor(() => finished.length === 1);
    expect(streamlink.recorded.map((call) => call.part)).toEqual([1]);
    expect(store.getStream('v1')).toMatchObject({ status: 'recorded', parts: 1 });
    expect(store.getStream('v1')!.endedAt).not.toBeNull();
  });

  it('starts a new part when streamlink exits while the stream is still live', async () => {
    const streamlink = new FakeStreamlink([{ status: 'is_live' }, { status: 'not_live' }]);
    const { store, stream, finished, recorder } = setup(streamlink);
    recorder.start(stream);
    await waitFor(() => finished.length === 1);
    expect(streamlink.recorded.map((call) => call.part)).toEqual([1, 2]);
    expect(store.getStream('v1')!.parts).toBe(2);
  });

  it('gives up after too many restarts', async () => {
    const streamlink = new FakeStreamlink([], { status: 'is_live' });
    const { finished, stream, recorder } = setup(streamlink, 2);
    recorder.start(stream);
    await waitFor(() => finished.length === 1);
    expect(streamlink.recorded).toHaveLength(3);
  });

  it('does not count restarts after parts that recorded normally', async () => {
    const live = { status: 'is_live' as const };
    const streamlink = new FakeStreamlink([live, live, live, live, { status: 'was_live' }]);
    const { finished, stream, recorder } = setup(streamlink, 1, { healthyPartMs: 0 });
    recorder.start(stream);
    await waitFor(() => finished.length === 1);
    expect(streamlink.recorded.map((call) => call.part)).toEqual([1, 2, 3, 4, 5]);
  });

  it('gives up on parts that ran long but recorded nothing', async () => {
    const streamlink = new FakeStreamlink([], { status: 'is_live' }, false);
    const { finished, stream, recorder } = setup(streamlink, 2, { healthyPartMs: 0 });
    recorder.start(stream);
    await waitFor(() => finished.length === 1);
    expect(streamlink.recorded).toHaveLength(3);
  });

  it('does not count slow probes as recording time', async () => {
    const streamlink = new FakeStreamlink(Array.from({ length: 30 }, () => new Error('blocked')));
    const { finished, stream, recorder } = setup(streamlink, 2, {
      healthyPartMs: 100,
      probeRetryDelayMs: 50,
    });
    recorder.start(stream);
    await waitFor(() => finished.length === 1);
    expect(streamlink.recorded).toHaveLength(3);
  });

  it('waits for a broadcaster who dropped out without using up restarts', async () => {
    const offline = { status: 'is_upcoming' as const };
    const streamlink = new FakeStreamlink([
      ...Array.from({ length: 10 }, () => offline),
      { status: 'is_live' },
      { status: 'was_live' },
    ]);
    const { finished, stream, recorder } = setup(streamlink, 1, { offlinePollMs: 1 });
    recorder.start(stream);
    await waitFor(() => finished.length === 1);
    expect(streamlink.recorded.map((call) => call.part)).toEqual([1, 2]);
  });

  it('finishes when the broadcaster does not come back', async () => {
    const streamlink = new FakeStreamlink([], { status: 'is_upcoming' });
    const { finished, stream, recorder } = setup(streamlink, 5, {
      offlinePollMs: 1,
      offlineLimitMs: 20,
    });
    recorder.start(stream);
    await waitFor(() => finished.length === 1);
    expect(streamlink.recorded).toHaveLength(1);
  });

  it('keeps recording when the thumbnail cannot be saved', async () => {
    const streamlink = new FakeStreamlink([{ status: 'was_live' }]);
    const paths: string[] = [];
    const { finished, stream, recorder } = setup(streamlink, 5, {
      saveThumbnail: async (_videoId, path) => {
        paths.push(path);
        throw new Error('no thumbnail');
      },
    });
    recorder.start(stream);
    await waitFor(() => finished.length === 1);
    expect(paths).toEqual([join(stream.outputDir, 'thumbnail.jpg')]);
    expect(streamlink.recorded).toHaveLength(1);
  });

  it('when resuming, finishes without recording if the stream already ended', async () => {
    const streamlink = new FakeStreamlink([{ status: 'was_live' }]);
    const { store, stream, finished, recorder } = setup(streamlink);
    recorder.start(stream, true);
    await waitFor(() => finished.length === 1);
    expect(streamlink.recorded).toHaveLength(0);
    expect(store.getStream('v1')!.status).toBe('recorded');
  });

  it('treats repeated probe failures as still live', async () => {
    const streamlink = new FakeStreamlink([
      new Error('network'),
      new Error('network'),
      new Error('network'),
    ]);
    const { stream, finished, recorder } = setup(streamlink);
    recorder.start(stream);
    await waitFor(() => finished.length === 1);
    // First exit: three failed probes → restart; second exit: fallback not_live → done.
    expect(streamlink.recorded).toHaveLength(2);
  });
});
