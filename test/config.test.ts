import { describe, expect, it } from 'vitest';
import { liveUrl, parseConfig, slugify } from '../src/config.js';

const base = {
  destinations: { main: { type: 'youtube', tokenFile: '/data/secrets/main.json' } },
  channels: [
    {
      name: 'Example',
      url: 'https://www.youtube.com/@example',
      upload: [{ destination: 'main', privacy: 'unlisted' }],
    },
  ],
};

describe('parseConfig', () => {
  it('fills defaults', () => {
    const config = parseConfig(base);
    expect(config.pollIntervalSeconds).toBe(120);
    expect(config.dataDir).toBe('/data');
    const channel = config.channels[0]!;
    expect(channel.enabled).toBe(true);
    expect(channel.deleteAfterUpload).toBe(false);
    expect(channel.upload[0]).toMatchObject({
      privacy: 'unlisted',
      titleTemplate: '{title} ({date})',
      categoryId: '22',
      tags: [],
    });
  });

  it('allows record-only channels', () => {
    const config = parseConfig({
      channels: [{ name: 'Archive', url: 'https://www.youtube.com/channel/UC123' }],
    });
    expect(config.channels[0]!.upload).toEqual([]);
  });

  it('rejects uploads to unknown destinations', () => {
    const raw = structuredClone(base);
    raw.channels[0]!.upload[0]!.destination = 'missing';
    expect(() => parseConfig(raw)).toThrow(/unknown destination "missing"/);
  });

  it('rejects non-YouTube URLs', () => {
    const raw = structuredClone(base);
    raw.channels[0]!.url = 'https://example.com/@example';
    expect(() => parseConfig(raw)).toThrow(/youtube\.com/);
  });

  it('rejects channel names that map to the same folder', () => {
    const raw = structuredClone(base);
    raw.channels.push({ ...raw.channels[0]!, name: 'example!' });
    expect(() => parseConfig(raw)).toThrow(/duplicate channel name/);
  });

  it('rejects settings from before the switch to streamlink', () => {
    const raw = { ...base, ytdlpExtraArgs: ['--proxy', 'socks5://proxy:1080'] };
    expect(() => parseConfig(raw)).toThrow(/use streamlinkExtraArgs/);
  });

  it('rejects poll intervals under 30 seconds', () => {
    expect(() => parseConfig({ ...base, pollIntervalSeconds: 5 })).toThrow(/pollIntervalSeconds/);
  });
});

describe('liveUrl', () => {
  it.each([
    ['https://www.youtube.com/@example', 'https://www.youtube.com/@example/live'],
    ['https://www.youtube.com/@example/', 'https://www.youtube.com/@example/live'],
    ['https://www.youtube.com/@example/streams', 'https://www.youtube.com/@example/live'],
    ['https://www.youtube.com/@example/live', 'https://www.youtube.com/@example/live'],
    ['https://www.youtube.com/channel/UC123?si=x', 'https://www.youtube.com/channel/UC123/live'],
  ])('%s → %s', (input, expected) => {
    expect(liveUrl(input)).toBe(expected);
  });
});

describe('slugify', () => {
  it('makes folder-safe names', () => {
    expect(slugify('Café Live! 24/7')).toBe('cafe-live-24-7');
    expect(slugify('***')).toBe('channel');
  });
});
