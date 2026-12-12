import { describe, expect, it } from 'vitest';
import { formatUploadDate, render, youtubeDescription, youtubeTitle } from '../src/template.js';

describe('render', () => {
  it('fills known placeholders and keeps unknown ones', () => {
    expect(render('{title} on {date} {other}', { title: 'Stream', date: '2026-11-19' })).toBe(
      'Stream on 2026-11-19 {other}',
    );
  });
});

describe('formatUploadDate', () => {
  it('converts YYYYMMDD dates', () => {
    expect(formatUploadDate('20261119')).toBe('2026-11-19');
    expect(formatUploadDate('bad')).toBeUndefined();
    expect(formatUploadDate(undefined)).toBeUndefined();
  });
});

describe('YouTube limits', () => {
  it('strips angle brackets and caps titles at 100 characters', () => {
    expect(youtubeTitle('<b>Hi</b>')).toBe('bHi/b');
    expect([...youtubeTitle('🎮'.repeat(150))]).toHaveLength(100);
    expect(youtubeTitle('  <>  ')).toBe('Livestream recording');
  });

  it('caps descriptions at 5000 bytes without splitting characters', () => {
    const description = youtubeDescription('é'.repeat(3000));
    expect(Buffer.byteLength(description)).toBe(5000);
    expect(description).toBe('é'.repeat(2500));
  });
});
