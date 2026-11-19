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
  /** Called with each complete stderr line, for progress logging. */
  onStderrLine?: (line: string) => void;
  /** Signal sent on abort or timeout. SIGINT lets yt-dlp and ffmpeg finalize their output. */
  killSignal?: NodeJS.Signals;
  /** Grace period after killSignal before SIGKILL. */
  killGraceMs?: number;
}

const maxCapture = 4 * 1024 * 1024;

/** Runs a command without a shell and collects its output (capped at 4 MiB per stream). */
export function run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let pendingLine = '';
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
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < maxCapture) stderr += chunk;
      if (!options.onStderrLine) return;
      const lines = (pendingLine + chunk).split(/\r?\n|\r/);
      pendingLine = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) options.onStderrLine(line);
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
      if (pendingLine.trim()) options.onStderrLine?.(pendingLine);
      resolve({ code, signal, stdout, stderr });
    });
  });
}
