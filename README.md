# livestream-archiver

Watches YouTube channels, records each livestream with [streamlink](https://github.com/streamlink/streamlink), and uploads the finished recording to YouTube. Which channels to watch, and whether and where to upload each one, is set per channel.

## How it works

1. **Detect.** Every `pollIntervalSeconds` (jittered), each channel's `/live` page is probed with `streamlink`. Scheduled streams are checked again close to their start time. Failed checks back off exponentially, up to 30 minutes. Detection doesn't use the YouTube Data API, so it costs no quota.
2. **Record.** A live stream is recorded with `streamlink --hls-live-restart` into `data/recordings/<channel>/<date>_<videoId>/`. If streamlink exits while the stream is still live, it is restarted as a new part. It gives up after 20 restarts in a row that each recorded less than a minute. If the broadcaster drops out without ending the stream, it waits up to an hour for them to come back.
3. **Finish.** When the stream ends, the parts are joined in order and remuxed to MP4 without re-encoding.
4. **Upload.** Recordings go up with YouTube's resumable upload protocol, in 32 MiB chunks.
   - The upload session is saved, so a restart continues where it stopped.
   - When the daily API quota runs out, uploads wait for the quota to reset at midnight Pacific time.
   - Other failures retry with backoff, up to 10 attempts.
   - The stream's thumbnail is set as well. Custom thumbnails need a verified channel.

State lives in `data/state.db` (SQLite). After a restart, recordings that were cut off resume if the stream is still live, and interrupted uploads continue.

## Setup

### 1. YouTube API access (once)

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project and enable **YouTube Data API v3**.
2. Configure the **OAuth consent screen** and add your Google account as a user. Then set the publishing status to **In production**. Unverified is fine for personal use. In "Testing" status, refresh tokens expire after 7 days and uploads stop.
3. Create an **OAuth client ID** of type **Desktop app**, download the JSON, and save it as `config/client_secret.json`.

Limits to know about:

- **Private until audited.** Videos uploaded through an API project that hasn't passed Google's [audit](https://support.google.com/youtube/contact/yt_api_form) are locked to private, whatever privacy you configure.
- **Quota.** Each upload costs a large share of the default 10,000 units/day. Expect only a handful of uploads per day unless you request more quota.

### 2. Configure

```sh
mkdir config data
cp config.example.yaml config/config.yaml   # then edit it
```

On Linux, make `config/` and `data/` writable by UID 1000, the container's `node` user.

### 3. Authorize each YouTube destination

```sh
docker compose run --rm -p 8085:8085 archiver auth my-youtube
```

Open the printed URL, approve access, and the token is saved to the destination's `tokenFile`. Only the `youtube.upload` scope is requested.

### 4. Run

```sh
docker compose up -d --build
docker compose logs -f
```

Check that detection works for a channel:

```sh
docker compose run --rm archiver check https://www.youtube.com/@some-channel
```

To try the whole pipeline without waiting for a stream to end, record only the first 2 minutes of each stream:

```sh
docker compose run --rm archiver run --max-record-seconds 120
```

## Operating notes

- **Start of the stream.** streamlink can only go back about 30 seconds, so a recording begins at most that long before the stream was detected. With the default `pollIntervalSeconds: 120`, up to about 2 minutes can be missing. Lower it (30 at least) to miss less, at the cost of more requests to YouTube.
- **Joins between parts.** A restart can repeat up to about 30 seconds of video, or leave a gap if it took longer than that.
- **"Confirm you're not a bot".** YouTube often shows this to datacenter IPs. Export cookies from a logged-in browser (Netscape format) to `config/cookies.txt` and set `cookiesFile`.
- **streamlink updates.** YouTube changes regularly break old streamlink versions, so with `STREAMLINK_AUTO_UPDATE=true` (the default) the container updates streamlink from PyPI on start and daily while idle. Set it to `false` to stay on the version in the image.
- **Disk space.** A recording doesn't start with less than `minFreeDiskGB` free. Use `deleteAfterUpload: true` to remove local files once every upload for a stream succeeds.
- **Rights.** Only re-upload streams you own or have permission to re-publish. Channels without `upload` entries are recorded locally only.
- **Logs** are JSON lines on stderr. Set `LOG_LEVEL=debug` to see streamlink output.

## Development

Requires Node.js 22 and pnpm (via Corepack). streamlink and ffmpeg are needed only to run the app outside Docker.

```sh
pnpm install
pnpm check   # format, lint, typecheck
pnpm test
pnpm build
node dist/src/index.js check https://www.youtube.com/@some-channel --config ./config/config.yaml
```

Uploaders implement `Uploader` in `src/uploaders/types.ts`; new destination types (Odysee, rclone remotes, …) plug in there.

## License

MIT
