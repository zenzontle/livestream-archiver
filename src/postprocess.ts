import { readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from './logger.js';
import { run } from './process.js';

export interface RecordingMetadata {
  title?: string;
  description?: string;
  channel?: string;
  webpageUrl?: string;
  /** YYYYMMDD, as yt-dlp reports it. */
  uploadDate?: string;
}

export interface FinalRecording {
  filePath: string;
  thumbnailPath?: string;
  metadata: RecordingMetadata;
}

interface PartFiles {
  part: number;
  merged?: string;
  /** Separate video/audio downloads that yt-dlp never got to merge. */
  formats: string[];
  thumbnail?: string;
  infoJson?: string;
  size: number;
}

const videoExtensions = new Set(['mkv', 'mp4', 'webm', 'm4a', 'ts', 'mov', 'opus', 'weba', 'aac']);
const thumbnailExtensions = new Set(['jpg', 'jpeg', 'png', 'webp']);
const partPattern = /^part(\d+)\.(?:(f[\w-]+)\.)?([a-z0-9]+)$/i;
const infoPattern = /^part(\d+)\.info\.json$/i;

/** Groups the files yt-dlp left in a recording folder by part number. */
export async function scanParts(dir: string): Promise<PartFiles[]> {
  const parts = new Map<number, PartFiles>();
  const get = (part: number) => {
    let entry = parts.get(part);
    if (!entry) {
      entry = { part, formats: [], size: 0 };
      parts.set(part, entry);
    }
    return entry;
  };

  for (const name of await readdir(dir)) {
    const info = infoPattern.exec(name);
    if (info) {
      get(Number(info[1])).infoJson = join(dir, name);
      continue;
    }
    const match = partPattern.exec(name);
    if (!match) continue;
    const [, partText, formatId, rawExt] = match;
    const ext = rawExt!.toLowerCase();
    const entry = get(Number(partText));
    const path = join(dir, name);
    if (thumbnailExtensions.has(ext)) {
      if (!entry.thumbnail || ext === 'jpg') entry.thumbnail = path;
      continue;
    }
    if (!videoExtensions.has(ext)) continue;
    const { size } = await stat(path);
    if (size === 0) continue;
    if (formatId) entry.formats.push(path);
    else entry.merged = path;
  }

  for (const entry of parts.values()) {
    // A merged file supersedes its format files, which yt-dlp normally deletes after merging.
    if (entry.merged) entry.formats = [];
    const files = entry.merged ? [entry.merged] : entry.formats;
    for (const file of files) entry.size += (await stat(file)).size;
  }
  return [...parts.values()].sort((a, b) => a.part - b.part);
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}

async function readMetadata(path: string | undefined): Promise<RecordingMetadata> {
  if (!path) return {};
  try {
    const data = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    const metadata: RecordingMetadata = {};
    const title = data.fulltitle ?? data.title;
    if (typeof title === 'string') metadata.title = title;
    if (typeof data.description === 'string') metadata.description = data.description;
    if (typeof data.channel === 'string') metadata.channel = data.channel;
    if (typeof data.webpage_url === 'string') metadata.webpageUrl = data.webpage_url;
    if (typeof data.upload_date === 'string') metadata.uploadDate = data.upload_date;
    return metadata;
  } catch {
    return {};
  }
}

async function ffmpeg(ffmpegPath: string, args: string[], log: Logger): Promise<boolean> {
  try {
    const result = await run(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
    if (result.code === 0) return true;
    log.warn('ffmpeg failed', { code: result.code, stderr: result.stderr.slice(-2000) });
  } catch (error) {
    log.warn('ffmpeg could not start', { error });
  }
  return false;
}

/**
 * Picks the most complete part, merges unmerged video/audio if needed, and remuxes to MP4.
 *
 * Every part is recorded with --live-from-start, so a restarted part normally covers the
 * stream from its beginning again; the largest part is the most complete one.
 */
export async function finalizeRecording(
  dir: string,
  ffmpegPath: string,
  log: Logger,
): Promise<FinalRecording> {
  const allParts = await scanParts(dir);
  const describe = async (filePath: string, from: PartFiles | undefined) => {
    const result: FinalRecording = { filePath, metadata: await readMetadata(from?.infoJson) };
    const thumbnail = from?.thumbnail ?? allParts.find((entry) => entry.thumbnail)?.thumbnail;
    if (thumbnail) result.thumbnailPath = thumbnail;
    return result;
  };

  // A previous run already produced the final file (and may have deleted its source).
  const finalMp4 = join(dir, 'recording.mp4');
  if ((await fileSize(finalMp4)) > 0) {
    return describe(finalMp4, allParts.find((entry) => entry.infoJson) ?? allParts[0]);
  }

  const parts = allParts.filter((entry) => entry.size > 0);
  const best = parts.reduce<PartFiles | undefined>(
    (current, entry) => (!current || entry.size > current.size ? entry : current),
    undefined,
  );
  if (!best) throw new Error(`No recorded video found in ${dir}`);
  if (parts.length > 1) {
    log.info('Using the largest of several recording parts', {
      part: best.part,
      parts: parts.map(({ part, size }) => ({ part, size })),
    });
  }

  let source = best.merged;
  if (!source) {
    const merged = join(dir, `part${best.part}.mkv`);
    const inputs = best.formats.flatMap((file) => ['-i', file]);
    const maps = best.formats.flatMap((_, index) => ['-map', String(index)]);
    if (!(await ffmpeg(ffmpegPath, [...inputs, ...maps, '-c', 'copy', merged], log))) {
      throw new Error(`Could not merge the video and audio of part ${best.part} in ${dir}`);
    }
    await Promise.all(best.formats.map((file) => rm(file, { force: true })));
    source = merged;
  }

  let filePath = source;
  if (!source.toLowerCase().endsWith('.mp4')) {
    const temp = join(dir, 'recording.tmp.mp4');
    if (
      await ffmpeg(
        ffmpegPath,
        ['-i', source, '-map', '0', '-c', 'copy', '-movflags', '+faststart', temp],
        log,
      )
    ) {
      await rename(temp, finalMp4);
      await rm(source, { force: true });
      filePath = finalMp4;
    } else {
      await rm(temp, { force: true });
      log.warn('Remux to MP4 failed; uploading the original file', { file: source });
    }
  }

  return describe(filePath, best);
}
