import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/db.js';
import { silentLogger } from '../src/logger.js';
import { Recorder } from '../src/recorder.js';
import { FakeYtDlp, waitFor } from './helpers.js';

function setup(ytdlp: FakeYtDlp, maxRestarts = 5) {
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
  const recorder = new Recorder(ytdlp, store, silentLogger, (id) => finished.push(id), {
    maxRestarts,
    restartDelayMs: 1,
    probeRetryDelayMs: 1,
  });
  return { store, stream, finished, recorder };
}

describe('Recorder', () => {
  it('finishes when yt-dlp exits and the stream is over', async () => {
    const ytdlp = new FakeYtDlp([{ status: 'was_live' }]);
    const { store, stream, finished, recorder } = setup(ytdlp);
    recorder.start(stream);
    await waitFor(() => finished.length === 1);
    expect(ytdlp.recorded.map((call) => call.part)).toEqual([1]);
    expect(store.getStream('v1')).toMatchObject({ status: 'recorded', parts: 1 });
    expect(store.getStream('v1')!.endedAt).not.toBeNull();
  });

  it('starts a new part when yt-dlp exits while the stream is still live', async () => {
    const ytdlp = new FakeYtDlp([{ status: 'is_live' }, { status: 'not_live' }]);
    const { store, stream, finished, recorder } = setup(ytdlp);
    recorder.start(stream);
    await waitFor(() => finished.length === 1);
    expect(ytdlp.recorded.map((call) => call.part)).toEqual([1, 2]);
    expect(store.getStream('v1')!.parts).toBe(2);
  });

  it('gives up after too many restarts', async () => {
    const ytdlp = new FakeYtDlp([], { status: 'is_live' });
    const { finished, stream, recorder } = setup(ytdlp, 2);
    recorder.start(stream);
    await waitFor(() => finished.length === 1);
    expect(ytdlp.recorded).toHaveLength(3);
  });

  it('when resuming, finishes without recording if the stream already ended', async () => {
    const ytdlp = new FakeYtDlp([{ status: 'was_live' }]);
    const { store, stream, finished, recorder } = setup(ytdlp);
    recorder.start(stream, true);
    await waitFor(() => finished.length === 1);
    expect(ytdlp.recorded).toHaveLength(0);
    expect(store.getStream('v1')!.status).toBe('recorded');
  });

  it('treats repeated probe failures as still live', async () => {
    const ytdlp = new FakeYtDlp([new Error('network'), new Error('network'), new Error('network')]);
    const { stream, finished, recorder } = setup(ytdlp);
    recorder.start(stream);
    await waitFor(() => finished.length === 1);
    // First exit: three failed probes → restart; second exit: fallback not_live → done.
    expect(ytdlp.recorded).toHaveLength(2);
  });
});
