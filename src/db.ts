import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

/**
 * recording → recorded → ready → done
 * - recording: streamlink is (or should be) capturing the stream
 * - recorded:  the stream ended; the file still needs post-processing
 * - ready:     the final file exists; uploads are queued
 * - done:      every upload finished (or none were configured)
 * - failed:    post-processing failed; needs a look
 */
export type StreamStatus = 'recording' | 'recorded' | 'ready' | 'done' | 'failed';
export type UploadStatus = 'pending' | 'uploading' | 'done' | 'failed';

export interface StreamRow {
  videoId: string;
  channel: string;
  title: string;
  url: string;
  status: StreamStatus;
  outputDir: string;
  parts: number;
  filePath: string | null;
  thumbnailPath: string | null;
  metadata: string | null;
  error: string | null;
  startedAt: string;
  endedAt: string | null;
  updatedAt: string;
}

export interface UploadRow {
  videoId: string;
  destination: string;
  status: UploadStatus;
  /** JSON snapshot of the channel's upload target, taken when the upload was queued. */
  target: string;
  sessionUri: string | null;
  bytesSent: number;
  remoteId: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  error: string | null;
  updatedAt: string;
}

const migrations = [
  `CREATE TABLE streams (
     video_id TEXT PRIMARY KEY,
     channel TEXT NOT NULL,
     title TEXT NOT NULL,
     url TEXT NOT NULL,
     status TEXT NOT NULL,
     output_dir TEXT NOT NULL,
     parts INTEGER NOT NULL DEFAULT 0,
     file_path TEXT,
     thumbnail_path TEXT,
     metadata TEXT,
     error TEXT,
     started_at TEXT NOT NULL,
     ended_at TEXT,
     updated_at TEXT NOT NULL
   );
   CREATE TABLE uploads (
     video_id TEXT NOT NULL REFERENCES streams(video_id),
     destination TEXT NOT NULL,
     status TEXT NOT NULL,
     target TEXT NOT NULL,
     session_uri TEXT,
     bytes_sent INTEGER NOT NULL DEFAULT 0,
     remote_id TEXT,
     attempts INTEGER NOT NULL DEFAULT 0,
     next_attempt_at TEXT,
     error TEXT,
     updated_at TEXT NOT NULL,
     PRIMARY KEY (video_id, destination)
   );`,
];

const streamColumns: Record<keyof StreamRow, string> = {
  videoId: 'video_id',
  channel: 'channel',
  title: 'title',
  url: 'url',
  status: 'status',
  outputDir: 'output_dir',
  parts: 'parts',
  filePath: 'file_path',
  thumbnailPath: 'thumbnail_path',
  metadata: 'metadata',
  error: 'error',
  startedAt: 'started_at',
  endedAt: 'ended_at',
  updatedAt: 'updated_at',
};

const uploadColumns: Record<keyof UploadRow, string> = {
  videoId: 'video_id',
  destination: 'destination',
  status: 'status',
  target: 'target',
  sessionUri: 'session_uri',
  bytesSent: 'bytes_sent',
  remoteId: 'remote_id',
  attempts: 'attempts',
  nextAttemptAt: 'next_attempt_at',
  error: 'error',
  updatedAt: 'updated_at',
};

function selectList(columns: Record<string, string>): string {
  return Object.entries(columns)
    .map(([key, column]) => `${column} AS ${key}`)
    .join(', ');
}

function assignments(
  columns: Record<string, string>,
  patch: Record<string, unknown>,
): { sql: string; values: SQLInputValue[] } {
  const keys = Object.keys(patch).filter((key) => key in columns && patch[key] !== undefined);
  return {
    sql: keys.map((key) => `${columns[key]} = ?`).join(', '),
    values: keys.map((key) => patch[key] as SQLInputValue),
  };
}

export type NewStream = Pick<StreamRow, 'videoId' | 'channel' | 'title' | 'url' | 'outputDir'>;
export type StreamPatch = Partial<Omit<StreamRow, 'videoId' | 'startedAt' | 'updatedAt'>>;
export type UploadPatch = Partial<
  Omit<UploadRow, 'videoId' | 'destination' | 'target' | 'updatedAt'>
>;

export class Store {
  private readonly db: DatabaseSync;

  constructor(
    path: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;',
    );
    this.migrate();
  }

  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
    for (let version = row.user_version; version < migrations.length; version++) {
      this.db.exec('BEGIN');
      try {
        this.db.exec(migrations[version]!);
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
  }

  close(): void {
    this.db.close();
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  insertStream(stream: NewStream): StreamRow {
    const now = this.timestamp();
    this.db
      .prepare(
        `INSERT INTO streams (video_id, channel, title, url, status, output_dir, started_at, updated_at)
         VALUES (?, ?, ?, ?, 'recording', ?, ?, ?)`,
      )
      .run(stream.videoId, stream.channel, stream.title, stream.url, stream.outputDir, now, now);
    return this.getStream(stream.videoId)!;
  }

  getStream(videoId: string): StreamRow | undefined {
    return this.db
      .prepare(`SELECT ${selectList(streamColumns)} FROM streams WHERE video_id = ?`)
      .get(videoId) as StreamRow | undefined;
  }

  streamsWithStatus(...statuses: StreamStatus[]): StreamRow[] {
    const placeholders = statuses.map(() => '?').join(', ');
    return this.db
      .prepare(
        `SELECT ${selectList(streamColumns)} FROM streams WHERE status IN (${placeholders}) ORDER BY started_at`,
      )
      .all(...statuses) as unknown as StreamRow[];
  }

  updateStream(videoId: string, patch: StreamPatch): void {
    const { sql, values } = assignments(streamColumns, { ...patch, updatedAt: this.timestamp() });
    this.db.prepare(`UPDATE streams SET ${sql} WHERE video_id = ?`).run(...values, videoId);
  }

  /** Queues an upload; does nothing if this stream already has one for the destination. */
  insertUpload(videoId: string, destination: string, target: unknown): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO uploads (video_id, destination, status, target, updated_at)
         VALUES (?, ?, 'pending', ?, ?)`,
      )
      .run(videoId, destination, JSON.stringify(target), this.timestamp());
  }

  uploadsFor(videoId: string): UploadRow[] {
    return this.db
      .prepare(`SELECT ${selectList(uploadColumns)} FROM uploads WHERE video_id = ?`)
      .all(videoId) as unknown as UploadRow[];
  }

  /** Pending uploads whose retry time has passed, oldest first. */
  dueUploads(): UploadRow[] {
    return this.db
      .prepare(
        `SELECT ${selectList(uploadColumns)} FROM uploads
         WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY updated_at`,
      )
      .all(this.timestamp()) as unknown as UploadRow[];
  }

  /** Earliest scheduled retry among pending uploads, if any. */
  nextUploadAttempt(): string | undefined {
    const row = this.db
      .prepare(`SELECT MIN(next_attempt_at) AS next FROM uploads WHERE status = 'pending'`)
      .get() as { next: string | null };
    return row.next ?? undefined;
  }

  updateUpload(videoId: string, destination: string, patch: UploadPatch): void {
    const { sql, values } = assignments(uploadColumns, { ...patch, updatedAt: this.timestamp() });
    this.db
      .prepare(`UPDATE uploads SET ${sql} WHERE video_id = ? AND destination = ?`)
      .run(...values, videoId, destination);
  }

  /** Uploads interrupted mid-transfer go back to pending; their session URI is kept to resume. */
  resetInterruptedUploads(): number {
    const result = this.db
      .prepare(`UPDATE uploads SET status = 'pending', updated_at = ? WHERE status = 'uploading'`)
      .run(this.timestamp());
    return Number(result.changes);
  }
}
