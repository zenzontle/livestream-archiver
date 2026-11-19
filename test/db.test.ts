import { describe, expect, it } from 'vitest';
import { Store } from '../src/db.js';

function store(now = () => new Date('2026-11-19T12:00:00Z')) {
  const db = new Store(':memory:', now);
  db.insertStream({
    videoId: 'v1',
    channel: 'Example',
    title: 'Stream',
    url: 'https://www.youtube.com/watch?v=v1',
    outputDir: '/data/recordings/example/v1',
  });
  return db;
}

describe('Store', () => {
  it('creates streams in the recording state', () => {
    const db = store();
    expect(db.getStream('v1')).toMatchObject({ status: 'recording', parts: 0, filePath: null });
    expect(db.streamsWithStatus('recording').map((row) => row.videoId)).toEqual(['v1']);
  });

  it('updates only the given fields, and can clear them', () => {
    const db = store();
    db.updateStream('v1', { status: 'ready', filePath: '/x.mp4', error: 'old' });
    db.updateStream('v1', { error: null });
    expect(db.getStream('v1')).toMatchObject({ status: 'ready', filePath: '/x.mp4', error: null });
  });

  it('queues each destination once', () => {
    const db = store();
    db.insertUpload('v1', 'main', { privacy: 'private' });
    db.insertUpload('v1', 'main', { privacy: 'public' });
    const uploads = db.uploadsFor('v1');
    expect(uploads).toHaveLength(1);
    expect(JSON.parse(uploads[0]!.target)).toEqual({ privacy: 'private' });
  });

  it('only returns uploads whose retry time has passed', () => {
    let now = new Date('2026-11-19T12:00:00Z');
    const db = store(() => now);
    db.insertUpload('v1', 'main', {});
    db.updateUpload('v1', 'main', { nextAttemptAt: '2026-11-19T13:00:00.000Z' });
    expect(db.dueUploads()).toEqual([]);
    expect(db.nextUploadAttempt()).toBe('2026-11-19T13:00:00.000Z');
    now = new Date('2026-11-19T13:00:01Z');
    expect(db.dueUploads()).toHaveLength(1);
  });

  it('puts interrupted uploads back in the queue and keeps their session', () => {
    const db = store();
    db.insertUpload('v1', 'main', {});
    db.updateUpload('v1', 'main', { status: 'uploading', sessionUri: 'https://session' });
    expect(db.resetInterruptedUploads()).toBe(1);
    expect(db.uploadsFor('v1')[0]).toMatchObject({
      status: 'pending',
      sessionUri: 'https://session',
    });
  });
});
