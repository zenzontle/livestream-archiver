# Review guide

Guidance for AI and human reviewers of pull requests in this repository. It decides what is worth flagging; it does not change the output format of any review tool.

## What counts as a finding

Flag a change only when it can cause one of these:

- **Lost or duplicated recordings.** A live stream that is detected but never recorded, a recording that stops early, or one stream recorded twice. This includes restart and resume paths and the state transitions in `src/pipeline.ts` and `src/recorder.ts`.
- **Lost or duplicated uploads.** Uploads that restart from zero when they could resume, that upload the same video twice, or that are marked done without a remote video ID.
- **Data deletion.** Local files removed before every upload for the stream has succeeded, or outside the stream's own folder.
- **Stuck work.** States the pipeline never leaves, retry loops without a bound or backoff, or quota errors retried before the quota resets.
- **Subprocess handling.** streamlink or ffmpeg processes left running, killed without SIGINT (which lets streamlink write out buffered video), or run through a shell with untrusted input such as titles or URLs.
- **Secrets.** OAuth tokens, client secrets, or cookies written to logs, error messages, or files with broad permissions.
- **API misuse.** Requests that break YouTube's resumable upload protocol or metadata limits (title ≤ 100 characters, description ≤ 5000 bytes, no `<` or `>`).
- **Missing tests** for a behavior change in `src/`.

For bug fixes, check that the change addresses the root cause, and that other instances of the same bug class are fixed too.

## What not to flag

- Formatting and lint issues. Prettier and ESLint run in CI.
- Type errors, failing tests, and build failures. CI runs `pnpm typecheck`, `pnpm test`, and `pnpm build`.
- Naming, style, or refactoring preferences that don't affect behavior.
- Problems that already existed before the PR, unless the PR makes them worse.
- Issues already raised in an earlier review round of the same PR.

## Ignored paths

- `pnpm-lock.yaml`
- `dist/`, `data/`, `config/`
