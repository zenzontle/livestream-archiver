import { readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from './logger.js';
import { run } from './process.js';

export interface FinalRecording {
  filePath: string;
  thumbnailPath?: string;
}

interface PartFile {
  part: number;
  path: string;
}

export const thumbnailName = 'thumbnail.jpg';
const partPattern = /^part(\d+)\.ts$/;

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}

/** The non-empty parts in a recording folder, in the order they were recorded. */
export async function scanParts(dir: string): Promise<PartFile[]> {
  const parts: PartFile[] = [];
  for (const name of await readdir(dir)) {
    const match = partPattern.exec(name);
    if (!match) continue;
    const path = join(dir, name);
    if ((await fileSize(path)) > 0) parts.push({ part: Number(match[1]), path });
  }
  return parts.sort((a, b) => a.part - b.part);
}

async function ffmpeg(ffmpegPath: string, args: string[], log: Logger): Promise<boolean> {
  try {
    const result = await run(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
    // When joining files, ffmpeg drops everything after an unreadable one but still exits with 0.
    const truncated = /Impossible to open|Error during demuxing/.test(result.stderr);
    if (result.code === 0 && !truncated) return true;
    log.warn('ffmpeg failed', { code: result.code, stderr: result.stderr.slice(-2000) });
  } catch (error) {
    log.warn('ffmpeg could not start', { error });
  }
  return false;
}

/** Whether ffmpeg finds video in a part. */
function isReadable(ffmpegPath: string, path: string, log: Logger): Promise<boolean> {
  const args = ['-i', path, '-map', '0:v', '-frames:v', '1', '-c', 'copy', '-f', 'null', '-'];
  return ffmpeg(ffmpegPath, args, log);
}

/**
 * Joins all parts in order and remuxes them to MP4 without re-encoding.
 *
 * streamlink can't go back to the stream's start, so each part continues where the previous one
 * stopped, and the complete recording is all of them together.
 */
export async function finalizeRecording(
  dir: string,
  ffmpegPath: string,
  log: Logger,
): Promise<FinalRecording> {
  const describe = async (filePath: string) => {
    const result: FinalRecording = { filePath };
    const thumbnail = join(dir, thumbnailName);
    if ((await fileSize(thumbnail)) > 0) result.thumbnailPath = thumbnail;
    return result;
  };

  // A previous run already produced the final file (and may have deleted its sources).
  const finalMp4 = join(dir, 'recording.mp4');
  if ((await fileSize(finalMp4)) > 0) return describe(finalMp4);

  const allParts = await scanParts(dir);
  if (!allParts.length) throw new Error(`No recorded video found in ${dir}`);

  let parts = allParts;
  if (allParts.length > 1) {
    parts = [];
    for (const entry of allParts) {
      if (await isReadable(ffmpegPath, entry.path, log)) parts.push(entry);
      else log.warn('Leaving an unreadable part out of the recording', { file: entry.path });
    }
    if (!parts.length) throw new Error(`No readable video found in ${dir}`);
    log.info('Joining recording parts', { parts: parts.map(({ part }) => part) });
  }

  const [first] = parts as [PartFile];
  const listFile = join(dir, 'parts.txt');
  let input = ['-i', first.path];
  if (parts.length > 1) {
    // Relative to the list file, so folder names need no escaping.
    await writeFile(listFile, parts.map(({ part }) => `file 'part${part}.ts'\n`).join(''));
    input = ['-f', 'concat', '-i', listFile];
  }

  const temp = join(dir, 'recording.tmp.mp4');
  const output = ['-map', '0:v', '-map', '0:a?', '-c', 'copy', '-movflags', '+faststart', temp];
  const remuxed = await ffmpeg(ffmpegPath, [...input, ...output], log);
  await rm(listFile, { force: true });
  if (remuxed) {
    await rename(temp, finalMp4);
    await Promise.all(parts.map(({ path }) => rm(path, { force: true })));
    return describe(finalMp4);
  }

  await rm(temp, { force: true });
  // Uploading one part of several would pass off an incomplete recording as finished.
  if (parts.length > 1) throw new Error(`Could not join the recording parts in ${dir}`);
  log.warn('Remux to MP4 failed; uploading the original file', { file: first.path });
  return describe(first.path);
}
