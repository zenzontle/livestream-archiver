import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { silentLogger } from '../src/logger.js';
import type { run } from '../src/process.js';
import { finalizeRecording, scanParts } from '../src/postprocess.js';

function recordingDir(files: Record<string, string | number>): string {
  const dir = mkdtempSync(join(tmpdir(), 'recording-'));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof content === 'number' ? Buffer.alloc(content) : content);
  }
  return dir;
}

// FFMPEG_PATH lets these run where ffmpeg isn't on the PATH.
const ffmpeg = process.env.FFMPEG_PATH ?? 'ffmpeg';
const hasFfmpeg = spawnSync(ffmpeg, ['-version']).status === 0;

function encode(dir: string, name: string, seconds: number): void {
  const { status, stderr } = spawnSync(
    ffmpeg,
    [
      ...['-f', 'lavfi', '-i', `testsrc=size=320x240:rate=10:duration=${seconds}`],
      ...['-f', 'lavfi', '-i', `sine=duration=${seconds}`],
      ...['-c:v', 'mpeg2video', '-c:a', 'aac', '-f', 'mpegts', join(dir, name)],
    ],
    { encoding: 'utf8' },
  );
  if (status !== 0) throw new Error(stderr);
}

function durationSeconds(path: string): number {
  const { stderr } = spawnSync(ffmpeg, ['-i', path], { encoding: 'utf8' });
  const [, h, m, s] = /Duration: (\d+):(\d+):([\d.]+)/.exec(stderr)!;
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
}

describe('scanParts', () => {
  it('lists non-empty parts in recording order', async () => {
    const dir = recordingDir({
      'part10.ts': 5,
      'part2.ts': 20,
      'part1.ts': 10,
      'part3.ts': 0,
      'thumbnail.jpg': 5,
      'notes.txt': 'ignored',
    });
    expect((await scanParts(dir)).map(({ part }) => part)).toEqual([1, 2, 10]);
  });
});

describe('finalizeRecording', () => {
  it('reuses a final file left by an interrupted earlier run', async () => {
    const dir = recordingDir({ 'recording.mp4': 30, 'part1.ts': 10, 'thumbnail.jpg': 5 });
    const result = await finalizeRecording(dir, 'ffmpeg-not-needed', silentLogger);
    expect(result).toEqual({
      filePath: join(dir, 'recording.mp4'),
      thumbnailPath: join(dir, 'thumbnail.jpg'),
    });
  });

  it('fails when nothing was recorded', async () => {
    const dir = recordingDir({ 'part1.ts': 0, 'thumbnail.jpg': 5 });
    await expect(finalizeRecording(dir, ffmpeg, silentLogger)).rejects.toThrow(/No recorded video/);
  });

  it('keeps a single part as recorded when it cannot be remuxed', async () => {
    const dir = recordingDir({ 'part1.ts': 10 });
    const result = await finalizeRecording(dir, 'missing-ffmpeg', silentLogger);
    expect(result).toEqual({ filePath: join(dir, 'part1.ts') });
  });

  it('fails without deleting anything when several parts cannot be joined', async () => {
    const dir = recordingDir({ 'part1.ts': 10, 'part2.ts': 20 });
    await expect(finalizeRecording(dir, 'missing-ffmpeg', silentLogger)).rejects.toThrow();
    expect((await scanParts(dir)).map(({ part }) => part)).toEqual([1, 2]);
  });

  // Stands in for ffmpeg, so these also run in CI, which doesn't have it.
  function fakeFfmpeg(options: { codecs?: Record<string, string>; joinStderr?: string } = {}) {
    const joined: string[] = [];
    const runner: typeof run = async (_command, args) => {
      const input = args[args.indexOf('-i') + 1]!;
      let stderr = options.joinStderr ?? '';
      if (args.at(-1) === '-') {
        const video = options.codecs?.[basename(input)] ?? 'h264';
        stderr = `Stream #0:0: Video: ${video} (High)\nStream #0:1: Audio: aac (LC)\nOutput #0`;
      } else {
        joined.push(readFileSync(input, 'utf8'));
        writeFileSync(args.at(-1)!, 'mp4');
      }
      return { code: 0, signal: null, stdout: '', stderr };
    };
    return { runner, joined };
  }

  it('joins parts in order, then deletes them', async () => {
    const dir = recordingDir({ 'part1.ts': 10, 'part2.ts': 20, 'part10.ts': 5 });
    const { runner, joined } = fakeFfmpeg();
    const result = await finalizeRecording(dir, 'ffmpeg', silentLogger, runner);
    expect(joined).toEqual([`file 'part1.ts'\nfile 'part2.ts'\nfile 'part10.ts'\n`]);
    expect(readFileSync(result.filePath, 'utf8')).toBe('mp4');
    expect(readdirSync(dir)).toEqual(['recording.mp4']);
  });

  it('keeps the parts when ffmpeg drops some but exits with 0', async () => {
    const dir = recordingDir({ 'part1.ts': 10, 'part2.ts': 20 });
    const { runner } = fakeFfmpeg({ joinStderr: "Impossible to open 'part2.ts'" });
    await expect(finalizeRecording(dir, 'ffmpeg', silentLogger, runner)).rejects.toThrow(
      /Could not join/,
    );
    expect(readdirSync(dir).sort()).toEqual(['part1.ts', 'part2.ts']);
  });

  it('refuses to join parts with different codecs', async () => {
    const dir = recordingDir({ 'part1.ts': 10, 'part2.ts': 20 });
    const { runner } = fakeFfmpeg({ codecs: { 'part2.ts': 'hevc' } });
    await expect(finalizeRecording(dir, 'ffmpeg', silentLogger, runner)).rejects.toThrow(/differ/);
    expect(readdirSync(dir).sort()).toEqual(['part1.ts', 'part2.ts']);
  });

  it.runIf(hasFfmpeg)('joins every readable part into one MP4', async () => {
    const dir = recordingDir({ 'part2.ts': 'not a video' });
    encode(dir, 'part1.ts', 2);
    encode(dir, 'part3.ts', 3);
    const result = await finalizeRecording(dir, ffmpeg, silentLogger);
    expect(result.filePath).toBe(join(dir, 'recording.mp4'));
    expect(durationSeconds(result.filePath)).toBeCloseTo(5, 0);
    expect(existsSync(join(dir, 'part1.ts'))).toBe(false);
    expect(existsSync(join(dir, 'part3.ts'))).toBe(false);
    expect(existsSync(join(dir, 'part2.ts'))).toBe(true);
  });
});
