/**
 * `mcp/src/client.ts` — the HTTP layer of `fintec-mcp`.
 *
 * Every tool and CLI command is a thin call over `/api/v1`, so this is the one
 * place the external contract is encoded: bearer auth, the `{data, error}`
 * envelope, and turning an API failure into an error that carries the API's
 * own message (spec T4 / S5: never a raw table, never a silent failure).
 */
import {
  BASE_URL,
  TOKEN,
  apiErrorResponse,
  jsonResponse,
  recordRequests,
} from './support/harness';

import { FintecApiError, FintecClient } from '@/mcp/src/client';

function accountsPayload() {
  return {
    accounts: [
      {
        id: 'account-1',
        name: 'Wallet',
        currencyCode: 'USD',
        balanceMinor: 12345,
        balance: 123.45,
      },
    ],
    count: 1,
  };
}

describe('FintecClient', () => {
  it('sends the bearer token and reads the envelope data', async () => {
    const recorder = recordRequests(() => jsonResponse(accountsPayload()));
    const client = new FintecClient({
      apiUrl: BASE_URL,
      token: TOKEN,
      fetchImpl: recorder.fetchImpl,
    });

    const data = await client.get<typeof accountsPayload>('/api/v1/accounts');

    expect(recorder.requests).toHaveLength(1);
    expect(recorder.requests[0].url).toBe(`${BASE_URL}/api/v1/accounts`);
    expect(recorder.requests[0].method).toBe('GET');
    expect(recorder.requests[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(recorder.requests[0].headers.accept).toBe('application/json');
    expect(data.accounts[0].name).toBe('Wallet');
  });

  it('normalises a trailing slash in the configured base url', async () => {
    const recorder = recordRequests(() => jsonResponse(accountsPayload()));
    const client = new FintecClient({
      apiUrl: `${BASE_URL}/`,
      token: TOKEN,
      fetchImpl: recorder.fetchImpl,
    });

    await client.get('/api/v1/accounts');

    expect(recorder.requests[0].url).toBe(`${BASE_URL}/api/v1/accounts`);
  });

  it('encodes query parameters, repeating arrays and skipping empty values', async () => {
    const recorder = recordRequests(() => jsonResponse({ transactions: [] }));
    const client = new FintecClient({
      apiUrl: BASE_URL,
      token: TOKEN,
      fetchImpl: recorder.fetchImpl,
    });

    await client.get('/api/v1/transactions', {
      dateFrom: '2024-12-01',
      type: ['expense', 'income'],
      page: 2,
      limit: 5,
      q: undefined,
      accountId: null,
    });

    const url = new URL(recorder.requests[0].url);
    expect(url.pathname).toBe('/api/v1/transactions');
    expect(url.searchParams.get('dateFrom')).toBe('2024-12-01');
    expect(url.searchParams.getAll('type')).toEqual(['expense', 'income']);
    expect(url.searchParams.get('page')).toBe('2');
    expect(url.searchParams.get('limit')).toBe('5');
    expect(url.searchParams.has('q')).toBe(false);
    expect(url.searchParams.has('accountId')).toBe(false);
  });

  it('posts a JSON body with the idempotency header', async () => {
    const recorder = recordRequests(() =>
      jsonResponse({ transaction: {} }, 201)
    );
    const client = new FintecClient({
      apiUrl: BASE_URL,
      token: TOKEN,
      fetchImpl: recorder.fetchImpl,
    });

    await client.post('/api/v1/expenses', {
      body: { amountMajor: 10 },
      idempotencyKey: 'key-from-caller',
    });

    expect(recorder.requests[0].method).toBe('POST');
    expect(recorder.requests[0].headers['content-type']).toBe(
      'application/json'
    );
    expect(recorder.requests[0].headers['idempotency-key']).toBe(
      'key-from-caller'
    );
    expect(recorder.requests[0].json).toEqual({ amountMajor: 10 });
  });

  it('surfaces a 403 as an error carrying the API message and code', async () => {
    const recorder = recordRequests(() =>
      apiErrorResponse(
        403,
        'INSUFFICIENT_SCOPE',
        'Token is missing the write scope'
      )
    );
    const client = new FintecClient({
      apiUrl: BASE_URL,
      token: TOKEN,
      fetchImpl: recorder.fetchImpl,
    });

    await expect(
      client.post('/api/v1/expenses', { body: {}, idempotencyKey: 'key-1' })
    ).rejects.toMatchObject({
      name: 'FintecApiError',
      status: 403,
      code: 'INSUFFICIENT_SCOPE',
      message: 'Token is missing the write scope',
    });
  });

  it('surfaces a 409 replay conflict as an error with details', async () => {
    const recorder = recordRequests(() =>
      apiErrorResponse(
        409,
        'IDEMPOTENCY_KEY_CONFLICT',
        'This idempotency key was used with a different request body',
        { key: 'key-1' }
      )
    );
    const client = new FintecClient({
      apiUrl: BASE_URL,
      token: TOKEN,
      fetchImpl: recorder.fetchImpl,
    });

    const error = await client
      .post('/api/v1/transfers', { body: {}, idempotencyKey: 'key-1' })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(FintecApiError);
    expect((error as FintecApiError).status).toBe(409);
    expect((error as FintecApiError).message).toBe(
      'This idempotency key was used with a different request body'
    );
    expect((error as FintecApiError).details).toEqual({ key: 'key-1' });
  });

  it('uses the API message for a non-envelope error body', async () => {
    const recorder = recordRequests(
      () => new Response('upstream exploded', { status: 502 })
    );
    const client = new FintecClient({
      apiUrl: BASE_URL,
      token: TOKEN,
      fetchImpl: recorder.fetchImpl,
    });

    const error = await client
      .get('/api/v1/accounts')
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(FintecApiError);
    expect((error as FintecApiError).status).toBe(502);
    expect((error as FintecApiError).message).toContain('upstream exploded');
  });

  it('treats an error envelope on a 200 as a failure', async () => {
    const recorder = recordRequests(
      () =>
        new Response(
          JSON.stringify({
            data: null,
            error: { code: 'INTERNAL_ERROR', message: 'unexpected' },
            meta: { timestamp: '2024-12-01T00:00:00.000Z' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    const client = new FintecClient({
      apiUrl: BASE_URL,
      token: TOKEN,
      fetchImpl: recorder.fetchImpl,
    });

    await expect(client.get('/api/v1/accounts')).rejects.toThrow('unexpected');
  });

  it('never writes the token into an error message', async () => {
    const recorder = recordRequests(
      () => new Response('nope', { status: 500 })
    );
    const client = new FintecClient({
      apiUrl: BASE_URL,
      token: TOKEN,
      fetchImpl: recorder.fetchImpl,
    });

    const error = await client
      .get('/api/v1/accounts')
      .catch((caught: unknown) => caught);

    expect((error as Error).message).not.toContain(TOKEN);
    expect(JSON.stringify(error)).not.toContain(TOKEN);
  });

  it('names the API url when the network is unreachable, without leaking the token', async () => {
    const client = new FintecClient({
      apiUrl: BASE_URL,
      token: TOKEN,
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    });

    const error = await client
      .get('/api/v1/accounts')
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(FintecApiError);
    expect((error as Error).message).toContain(BASE_URL);
    expect((error as Error).message).not.toContain(TOKEN);
  });

  it('refuses to build a client without a token', () => {
    expect(() => new FintecClient({ apiUrl: BASE_URL, token: '' })).toThrow(
      /token/i
    );
  });
});
