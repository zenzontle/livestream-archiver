export interface VideoMetadata {
  title: string;
  description: string;
  privacy: 'private' | 'unlisted' | 'public';
  tags: string[];
  categoryId: string;
}

export interface UploadJob {
  filePath: string;
  thumbnailPath?: string;
  metadata: VideoMetadata;
  /** Session from an earlier, interrupted attempt; the uploader resumes it if still valid. */
  sessionUri?: string;
  /** Persist the session as soon as it exists, so a crash can resume it. */
  onSession: (sessionUri: string | null) => void;
  onProgress: (bytesSent: number, totalBytes: number) => void;
  signal: AbortSignal;
}

export interface UploadResult {
  remoteId: string;
  url: string;
}

export interface Uploader {
  upload(job: UploadJob): Promise<UploadResult>;
}

export class UploadError extends Error {
  constructor(
    message: string,
    /** False for errors a retry can't fix, such as rejected metadata. */
    readonly retryable: boolean,
    /** Earliest time a retry makes sense, e.g. when the daily quota resets. */
    readonly retryAfter?: Date,
  ) {
    super(message);
    this.name = 'UploadError';
  }
}
