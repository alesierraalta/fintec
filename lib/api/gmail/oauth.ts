import { AppError } from '@/lib/errors/app-error';
import { googleErrorCode, postForm } from './http';

/**
 * Gmail OAuth helpers (spec T6 / S6).
 *
 * FinTec asks for ONE scope: `gmail.readonly`. The channel only reads the
 * configured label and downloads attachments, so it can never send, delete,
 * label or mark anything as read on the user's mailbox.
 *
 * `access_type=offline` + `prompt=consent` are both required to receive a
 * refresh token that keeps the cron working while the user is not present.
 *
 * NOTE: the HTTP routes that drive this flow (`app/api/gmail/connect` and
 * `app/api/gmail/callback`) are owned by a follow-up task. What they need is
 * documented in `lib/api/gmail/index.ts`.
 */

export const GMAIL_READONLY_SCOPE =
  'https://www.googleapis.com/auth/gmail.readonly';

export const GMAIL_AUTHORIZATION_ENDPOINT =
  'https://accounts.google.com/o/oauth2/v2/auth';
export const GMAIL_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

export interface GmailOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface GmailTokens {
  accessToken: string;
  /** Null when Google did not return one (no offline access was granted). */
  refreshToken: string | null;
  expiresIn: number;
  scope: string;
}

function notConfigured(): AppError {
  return new AppError(
    'Gmail OAuth is not configured: GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET and GMAIL_REDIRECT_URI are required',
    'GMAIL_OAUTH_NOT_CONFIGURED',
    500
  );
}

export function readGmailOAuthConfig(): GmailOAuthConfig {
  const clientId = process.env.GMAIL_CLIENT_ID?.trim();
  const clientSecret = process.env.GMAIL_CLIENT_SECRET?.trim();
  const redirectUri = process.env.GMAIL_REDIRECT_URI?.trim();

  if (!clientId || !clientSecret || !redirectUri) throw notConfigured();

  return { clientId, clientSecret, redirectUri };
}

/**
 * The subset a token refresh needs. `GMAIL_REDIRECT_URI` is only used by the
 * authorization-code flow, so the cron must keep working in a deployment that
 * does not serve the OAuth callback.
 */
export function readGmailClientCredentials(): {
  clientId: string;
  clientSecret: string;
} {
  const clientId = process.env.GMAIL_CLIENT_ID?.trim();
  const clientSecret = process.env.GMAIL_CLIENT_SECRET?.trim();

  if (!clientId || !clientSecret) throw notConfigured();

  return { clientId, clientSecret };
}

export function buildGmailAuthorizationUrl(input: {
  state: string;
  loginHint?: string;
}): string {
  const config = readGmailOAuthConfig();

  const url = new URL(GMAIL_AUTHORIZATION_ENDPOINT);
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', GMAIL_READONLY_SCOPE);
  // Offline access is what yields the refresh token the cron needs; `consent`
  // forces Google to re-issue it even for an already-authorized account.
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('include_granted_scopes', 'true');
  url.searchParams.set('state', input.state);
  if (input.loginHint) url.searchParams.set('login_hint', input.loginHint);

  return url.toString();
}

export async function exchangeGmailAuthorizationCode(input: {
  code: string;
}): Promise<GmailTokens> {
  const config = readGmailOAuthConfig();

  const result = await postForm(GMAIL_TOKEN_ENDPOINT, {
    grant_type: 'authorization_code',
    code: input.code,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: config.redirectUri,
  });

  const payload = result.payload;
  const accessToken = payload?.access_token;

  if (!result.ok || typeof accessToken !== 'string') {
    throw new AppError(
      `Gmail authorization code was rejected (${googleErrorCode(payload)})`,
      'GMAIL_OAUTH_EXCHANGE_FAILED',
      502,
      { googleError: googleErrorCode(payload) }
    );
  }

  return {
    accessToken,
    refreshToken:
      typeof payload?.refresh_token === 'string' ? payload.refresh_token : null,
    expiresIn:
      typeof payload?.expires_in === 'number' ? payload.expires_in : 3600,
    scope:
      typeof payload?.scope === 'string' ? payload.scope : GMAIL_READONLY_SCOPE,
  };
}
