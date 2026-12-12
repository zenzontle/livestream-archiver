import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RunResult } from '../src/process.js';
import { parseMetadata, parseProbeLog, saveThumbnail, Streamlink } from '../src/streamlink.js';

const found =
  '[cli][info] Found matching plugin youtube for URL https://www.youtube.com/@example/live\n';
const noStreams =
  'error: No playable streams found on this URL: https://www.youtube.com/@example/live\n';
const liveLog = `${found}[plugins.youtube][debug] Using video ID: abc123def45
[plugins.youtube][debug] This video is live.
Available streams: 144p (worst), 1080p60 (best)
`;
const json = JSON.stringify({
  plugin: 'youtube',
  metadata: { id: 'abc123def45', author: 'Example', category: 'Music', title: 'Live coding' },
  streams: {},
});

const result = (code: number | null, stdout: string): RunResult => ({
  code,
  signal: null,
  stdout,
  stderr: '',
});
const refused = (reason: string) =>
  result(1, `${found}[plugins.youtube][error] Could not get video info - ${reason}\n${noStreams}`);

describe('parseProbeLog', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');

  it('recognizes a live stream', () => {
    expect(parseProbeLog(result(0, liveLog))).toEqual({ status: 'is_live' });
  });

  it('does not treat a finished stream that is still playable as live', () => {
    const log = liveLog.replace('[plugins.youtube][debug] This video is live.\n', '');
    expect(parseProbeLog(result(0, log)).status).toBe('was_live');
  });

  it('treats a channel page as not live', () => {
    expect(parseProbeLog(result(1, found + noStreams))).toEqual({ status: 'not_live' });
  });

  it.each([
    ['in 8 minutes.', 8 * 60],
    ['in 1 hour.', 3600],
    ['in 12 days.', 12 * 86_400],
    ['in a few moments.', 0],
  ])('reads the start time of a stream that will begin %s', (when, seconds) => {
    const log = refused(`LIVE_STREAM_OFFLINE: This live event will begin ${when}`);
    expect(parseProbeLog(log, now)).toEqual({
      status: 'is_upcoming',
      releaseTimestamp: now / 1000 + seconds,
    });
  });

  it('expects a stream that dropped out to come back', () => {
    expect(parseProbeLog(refused('LIVE_STREAM_OFFLINE: Offline.'))).toEqual({
      status: 'is_upcoming',
    });
  });

  it.each([
    refused('LIVE_STREAM_OFFLINE: This live stream recording is not available.'),
    result(1, `${found}error: This plugin does not support VOD content, try yt-dlp instead\n`),
    result(1, `${found}error: This plugin does not support protected videos, try yt-dlp instead\n`),
  ])('recognizes a finished stream (%#)', (output) => {
    expect(parseProbeLog(output)).toEqual({ status: 'was_live' });
  });

  it.each([
    ["LOGIN_REQUIRED: Sign in to confirm you're not a bot", 'blocked'],
    ['ERROR: This video is unavailable', 'unavailable'],
    ['LOGIN_REQUIRED: This video is private', 'unavailable'],
    ['UNPLAYABLE: Something new', 'failed'],
  ])('reports "%s" as %s', (reason, kind) => {
    expect(() => parseProbeLog(refused(reason))).toThrow(
      expect.objectContaining({ kind, message: `Could not get video info - ${reason}` }),
    );
  });

  it('fails, rather than reporting offline, when a live video has no usable streams', () => {
    const log = `${liveLog.replace(/Available.*\n/, '')}error: This plugin does not support protected videos, try yt-dlp instead\n`;
    expect(() => parseProbeLog(result(1, log))).toThrow(
      expect.objectContaining({ kind: 'failed' }),
    );
  });

  it('reports other failures with the error line', () => {
    const log = `${found}error: Unable to open URL: timed out\n`;
    expect(() => parseProbeLog(result(1, log))).toThrow('error: Unable to open URL: timed out');
  });

  it('fails when streamlink was killed by the timeout', () => {
    expect(() => parseProbeLog(result(null, found))).toThrow(
      expect.objectContaining({ kind: 'failed' }),
    );
  });
});

describe('parseMetadata', () => {
  it('reads the video details', () => {
    expect(parseMetadata(result(0, json))).toEqual({
      status: 'is_live',
      videoId: 'abc123def45',
      title: 'Live coding',
      channel: 'Example',
      webpageUrl: 'https://www.youtube.com/watch?v=abc123def45',
    });
  });

  it.each(['{"error": "No playable streams found"}', 'not json'])('fails on %s', (stdout) => {
    expect(() => parseMetadata(result(1, stdout))).toThrow(
      expect.objectContaining({ kind: 'failed' }),
    );
  });
});

describe('Streamlink', () => {
  const settings = {
    streamlinkPath: 'streamlink',
    quality: 'best',
    streamlinkExtraArgs: ['--http-proxy', 'socks5h://proxy:1080'],
    cookiesFile: '/config/cookies.txt',
  };
  const common = [
    '--http-cookies-file',
    '/config/cookies.txt',
    '--http-proxy',
    'socks5h://proxy:1080',
  ];
  const url = 'https://www.youtube.com/@example/live';

  it('passes cookies and extra args to every call', () => {
    const streamlink = new Streamlink(settings);
    const record = streamlink.recordArgs({ url, outputDir: '/data/r', part: 1 });
    for (const args of [streamlink.probeArgs(url), streamlink.metadataArgs(url), record]) {
      expect(args.slice(0, 4)).toEqual(common);
    }
  });

  it('records into a numbered part, never overwriting one', () => {
    const args = new Streamlink(settings).recordArgs({ url, outputDir: '/data/r', part: 2 });
    expect(args).toContain('--hls-live-restart');
    expect(args).not.toContain('--force');
    expect(args[args.indexOf('--output') + 1]).toBe(join('/data/r', 'part2.ts'));
    expect(args.slice(-2)).toEqual([url, 'best']);
  });

  it('asks for metadata only when the channel is live', async () => {
    const calls: string[][] = [];
    const probe = (log: RunResult) =>
      new Streamlink(settings, async (_command, args) => {
        calls.push(args);
        return args.includes('--json') ? result(0, json) : log;
      }).probe(url);

    expect((await probe(result(1, found + noStreams))).status).toBe('not_live');
    expect(calls).toHaveLength(1);
    expect((await probe(result(0, liveLog))).videoId).toBe('abc123def45');
    expect(calls).toHaveLength(3);
  });
});

describe('saveThumbnail', () => {
  it('falls back to the smaller thumbnail', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'thumbnail-')), 'thumbnail.jpg');
    const fetcher = async (input: Parameters<typeof fetch>[0]) =>
      String(input).endsWith('/hqdefault.jpg')
        ? new Response('image')
        : new Response(null, { status: 404 });
    await saveThumbnail('abc123def45', path, fetcher);
    expect(readFileSync(path, 'utf8')).toBe('image');
  });
});
