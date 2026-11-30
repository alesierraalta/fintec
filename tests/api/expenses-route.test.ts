/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/v1/expenses/route';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { createServerAppRepository } from '@/repositories/factory';
import { InsufficientScopeError } from '@/lib/api/tokens/errors';

/**
 * The first external WRITE endpoint (spec T2 / S2b): an expense created from
 * outside the app must never duplicate a movement when the client retries.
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

// In-memory double for `public.idempotency_keys`. The durable guarantee is the
// UNIQUE (user_id, key) index, asserted in
// tests/node/lib/api/idempotency-repository.test.ts and the migration test;
// here it lets the route be exercised end-to-end without a database.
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

const KEY = 'expense-key-0001';

const USD_ACCOUNT = {
  id: 'account-1',
  name: 'Wallet',
  currencyCode: 'USD',
  balance: 10000,
  active: true,
};

const createdTransaction = {
  id: 'tx-1',
  type: 'EXPENSE',
  accountId: 'account-1',
  categoryId: 'cat-1',
  currencyCode: 'USD',
  amountMinor: 1250,
  amountBaseMinor: 1250,
  exchangeRate: 1,
  date: '2026-12-02',
  description: 'lunch',
  createdAt: '2026-12-02T12:00:00.000Z',
  updatedAt: '2026-12-02T12:00:00.000Z',
};

const accounts = { findByUserId: jest.fn() };
const transactions = { create: jest.fn() };

const VALID_BODY = {
  accountId: 'account-1',
  amountMajor: 12.5,
  description: 'lunch',
  categoryId: 'cat-1',
  date: '2026-12-02',
  type: 'EXPENSE',
};

function expenseRequest(
  body: unknown,
  options: { key?: string | null } = {}
): NextRequest {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (options.key) {
    headers.set('idempotency-key', options.key);
  }

  return new Request('http://localhost/api/v1/expenses', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

describe('POST /api/v1/expenses', () => {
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
      transactions,
    } as never);

    accounts.findByUserId.mockResolvedValue([USD_ACCOUNT]);
    transactions.create.mockResolvedValue(createdTransaction);
  });

  it('creates the expense for the token owner and answers 201', async () => {
    const response = await POST(expenseRequest(VALID_BODY, { key: KEY }));
    const payload = await response.json();

    expect(response.status).toBe(201);
    expect(mockRequireToken).toHaveBeenCalledWith(expect.anything(), 'write');
    expect(accounts.findByUserId).toHaveBeenCalledWith('user-a');
    expect(transactions.create).toHaveBeenCalledWith({
      accountId: 'account-1',
      amountMinor: 1250,
      currencyCode: 'USD',
      type: 'EXPENSE',
      categoryId: 'cat-1',
      description: 'lunch',
      date: '2026-12-02',
    });
    expect(payload.data.transaction).toEqual({
      id: 'tx-1',
      accountId: 'account-1',
      categoryId: 'cat-1',
      type: 'EXPENSE',
      currencyCode: 'USD',
      amountMinor: 1250,
      amount: 12.5,
      description: 'lunch',
      date: '2026-12-02',
      createdAt: '2026-12-02T12:00:00.000Z',
    });
  });

  it('runs the repository write with the explicit token user id', async () => {
    await POST(expenseRequest(VALID_BODY, { key: KEY }));

    const arg = mockCreateServerAppRepository.mock.calls[0][0] as {
      supabase: unknown;
      requestContext?: { userId: string };
    };

    expect(arg.supabase).toBeDefined();
    // Route A (spec L6): the explicit user id replaces the browser session.
    expect(arg.requestContext?.userId).toBe('user-a');
  });

  it('replays the first response on a retry and creates exactly one transaction', async () => {
    const first = await POST(expenseRequest(VALID_BODY, { key: KEY }));
    const firstPayload = await first.json();

    const second = await POST(expenseRequest(VALID_BODY, { key: KEY }));
    const secondPayload = await second.json();

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(secondPayload).toEqual(firstPayload);
    expect(transactions.create).toHaveBeenCalledTimes(1);
    expect(idempotencyStore.complete).toHaveBeenCalledTimes(1);
  });

  it('returns 409 when the same key is reused with a different body', async () => {
    await POST(expenseRequest(VALID_BODY, { key: KEY }));

    const response = await POST(
      expenseRequest({ ...VALID_BODY, amountMajor: 99 }, { key: KEY })
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(transactions.create).toHaveBeenCalledTimes(1);
  });

  it('does not re-run the handler for a key that is still in progress', async () => {
    idempotencyStore.rows.set('user-a:in-progress-key', {
      id: 'idem-inflight',
      user_id: 'user-a',
      key: 'in-progress-key',
      request_hash: 'stale-hash',
      status: 'in_progress',
      response_status: null,
      response_body: null,
      created_at: '2026-12-02T12:00:00.000Z',
      completed_at: null,
    });

    const response = await POST(
      expenseRequest(VALID_BODY, { key: 'in-progress-key' })
    );
    const payload = await response.json();

    // Same key, different body: the conflict is detected before any work.
    expect(response.status).toBe(409);
    expect(payload.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(transactions.create).not.toHaveBeenCalled();
  });

  it('returns 409 for an in-progress key with the same body', async () => {
    const blocked = POST(expenseRequest(VALID_BODY, { key: KEY }));
    const concurrent = await POST(expenseRequest(VALID_BODY, { key: KEY }));
    const payload = await concurrent.json();

    expect(concurrent.status).toBe(409);
    expect(payload.error.code).toBe('IDEMPOTENCY_KEY_IN_PROGRESS');
    expect(transactions.create).toHaveBeenCalledTimes(1);
    await blocked;
  });

  it('returns 400 VALIDATION_ERROR when a write has no Idempotency-Key', async () => {
    const response = await POST(expenseRequest(VALID_BODY));
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(transactions.create).not.toHaveBeenCalled();
    expect(idempotencyStore.rows.size).toBe(0);
  });

  it('returns 403 when the token lacks the write scope', async () => {
    mockRequireToken.mockRejectedValue(
      new InsufficientScopeError('write', ['read'])
    );

    const response = await POST(expenseRequest(VALID_BODY, { key: KEY }));
    const payload = await response.json();

    expect(response.status).toBe(403);
    expect(payload.error.code).toBe('INSUFFICIENT_SCOPE');
    expect(transactions.create).not.toHaveBeenCalled();
    expect(idempotencyStore.rows.size).toBe(0);
  });

  it('refuses an account that belongs to another user', async () => {
    accounts.findByUserId.mockResolvedValue([
      { ...USD_ACCOUNT, id: 'account-b' },
    ]);

    const response = await POST(expenseRequest(VALID_BODY, { key: KEY }));
    const payload = await response.json();

    expect(response.status).toBe(404);
    expect(payload.error.code).toBe('NOT_FOUND');
    expect(accounts.findByUserId).toHaveBeenCalledWith('user-a');
    expect(transactions.create).not.toHaveBeenCalled();
  });

  it('rejects a currency mismatch instead of converting', async () => {
    const response = await POST(
      expenseRequest({ ...VALID_BODY, currencyCode: 'VES' }, { key: KEY })
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(payload.error.details).toMatchObject({
      accountCurrency: 'USD',
      requestCurrency: 'VES',
    });
    expect(transactions.create).not.toHaveBeenCalled();
  });

  it.each([
    ['a zero amount', { amountMajor: 0 }],
    ['a negative amount', { amountMajor: -5 }],
    ['a non-numeric amount', { amountMajor: '12.5' }],
    ['a transfer type', { type: 'TRANSFER_OUT' }],
    ['a missing category', { categoryId: undefined }],
    ['an unparseable date', { date: 'not-a-date' }],
    ['an empty description', { description: '   ' }],
  ])('rejects %s with 400 VALIDATION_ERROR', async (_label, patch) => {
    const response = await POST(
      expenseRequest({ ...VALID_BODY, ...patch }, { key: KEY })
    );

    expect(response.status).toBe(400);
    expect(transactions.create).not.toHaveBeenCalled();
  });

  it('converts the major amount with the account currency decimals', async () => {
    accounts.findByUserId.mockResolvedValue([
      { ...USD_ACCOUNT, currencyCode: 'JPY' },
    ]);

    await POST(
      expenseRequest({ ...VALID_BODY, amountMajor: 500 }, { key: KEY })
    );

    expect(transactions.create).toHaveBeenCalledWith(
      expect.objectContaining({ amountMinor: 500, currencyCode: 'JPY' })
    );
  });
});
