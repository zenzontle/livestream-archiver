import { describe, expect, it } from 'vitest';
import { run } from '../src/process.js';

describe('run', () => {
  it('reports complete lines from stdout and stderr', async () => {
    const lines: string[] = [];
    const script = `
      process.stdout.write('out 1\\nout ');
      process.stderr.write('err 1\\n');
      setTimeout(() => process.stdout.write('2'), 20);
    `;
    await run(process.execPath, ['-e', script], { onLine: (line) => lines.push(line) });
    expect(lines.sort()).toEqual(['err 1', 'out 1', 'out 2']);
  });
});
