import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { silentLogger } from '../src/logger.js';
import { finalizeRecording, scanParts } from '../src/postprocess.js';

function recordingDir(files: Record<string, string | number>): string {
  const dir = mkdtempSync(join(tmpdir(), 'recording-'));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof content === 'number' ? Buffer.alloc(content) : content);
  }
  return dir;
}

const info = (title: string) =>
  JSON.stringify({ title, upload_date: '20261119', webpage_url: 'https://youtu.be/x' });

describe('scanParts', () => {
  it('groups merged files, unmerged formats, thumbnails and info by part', async () => {
    const dir = recordingDir({
      'part1.mp4': 10,
      'part1.info.json': info('One'),
      'part1.jpg': 5,
      'part2.f299.mp4': 20,
      'part2.f140.m4a': 5,
      'part2.f299.mp4.part-Frag3': 7,
      'notes.txt': 'ignored',
    });
    const parts = await scanParts(dir);
    expect(
      parts.map(({ part, size, formats }) => ({ part, size, formats: formats.length })),
    ).toEqual([
      { part: 1, size: 10, formats: 0 },
      { part: 2, size: 25, formats: 2 },
    ]);
    expect(parts[0]!.thumbnail).toMatch(/part1\.jpg$/);
  });
});

describe('finalizeRecording', () => {
  it('uses the largest part, with its metadata and thumbnail', async () => {
    const dir = recordingDir({
      'part1.mp4': 10,
      'part1.info.json': info('Short'),
      'part2.mp4': 50,
      'part2.info.json': info('Complete'),
      'part2.jpg': 5,
    });
    // MP4 parts need no ffmpeg, so this runs without it installed.
    const result = await finalizeRecording(dir, 'ffmpeg-not-needed', silentLogger);
    expect(result.filePath).toBe(join(dir, 'part2.mp4'));
    expect(result.thumbnailPath).toBe(join(dir, 'part2.jpg'));
    expect(result.metadata).toEqual({
      title: 'Complete',
      uploadDate: '20261119',
      webpageUrl: 'https://youtu.be/x',
    });
  });

  it('reuses a final file left by an interrupted earlier run', async () => {
    const dir = recordingDir({
      'recording.mp4': 30,
      'part1.info.json': info('Done'),
      'part1.jpg': 5,
    });
    const result = await finalizeRecording(dir, 'ffmpeg-not-needed', silentLogger);
    expect(result.filePath).toBe(join(dir, 'recording.mp4'));
    expect(result.metadata.title).toBe('Done');
    expect(result.thumbnailPath).toBe(join(dir, 'part1.jpg'));
  });

  it('fails when nothing was recorded', async () => {
    const dir = recordingDir({ 'part1.info.json': info('Empty'), 'part1.mkv': 0 });
    await expect(finalizeRecording(dir, 'ffmpeg', silentLogger)).rejects.toThrow(
      /No recorded video/,
    );
  });
});
