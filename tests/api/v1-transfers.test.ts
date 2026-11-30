/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/v1/transfers/route';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { createServerAppRepository } from '@/repositories/factory';
import { InsufficientScopeError } from '@/lib/api/tokens/errors';

/**
 * `POST /api/v1/transfers` — the T3 external write (#148, specs S1b/S4/S5).
 *
 * Two rules carry the money here:
 *  - a cross-currency transfer without a positive rate is a typed 400 and
 *    writes nothing (never 1:1);
 *  - the same `Idempotency-Key` twice writes exactly one movement.
 */

jest.mock('@/lib/api/tokens/require-token', () => ({
  requireToken: jest.fn(),
}));

jest.mock('@/lib/api/tokens/service-client', () => ({
  getExternalApiServiceClient: jest.fn(),
}));

jest.mock('@/repositories/factory', () => ({
  createServerAppRepository: jest.fn(),
}));

// In-memory double for `public.idempotency_keys`; the durable guarantee is the
// UNIQUE (user_id, key) index asserted in the T2 tests.
jest.mock('@/repositories/supabase/idempotency-repository', () => {
  interface MockRow {
    id: string;
    user_id: string;
    key: string;
    request_hash: string;
    status: 'in_progress' | 'completed';
    response_status: number | null;
    response_body: unknown;
    created_at: string;
    completed_at: string | null;
  }

  const rows = new Map<string, MockRow>();
  let sequence = 0;

  const store = {
    rows,
    begin: jest.fn(
      async (input: {
        userId: string;
        key: string;
        requestHash: string;
      }): Promise<{ created: boolean; row: MockRow }> => {
        const mapKey = `${input.userId}:${input.key}`;
        const existing = rows.get(mapKey);
        if (existing) {
          return { created: false, row: existing };
        }

        sequence += 1;
        const row: MockRow = {
          id: `idem-${sequence}`,
          user_id: input.userId,
          key: input.key,
          request_hash: input.requestHash,
          status: 'in_progress',
          response_status: null,
          response_body: null,
          created_at: '2026-12-02T12:00:00.000Z',
          completed_at: null,
        };
        rows.set(mapKey, row);
        return { created: true, row };
      }
    ),
    complete: jest.fn(
      async (id: string, responseStatus: number, responseBody: unknown) => {
        for (const row of rows.values()) {
          if (row.id === id) {
            row.status = 'completed';
            row.response_status = responseStatus;
            row.response_body = responseBody;
            row.completed_at = '2026-12-02T12:00:01.000Z';
          }
        }
      }
    ),
    findByUserAndKey: jest.fn(
      async (userId: string, key: string) =>
        rows.get(`${userId}:${key}`) ?? null
    ),
  };

  return {
    SupabaseIdempotencyRepository: jest
      .fn()
      .mockImplementation(function mockIdempotencyRepository() {
        return store;
      }),
    __store: store,
  };
});

const { __store: idempotencyStore } = jest.requireMock(
  '@/repositories/supabase/idempotency-repository'
) as {
  __store: {
    rows: Map<string, unknown>;
    begin: jest.Mock;
    complete: jest.Mock;
    findByUserAndKey: jest.Mock;
  };
};

const mockRequireToken = requireToken as jest.MockedFunction<
  typeof requireToken
>;
const mockGetServiceClient = getExternalApiServiceClient as jest.MockedFunction<
  typeof getExternalApiServiceClient
>;
const mockCreateServerAppRepository =
  createServerAppRepository as jest.MockedFunction<
    typeof createServerAppRepository
  >;

const KEY = 'transfer-key-0001';

const USD_ACCOUNT = {
  id: 'account-usd',
  name: 'Wallet USD',
  currencyCode: 'USD',
  balance: 100000,
  active: true,
};

const VES_ACCOUNT = {
  id: 'account-ves',
  name: 'Wallet VES',
  currencyCode: 'VES',
  balance: 500000,
  active: true,
};

const USD_ACCOUNT_2 = {
  id: 'account-usd-2',
  name: 'Savings USD',
  currencyCode: 'USD',
  balance: 20000,
  active: true,
};

const accounts = { findByUserId: jest.fn() };
const transfers = { create: jest.fn() };

const CROSS_CURRENCY_BODY = {
  fromAccountId: 'account-usd',
  toAccountId: 'account-ves',
  amountMajor: 10,
  exchangeRate: 41.2,
  description: 'to my bolivars',
  date: '2026-12-02',
};

const SAME_CURRENCY_BODY = {
  fromAccountId: 'account-usd',
  toAccountId: 'account-usd-2',
  amountMajor: 25,
  date: '2026-12-02',
};

function transferRequest(
  body: unknown,
  options: { key?: string | null } = {}
): NextRequest {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (options.key !== null) {
    headers.set('idempotency-key', options.key ?? KEY);
  }

  return new Request('http://localhost/api/v1/transfers', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

describe('POST /api/v1/transfers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    idempotencyStore.rows.clear();

    mockRequireToken.mockResolvedValue({
      tokenId: 'token-1',
      userId: 'user-a',
      scopes: ['write'],
    });
    mockGetServiceClient.mockReturnValue({ from: jest.fn() } as never);
    mockCreateServerAppRepository.mockReturnValue({
      accounts,
      transfers,
    } as never);

    accounts.findByUserId.mockResolvedValue([
      USD_ACCOUNT,
      VES_ACCOUNT,
      USD_ACCOUNT_2,
    ]);
    transfers.create.mockResolvedValue({
      transferId: 'transfer-1',
      fromTransactionId: 'tx-out',
      toTransactionId: 'tx-in',
    });
  });

  it('creates the cross-currency transfer for the token owner and answers 201', async () => {
    const response = await POST(transferRequest(CROSS_CURRENCY_BODY));
    const payload = await response.json();

    expect(response.status).toBe(201);
    expect(mockRequireToken).toHaveBeenCalledWith(expect.anything(), 'write');
    expect(accounts.findByUserId).toHaveBeenCalledWith('user-a');
    expect(transfers.create).toHaveBeenCalledWith('user-a', {
      fromAccountId: 'account-usd',
      toAccountId: 'account-ves',
      amountMajor: 10,
      description: 'to my bolivars',
      date: '2026-12-02',
      exchangeRate: 41.2,
      rateSource: 'client',
    });
    expect(payload.data.transfer).toEqual({
      id: 'transfer-1',
      fromAccountId: 'account-usd',
      toAccountId: 'account-ves',
      fromTransactionId: 'tx-out',
      toTransactionId: 'tx-in',
      amountMinor: 1000,
      amount: 10,
      currencyCode: 'USD',
      targetAmountMinor: 41200,
      targetAmount: 412,
      targetCurrencyCode: 'VES',
      exchangeRate: 41.2,
      sameCurrency: false,
      description: 'to my bolivars',
      date: '2026-12-02',
    });
  });

  it('runs the write with the explicit token user id, never a browser session', async () => {
    await POST(transferRequest(CROSS_CURRENCY_BODY));

    const arg = mockCreateServerAppRepository.mock.calls[0][0] as {
      supabase: unknown;
      requestContext?: { userId: string };
    };

    expect(arg.requestContext?.userId).toBe('user-a');
  });

  it('forces 1:1 for a same-currency transfer with no rate', async () => {
    const response = await POST(transferRequest(SAME_CURRENCY_BODY));
    const payload = await response.json();

    expect(response.status).toBe(201);
    expect(transfers.create).toHaveBeenCalledWith(
      'user-a',
      expect.objectContaining({ exchangeRate: 1, rateSource: null })
    );
    expect(payload.data.transfer).toMatchObject({
      exchangeRate: 1,
      sameCurrency: true,
      targetAmountMinor: 2500,
      targetCurrencyCode: 'USD',
    });
  });

  it('rejects a cross-currency transfer without a rate and writes nothing', async () => {
    const response = await POST(
      transferRequest({
        ...CROSS_CURRENCY_BODY,
        exchangeRate: undefined,
      })
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(payload.error.details).toMatchObject({
      fromCurrency: 'USD',
      toCurrency: 'VES',
      reason: 'exchange_rate_required',
    });
    expect(transfers.create).not.toHaveBeenCalled();
  });

  it.each([0, -5, '41.2'])(
    'rejects a cross-currency rate of %s and writes nothing',
    async (exchangeRate) => {
      const response = await POST(
        transferRequest({ ...CROSS_CURRENCY_BODY, exchangeRate })
      );

      expect(response.status).toBe(400);
      expect(transfers.create).not.toHaveBeenCalled();
    }
  );

  it('writes exactly one transfer when the same key is retried', async () => {
    const first = await POST(transferRequest(CROSS_CURRENCY_BODY));
    const firstPayload = await first.json();

    const second = await POST(transferRequest(CROSS_CURRENCY_BODY));
    const secondPayload = await second.json();

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(secondPayload).toEqual(firstPayload);
    expect(transfers.create).toHaveBeenCalledTimes(1);
    expect(idempotencyStore.complete).toHaveBeenCalledTimes(1);
  });

  it('returns 409 when the same key is reused with a different body', async () => {
    await POST(transferRequest(CROSS_CURRENCY_BODY));

    const response = await POST(
      transferRequest({ ...CROSS_CURRENCY_BODY, amountMajor: 11 })
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(transfers.create).toHaveBeenCalledTimes(1);
  });

  it('returns 400 VALIDATION_ERROR when the write has no Idempotency-Key', async () => {
    const response = await POST(
      transferRequest(CROSS_CURRENCY_BODY, { key: null })
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(transfers.create).not.toHaveBeenCalled();
    expect(idempotencyStore.rows.size).toBe(0);
  });

  it('returns 403 when the token lacks the write scope', async () => {
    mockRequireToken.mockRejectedValue(
      new InsufficientScopeError('write', ['read'])
    );

    const response = await POST(transferRequest(CROSS_CURRENCY_BODY));
    const payload = await response.json();

    expect(response.status).toBe(403);
    expect(payload.error.code).toBe('INSUFFICIENT_SCOPE');
    expect(transfers.create).not.toHaveBeenCalled();
    expect(idempotencyStore.rows.size).toBe(0);
  });

  it.each([
    ['the source account', { fromAccountId: 'account-other' }],
    ['the destination account', { toAccountId: 'account-other' }],
  ])(
    'returns 404 for a foreign %s and writes nothing',
    async (_label, patch) => {
      const response = await POST(
        transferRequest({ ...CROSS_CURRENCY_BODY, ...patch })
      );
      const payload = await response.json();

      expect(response.status).toBe(404);
      expect(payload.error.code).toBe('NOT_FOUND');
      expect(accounts.findByUserId).toHaveBeenCalledWith('user-a');
      expect(transfers.create).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['a zero amount', { amountMajor: 0 }],
    ['a negative amount', { amountMajor: -10 }],
    ['the same account on both sides', { toAccountId: 'account-usd' }],
    ['an unparseable date', { date: 'nope' }],
    ['a missing source account', { fromAccountId: undefined }],
  ])('rejects %s with 400 and writes nothing', async (_label, patch) => {
    const response = await POST(
      transferRequest({ ...CROSS_CURRENCY_BODY, ...patch })
    );

    expect(response.status).toBe(400);
    expect(transfers.create).not.toHaveBeenCalled();
  });

  it('uses the account currency decimals for the minor amount', async () => {
    accounts.findByUserId.mockResolvedValue([
      { ...USD_ACCOUNT, id: 'account-jpy', currencyCode: 'JPY' },
      USD_ACCOUNT_2,
    ]);

    await POST(
      transferRequest({
        fromAccountId: 'account-jpy',
        toAccountId: 'account-usd-2',
        amountMajor: 500,
        exchangeRate: 0.0067,
        date: '2026-12-02',
      })
    );

    expect(transfers.create).toHaveBeenCalledWith(
      'user-a',
      expect.objectContaining({ amountMajor: 500, exchangeRate: 0.0067 })
    );
  });
});
