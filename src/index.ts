#!/usr/bin/env node
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { accessToken, authorize, loadAuthorizedClient } from './auth/youtube-auth.js';
import { liveUrl, loadConfig, type Config } from './config.js';
import { Store } from './db.js';
import { createLogger, type Logger } from './logger.js';
import { Pipeline } from './pipeline.js';
import { run } from './process.js';
import { Recorder } from './recorder.js';
import { saveThumbnail, Streamlink } from './streamlink.js';
import type { Uploader } from './uploaders/types.js';
import { YouTubeUploader } from './uploaders/youtube.js';

const usage = `Usage: livestream-archiver <command> [options]

Commands:
  run                      Watch channels, record livestreams, upload recordings
  check <channel-url>      Print whether a channel is live right now
  auth <destination>       Authorize a YouTube destination from the config

Options:
  --config <path>          Config file (default: $CONFIG_PATH or /config/config.yaml)
  --port <n>               auth: local callback port (default 8085)
  --max-record-seconds <n> run: stop each recording after n seconds (for testing)
`;

const updateIntervalMs = 24 * 60 * 60_000;

async function buildUploaders(config: Config, log: Logger): Promise<Map<string, Uploader>> {
  const uploaders = new Map<string, Uploader>();
  for (const [name, destination] of Object.entries(config.destinations)) {
    const client = await loadAuthorizedClient(config.clientSecretFile, destination.tokenFile, log);
    uploaders.set(
      name,
      new YouTubeUploader({
        getAccessToken: () => accessToken(client),
        log: log.child({ destination: name }),
      }),
    );
  }
  return uploaders;
}

/** Periodically updates streamlink (YouTube changes often break old versions) while nothing records. */
function scheduleStreamlinkUpdates(recorder: Recorder, log: Logger): NodeJS.Timeout | undefined {
  const command = process.env.STREAMLINK_UPDATE_COMMAND;
  if (process.env.STREAMLINK_AUTO_UPDATE !== 'true' || !command) return undefined;
  const timer = setInterval(() => {
    if (recorder.activeCount > 0) return;
    run('sh', ['-c', command], { timeoutMs: 10 * 60_000 })
      .then((result) =>
        result.code === 0
          ? log.info('streamlink update check finished')
          : log.warn('streamlink update failed', { stderr: result.stderr.slice(-1000) }),
      )
      .catch((error: unknown) => log.warn('streamlink update failed', { error }));
  }, updateIntervalMs);
  timer.unref();
  return timer;
}

async function runCommand(config: Config, maxRecordSeconds: number | undefined, log: Logger) {
  mkdirSync(config.dataDir, { recursive: true });
  const store = new Store(join(config.dataDir, 'state.db'));
  const streamlink = new Streamlink(config);
  const uploaders = await buildUploaders(config, log);

  const recorder = new Recorder(streamlink, store, log, (videoId) => pipeline.onRecorded(videoId), {
    saveThumbnail,
    ...(maxRecordSeconds ? { maxRecordSeconds } : {}),
  });
  const pipeline = new Pipeline({ config, store, streamlink, recorder, uploaders, log });
  const updates = scheduleStreamlinkUpdates(recorder, log);

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info('Shutting down', { signal });
    if (updates) clearInterval(updates);
    pipeline
      .stop()
      .catch((error: unknown) => log.error('Error during shutdown', { error }))
      .finally(() => {
        store.close();
        process.exit(0);
      });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  await pipeline.start();
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      port: { type: 'string' },
      'max-record-seconds': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, argument] = positionals;
  if (values.help || !command) {
    process.stdout.write(usage);
    return;
  }

  const log = createLogger();
  const configPath = values.config ?? process.env.CONFIG_PATH ?? '/config/config.yaml';

  switch (command) {
    case 'run': {
      const raw = values['max-record-seconds'];
      const maxRecordSeconds = raw ? Number(raw) : undefined;
      if (maxRecordSeconds !== undefined && !(maxRecordSeconds > 0)) {
        throw new Error('--max-record-seconds must be a positive number');
      }
      await runCommand(loadConfig(configPath), maxRecordSeconds, log);
      return;
    }
    case 'check': {
      if (!argument) throw new Error('check needs a channel URL');
      // Only tool settings matter here, so a missing config file falls back to defaults.
      let settings: ConstructorParameters<typeof Streamlink>[0] = {
        streamlinkPath: 'streamlink',
        quality: 'best',
        streamlinkExtraArgs: [],
      };
      try {
        settings = loadConfig(configPath);
      } catch {
        log.debug('No usable config; using default streamlink settings');
      }
      const info = await new Streamlink(settings).probe(liveUrl(argument));
      process.stdout.write(JSON.stringify(info, null, 2) + '\n');
      return;
    }
    case 'auth': {
      if (!argument) throw new Error('auth needs a destination name from the config');
      const config = loadConfig(configPath);
      const destination = config.destinations[argument];
      if (!destination) throw new Error(`No destination named "${argument}" in ${configPath}`);
      await authorize({
        clientSecretFile: config.clientSecretFile,
        tokenFile: destination.tokenFile,
        port: values.port ? Number(values.port) : 8085,
        host: process.env.AUTH_LISTEN_HOST ?? '127.0.0.1',
        log,
      });
      return;
    }
    default:
      process.stderr.write(`Unknown command "${command}"\n\n${usage}`);
      process.exitCode = 2;
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
