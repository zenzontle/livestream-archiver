import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { CodeChallengeMethod, OAuth2Client, type Credentials } from 'google-auth-library';
import type { Logger } from '../logger.js';

export const youtubeScopes = ['https://www.googleapis.com/auth/youtube.upload'];

interface ClientSecret {
  clientId: string;
  clientSecret: string;
}

async function readClientSecret(path: string): Promise<ClientSecret> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    throw new Error(
      `OAuth client file not found at ${path}. Download it from Google Cloud Console (OAuth client, type "Desktop app").`,
    );
  }
  const data = JSON.parse(raw) as Record<string, { client_id?: string; client_secret?: string }>;
  const section = data.installed ?? data.web;
  if (!section?.client_id || !section.client_secret) {
    throw new Error(`${path} is not a Google OAuth client file`);
  }
  return { clientId: section.client_id, clientSecret: section.client_secret };
}

async function saveTokens(path: string, tokens: Credentials): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  await writeFile(temp, JSON.stringify(tokens, null, 2), { mode: 0o600 });
  await rename(temp, path);
}

/** An OAuth client with stored tokens; refreshed tokens are written back to the token file. */
export async function loadAuthorizedClient(
  clientSecretFile: string,
  tokenFile: string,
  log: Logger,
): Promise<OAuth2Client> {
  const secret = await readClientSecret(clientSecretFile);
  let tokens: Credentials;
  try {
    tokens = JSON.parse(await readFile(tokenFile, 'utf8')) as Credentials;
  } catch {
    throw new Error(`No YouTube token at ${tokenFile}; run the auth command for this destination`);
  }
  if (!tokens.refresh_token) throw new Error(`${tokenFile} has no refresh token; run auth again`);

  const client = new OAuth2Client({ clientId: secret.clientId, clientSecret: secret.clientSecret });
  client.setCredentials(tokens);
  client.on('tokens', (fresh) => {
    tokens = { ...tokens, ...fresh };
    saveTokens(tokenFile, tokens).catch((error: unknown) =>
      log.warn('Could not save refreshed YouTube token', { error }),
    );
  });
  return client;
}

export async function accessToken(client: OAuth2Client): Promise<string> {
  const { token } = await client.getAccessToken();
  if (!token) throw new Error('Google returned no access token');
  return token;
}

export interface AuthorizeOptions {
  clientSecretFile: string;
  tokenFile: string;
  port: number;
  /** Address the callback server listens on; 0.0.0.0 inside Docker so the published port works. */
  host: string;
  log: Logger;
  timeoutMs?: number;
}

/** Runs the loopback OAuth flow (with PKCE) and stores the resulting refresh token. */
export async function authorize(options: AuthorizeOptions): Promise<void> {
  const secret = await readClientSecret(options.clientSecretFile);
  const redirectUri = `http://localhost:${options.port}/callback`;
  const client = new OAuth2Client({
    clientId: secret.clientId,
    clientSecret: secret.clientSecret,
    redirectUri,
  });
  const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
  const state = randomBytes(16).toString('hex');
  const authUrl = client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: youtubeScopes,
    state,
    code_challenge_method: CodeChallengeMethod.S256,
    ...(codeChallenge ? { code_challenge: codeChallenge } : {}),
  });

  const code = await new Promise<string>((resolve, reject) => {
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', redirectUri);
      if (url.pathname !== '/callback') {
        response.writeHead(404).end();
        return;
      }
      const error = url.searchParams.get('error');
      const receivedCode = url.searchParams.get('code');
      const ok = !error && receivedCode && url.searchParams.get('state') === state;
      response
        .writeHead(ok ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8' })
        .end(
          ok ? 'Authorized. You can close this tab.' : 'Authorization failed; check the terminal.',
        );
      finish(() =>
        ok
          ? resolve(receivedCode)
          : reject(new Error(`Authorization failed: ${error ?? 'bad state'}`)),
      );
    });
    const timer = setTimeout(
      () => finish(() => reject(new Error('Timed out waiting for authorization'))),
      options.timeoutMs ?? 10 * 60_000,
    );
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      server.close();
      settle();
    };
    server.on('error', (error) => finish(() => reject(error)));
    server.listen(options.port, options.host, () => {
      options.log.info('Open this URL in a browser and approve access', { url: authUrl });
      process.stdout.write(`\nOpen this URL to authorize YouTube uploads:\n\n${authUrl}\n\n`);
    });
  });

  const { tokens } = await client.getToken({
    code,
    redirect_uri: redirectUri,
    ...(codeVerifier ? { codeVerifier } : {}),
  });
  if (!tokens.refresh_token) {
    throw new Error(
      'Google returned no refresh token; remove the app from your Google account access and retry',
    );
  }
  await saveTokens(options.tokenFile, tokens);
  options.log.info('Saved YouTube token', { tokenFile: options.tokenFile });
}
