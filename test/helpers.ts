import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { RunResult } from '../src/process.js';
import type { LiveInfo, RecordOptions } from '../src/streamlink.js';

/** Polls until the condition holds, failing after the timeout. */
export async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await sleep(5);
  }
}

/** A streamlink stand-in: probes answer from a queue, recordings finish immediately. */
export class FakeStreamlink {
  readonly recorded: RecordOptions[] = [];
  readonly probed: string[] = [];

  constructor(
    public probeAnswers: (LiveInfo | Error)[] = [],
    private fallback: LiveInfo = { status: 'not_live' },
    private writesOutput = true,
  ) {}

  async probe(url: string): Promise<LiveInfo> {
    this.probed.push(url);
    const answer = this.probeAnswers.shift() ?? this.fallback;
    if (answer instanceof Error) throw answer;
    return answer;
  }

  async record(options: RecordOptions): Promise<RunResult> {
    this.recorded.push(options);
    if (this.writesOutput) {
      await writeFile(join(options.outputDir, `part${options.part}.ts`), 'video');
    }
    return { code: 0, signal: null, stdout: '', stderr: '' };
  }
}
