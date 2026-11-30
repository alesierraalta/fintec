import {
  GMAIL_READONLY_SCOPE,
  buildGmailAuthorizationUrl,
  exchangeGmailAuthorizationCode,
} from '@/lib/api/gmail/oauth';
import { AppError } from '@/lib/errors/app-error';

const ENV = {
  GMAIL_CLIENT_ID: 'client-id.apps.googleusercontent.com',
  GMAIL_CLIENT_SECRET: 'client-secret',
  GMAIL_REDIRECT_URI: 'https://fintec.example/api/gmail/callback',
};

function setEnv(env: Record<string, string | undefined>): void {
  delete process.env.GMAIL_CLIENT_ID;
  delete process.env.GMAIL_CLIENT_SECRET;
  delete process.env.GMAIL_REDIRECT_URI;
  Object.assign(process.env, env);
}

describe('gmail OAuth helpers (T6, #151)', () => {
  const original = { ...process.env };

  beforeEach(() => {
    setEnv(ENV);
    global.fetch = jest.fn();
  });

  afterEach(() => {
    process.env = { ...original };
    jest.restoreAllMocks();
  });

  it('builds an offline readonly authorization URL that carries the state', () => {
    const url = new URL(buildGmailAuthorizationUrl({ state: 'state-123' }));

    expect(url.origin + url.pathname).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth'
    );
    expect(url.searchParams.get('client_id')).toBe(ENV.GMAIL_CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(ENV.GMAIL_REDIRECT_URI);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('state')).toBe('state-123');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('scope')).toBe(GMAIL_READONLY_SCOPE);
  });

  it('forwards the login hint when it is provided', () => {
    const url = new URL(
      buildGmailAuthorizationUrl({
        state: 'state-123',
        loginHint: 'me@example.com',
      })
    );

    expect(url.searchParams.get('login_hint')).toBe('me@example.com');
  });

  it('fails with a typed error when the OAuth client is not configured', () => {
    setEnv({});

    try {
      buildGmailAuthorizationUrl({ state: 'state-123' });
      throw new Error('expected a throw');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe('GMAIL_OAUTH_NOT_CONFIGURED');
    }
  });

  it('exchanges an authorization code for an offline refresh token', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        expires_in: 3599,
        scope: GMAIL_READONLY_SCOPE,
        token_type: 'Bearer',
      }),
    });

    const tokens = await exchangeGmailAuthorizationCode({ code: 'code-1' });

    expect(tokens).toEqual({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresIn: 3599,
      scope: GMAIL_READONLY_SCOPE,
    });

    const [requestedUrl, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(requestedUrl).toBe('https://oauth2.googleapis.com/token');
    expect(init.method).toBe('POST');
    expect(init.headers['content-type']).toBe(
      'application/x-www-form-urlencoded'
    );
    const body = new URLSearchParams(String(init.body));
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code')).toBe('code-1');
    expect(body.get('client_id')).toBe(ENV.GMAIL_CLIENT_ID);
    expect(body.get('client_secret')).toBe(ENV.GMAIL_CLIENT_SECRET);
    expect(body.get('redirect_uri')).toBe(ENV.GMAIL_REDIRECT_URI);
  });

  it('reports a rejected authorization code without leaking the secret', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: 'invalid_grant' }),
    });

    await expect(
      exchangeGmailAuthorizationCode({ code: 'bad-code' })
    ).rejects.toMatchObject({
      code: 'GMAIL_OAUTH_EXCHANGE_FAILED',
      statusCode: 502,
    });
  });
});
