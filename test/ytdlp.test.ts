import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ProbeError, YtDlp, parseProbeResult } from '../src/ytdlp.js';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
const failed = (stderr: string) => ({ code: 1, stdout: '', stderr });

describe('parseProbeResult', () => {
  it('reads a live stream', () => {
    expect(parseProbeResult(ok(fixture('live.json')))).toEqual({
      status: 'is_live',
      videoId: 'abc123def45',
      title: 'Live coding',
      channel: 'Example',
      webpageUrl: 'https://www.youtube.com/watch?v=abc123def45',
    });
  });

  it('reads an upcoming stream with its start time', () => {
    const info = parseProbeResult(ok(fixture('upcoming.json')));
    expect(info.status).toBe('is_upcoming');
    expect(info.releaseTimestamp).toBe(1795000000);
  });

  it('treats a channel page as not live', () => {
    expect(parseProbeResult(ok(fixture('channel-playlist.json')))).toEqual({ status: 'not_live' });
  });

  it('passes through a finished stream', () => {
    expect(parseProbeResult(ok(fixture('was-live.json'))).status).toBe('was_live');
  });

  it('uses the last JSON line when yt-dlp prints other output first', () => {
    const stdout = `[youtube] Extracting URL\n${fixture('live.json')}`;
    expect(parseProbeResult(ok(stdout)).status).toBe('is_live');
  });

  it('maps "not currently live" errors to not_live', () => {
    const stderr = 'ERROR: [youtube:tab] @example: The channel is not currently live\n';
    expect(parseProbeResult(failed(stderr))).toEqual({ status: 'not_live' });
  });

  it('maps scheduled-start errors to is_upcoming', () => {
    const stderr = 'ERROR: [youtube] abc: This live event will begin in 3 hours.\n';
    expect(parseProbeResult(failed(stderr))).toEqual({ status: 'is_upcoming' });
  });

  it('reports bot checks as blocked', () => {
    const stderr = "ERROR: [youtube] abc: Sign in to confirm you're not a bot.\n";
    expect(() => parseProbeResult(failed(stderr))).toThrow(
      expect.objectContaining({ kind: 'blocked' }),
    );
  });

  it('reports other failures with the last error line', () => {
    const stderr = 'WARNING: something\nERROR: Unable to download webpage: timed out\n';
    try {
      parseProbeResult(failed(stderr));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ProbeError);
      expect((error as ProbeError).kind).toBe('failed');
      expect((error as ProbeError).message).toBe('ERROR: Unable to download webpage: timed out');
    }
  });
});

describe('YtDlp arguments', () => {
  const ytdlp = new YtDlp({
    ytdlpPath: 'yt-dlp',
    jsRuntime: 'node',
    format: 'bv*+ba/b',
    ytdlpExtraArgs: ['--proxy', 'socks5://proxy:1080'],
    cookiesFile: '/config/cookies.txt',
  });

  it('passes cookies, the JS runtime, and extra args to every call', () => {
    const args = ytdlp.probeArgs('https://www.youtube.com/@example/live');
    expect(args.slice(0, 7)).toEqual([
      '--no-colors',
      '--js-runtimes',
      'node',
      '--cookies',
      '/config/cookies.txt',
      '--proxy',
      'socks5://proxy:1080',
    ]);
    expect(args.at(-1)).toBe('https://www.youtube.com/@example/live');
  });

  it('records from the start into a numbered part', () => {
    const args = ytdlp.recordArgs({ url: 'https://youtu.be/x', outputDir: '/data/r', part: 2 });
    expect(args).toContain('--live-from-start');
    expect(args[args.indexOf('--output') + 1]).toMatch(/part2\.%\(ext\)s$/);
  });
});
