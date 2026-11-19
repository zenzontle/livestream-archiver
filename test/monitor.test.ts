import { describe, expect, it } from 'vitest';
import { nextDelay } from '../src/monitor.js';

const noJitter = () => 0.5;
const intervalMs = 120_000;
const now = Date.UTC(2026, 10, 19, 12);

describe('nextDelay', () => {
  it('waits one interval normally', () => {
    expect(nextDelay({ intervalMs, now, failures: 0, random: noJitter })).toBe(intervalMs);
  });

  it('applies ±10% jitter', () => {
    expect(nextDelay({ intervalMs, now, failures: 0, random: () => 0 })).toBe(108_000);
    expect(nextDelay({ intervalMs, now, failures: 0, random: () => 1 })).toBe(132_000);
  });

  it('backs off exponentially on failures, up to 30 minutes', () => {
    expect(nextDelay({ intervalMs, now, failures: 1, random: noJitter })).toBe(240_000);
    expect(nextDelay({ intervalMs, now, failures: 3, random: noJitter })).toBe(960_000);
    expect(nextDelay({ intervalMs, now, failures: 10, random: noJitter })).toBe(1_800_000);
  });

  it('wakes up near the scheduled start of an upcoming stream', () => {
    const info = { status: 'is_upcoming' as const, releaseTimestamp: (now + 45_000) / 1000 };
    expect(nextDelay({ intervalMs, now, failures: 0, info, random: noJitter })).toBe(45_000);
  });

  it('never polls faster than every 30 seconds', () => {
    const info = { status: 'is_upcoming' as const, releaseTimestamp: now / 1000 - 600 };
    expect(nextDelay({ intervalMs, now, failures: 0, info, random: () => 0 })).toBe(30_000);
  });

  it('keeps the normal interval for streams scheduled far ahead', () => {
    const info = { status: 'is_upcoming' as const, releaseTimestamp: now / 1000 + 86_400 };
    expect(nextDelay({ intervalMs, now, failures: 0, info, random: noJitter })).toBe(intervalMs);
  });
});
