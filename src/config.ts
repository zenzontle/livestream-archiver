import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';

const uploadTargetSchema = z.object({
  destination: z.string().min(1),
  privacy: z.enum(['private', 'unlisted', 'public']).default('private'),
  titleTemplate: z.string().min(1).default('{title} ({date})'),
  descriptionTemplate: z.string().default('Recorded from {url}'),
  tags: z.array(z.string()).default([]),
  categoryId: z.string().default('22'),
});

const youtubeHosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);

const channelSchema = z.object({
  name: z.string().min(1),
  url: z
    .url()
    .refine((value) => youtubeHosts.has(new URL(value).hostname), 'must be a youtube.com URL'),
  enabled: z.boolean().default(true),
  upload: z.array(uploadTargetSchema).default([]),
  deleteAfterUpload: z.boolean().default(false),
});

const youtubeDestinationSchema = z.object({
  type: z.literal('youtube'),
  tokenFile: z.string().min(1),
});

const removed = (hint: string) =>
  z.undefined({ error: `no longer supported since the switch to streamlink; ${hint}` }).optional();

export const configSchema = z
  .object({
    dataDir: z.string().min(1).default('/data'),
    pollIntervalSeconds: z.number().int().min(30).default(120),
    minFreeDiskGB: z.number().min(0).default(20),
    clientSecretFile: z.string().min(1).default('/config/client_secret.json'),
    cookiesFile: z.string().min(1).optional(),
    streamlinkPath: z.string().min(1).default('streamlink'),
    ffmpegPath: z.string().min(1).default('ffmpeg'),
    quality: z.string().min(1).default('best'),
    streamlinkExtraArgs: z.array(z.string()).default([]),
    destinations: z.record(z.string().min(1), youtubeDestinationSchema).default({}),
    channels: z.array(channelSchema).min(1),
    // Rejected rather than ignored: silently dropping a proxy, for example, would be worse.
    ytdlpPath: removed('use streamlinkPath'),
    ytdlpExtraArgs: removed('use streamlinkExtraArgs, with streamlink options'),
    format: removed('use quality, e.g. "best" or "720p,best"'),
    jsRuntime: removed('streamlink needs no JS runtime'),
  })
  .superRefine((config, ctx) => {
    const names = new Set<string>();
    config.channels.forEach((channel, index) => {
      const slug = slugify(channel.name);
      if (names.has(slug)) {
        ctx.addIssue({
          code: 'custom',
          path: ['channels', index, 'name'],
          message: `duplicate channel name "${channel.name}"`,
        });
      }
      names.add(slug);
      channel.upload.forEach((target, targetIndex) => {
        if (!(target.destination in config.destinations)) {
          ctx.addIssue({
            code: 'custom',
            path: ['channels', index, 'upload', targetIndex, 'destination'],
            message: `unknown destination "${target.destination}"`,
          });
        }
      });
    });
  });

export type Config = z.infer<typeof configSchema>;
export type ChannelConfig = Config['channels'][number];
export type UploadTarget = ChannelConfig['upload'][number];

export function parseConfig(raw: unknown): Config {
  const result = configSchema.safeParse(raw);
  if (!result.success) throw new Error(`Invalid config:\n${z.prettifyError(result.error)}`);
  return result.data;
}

export function loadConfig(path: string): Config {
  return parseConfig(parse(readFileSync(path, 'utf8')));
}

/** The URL that resolves to a channel's current (or next scheduled) livestream. */
export function liveUrl(channelUrl: string): string {
  const url = new URL(channelUrl);
  url.search = '';
  url.hash = '';
  const path = url.pathname.replace(/\/+$/, '');
  // Drop a trailing tab such as /videos or /streams so we land on the channel root.
  const root = path.replace(/\/(featured|videos|streams|shorts|live|about|community)$/, '');
  url.pathname = `${root}/live`;
  return url.toString();
}

/** A filesystem-safe name; channel names become recording folder names. */
export function slugify(value: string): string {
  const slug = value
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'channel';
}
