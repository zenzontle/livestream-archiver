import { setTimeout as sleep } from 'node:timers/promises';
import { liveUrl, type ChannelConfig } from './config.js';
import type { Logger } from './logger.js';
import { ProbeError, type LiveInfo } from './streamlink.js';

const minDelayMs = 30_000;
const maxBackoffMs = 30 * 60_000;

export interface DelayInput {
  intervalMs: number;
  now: number;
  /** Consecutive failed probes. */
  failures: number;
  info?: LiveInfo;
  random?: () => number;
}

/** How long to wait before the next probe of a channel. */
export function nextDelay({ intervalMs, now, failures, info, random = Math.random }: DelayInput) {
  let delay = intervalMs;
  if (failures > 0) {
    delay = Math.min(intervalMs * 2 ** failures, maxBackoffMs);
  } else if (info?.status === 'is_upcoming' && info.releaseTimestamp) {
    // Wake up around the scheduled start rather than a full interval later.
    delay = Math.min(intervalMs, Math.max(minDelayMs, info.releaseTimestamp * 1000 - now));
  }
  // ±10% jitter so channels don't all hit YouTube at the same moment.
  const jittered = delay * (0.9 + random() * 0.2);
  return Math.max(minDelayMs, Math.round(jittered));
}

export interface MonitorDeps {
  probe: (url: string, signal: AbortSignal) => Promise<LiveInfo>;
  onLive: (channel: ChannelConfig, info: LiveInfo & { videoId: string }) => Promise<void>;
  intervalMs: number;
  log: Logger;
}

/** Polls one channel's /live URL until the signal aborts. */
export async function monitorChannel(
  channel: ChannelConfig,
  deps: MonitorDeps,
  signal: AbortSignal,
): Promise<void> {
  const url = liveUrl(channel.url);
  const log = deps.log.child({ channel: channel.name });
  let failures = 0;
  let lastStatus: string | undefined;
  // Spread the first probes out instead of starting every channel at once.
  let delay = Math.round(Math.random() * Math.min(deps.intervalMs, 60_000));

  while (!signal.aborted) {
    try {
      await sleep(delay, undefined, { signal });
    } catch {
      return;
    }

    let info: LiveInfo | undefined;
    try {
      info = await deps.probe(url, signal);
      failures = 0;
      const key = `${info.status}:${info.videoId ?? ''}`;
      if (key !== lastStatus) {
        log.info('Channel status', {
          status: info.status,
          videoId: info.videoId,
          title: info.title,
        });
        lastStatus = key;
      }
      if (info.status === 'is_live' && info.videoId) {
        await deps.onLive(channel, { ...info, videoId: info.videoId });
      }
    } catch (error) {
      if (signal.aborted) return;
      failures++;
      const blocked = error instanceof ProbeError && error.kind === 'blocked';
      log.warn('Probe failed', {
        error,
        failures,
        hint: blocked
          ? 'YouTube is asking to confirm this is not a bot; set cookiesFile in the config'
          : undefined,
      });
    }
    const input: DelayInput = { intervalMs: deps.intervalMs, now: Date.now(), failures };
    if (info) input.info = info;
    delay = nextDelay(input);
  }
}
