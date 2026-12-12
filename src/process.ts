import { spawn } from 'node:child_process';

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Called with each complete line of stdout or stderr, for progress logging. */
  onLine?: (line: string) => void;
  /** Signal sent on abort or timeout. SIGINT lets streamlink and ffmpeg finalize their output. */
  killSignal?: NodeJS.Signals;
  /** Grace period after killSignal before SIGKILL. */
  killGraceMs?: number;
}

const maxCapture = 4 * 1024 * 1024;

/** Calls back with each complete, non-blank line of a chunked stream. */
function lineSplitter(onLine: ((line: string) => void) | undefined) {
  let pending = '';
  return {
    push(chunk: string) {
      if (!onLine) return;
      const lines = (pending + chunk).split(/\r?\n|\r/);
      pending = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) onLine(line);
    },
    flush() {
      if (pending.trim()) onLine?.(pending);
    },
  };
}

/** Runs a command without a shell and collects its output (capped at 4 MiB per stream). */
export function run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const stdoutLines = lineSplitter(options.onLine);
    const stderrLines = lineSplitter(options.onLine);
    let killTimer: NodeJS.Timeout | undefined;

    const stop = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill(options.killSignal ?? 'SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), options.killGraceMs ?? 10_000);
      killTimer.unref();
    };
    const timeout = options.timeoutMs ? setTimeout(stop, options.timeoutMs) : undefined;
    if (options.signal?.aborted) stop();
    options.signal?.addEventListener('abort', stop, { once: true });

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < maxCapture) stdout += chunk;
      stdoutLines.push(chunk);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < maxCapture) stderr += chunk;
      stderrLines.push(chunk);
    });

    const cleanup = () => {
      if (timeout) clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener('abort', stop);
    };
    child.on('error', (error) => {
      cleanup();
      reject(error);
    });
    child.on('close', (code, signal) => {
      cleanup();
      stdoutLines.flush();
      stderrLines.flush();
      resolve({ code, signal, stdout, stderr });
    });
  });
}
