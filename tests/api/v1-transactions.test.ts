/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/v1/transactions/route';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { createServerAppRepository } from '@/repositories/factory';
import { createClient } from '@/lib/supabase/server';
import { AuthError } from '@/lib/errors/auth-error';
import { InsufficientScopeError } from '@/lib/api/tokens/errors';

/**
 * T3 read surface (#148, specs S1b/S4/S5): `GET /api/v1/transactions` answers a
 * structured JSON query — never display text, never raw tables — with amounts
 * in minor units and their currency, filtered and paginated explicitly.
 */

jest.mock('@/lib/api/tokens/require-token', () => ({
  requireToken: jest.fn(),
}));

jest.mock('@/lib/api/tokens/service-client', () => ({
  getExternalApiServiceClient: jest.fn(),
}));

jest.mock('@/lib/supabase/server', () => ({
  createClient: jest.fn(),
}));

jest.mock('@/repositories/factory', () => ({
  createServerAppRepository: jest.fn(),
}));

const mockRequireToken = requireToken as jest.MockedFunction<
  typeof requireToken
>;
const mockGetServiceClient = getExternalApiServiceClient as jest.MockedFunction<
  typeof getExternalApiServiceClient
>;
const mockCreateClient = createClient as jest.MockedFunction<
  typeof createClient
>;
const mockCreateServerAppRepository =
  createServerAppRepository as jest.MockedFunction<
    typeof createServerAppRepository
  >;

const transactions = { findByFilters: jest.fn() };

const LUNCH = {
  id: 'tx-1',
  type: 'EXPENSE',
  accountId: 'account-1',
  categoryId: 'cat-food',
  currencyCode: 'USD',
  amountMinor: 1250,
  amountBaseMinor: 1250,
  exchangeRate: 1,
  date: '2026-12-02',
  description: 'lunch',
  createdAt: '2026-12-02T12:00:00.000Z',
  updatedAt: '2026-12-02T12:00:00.000Z',
};

const SALARY = {
  id: 'tx-2',
  type: 'INCOME',
  accountId: 'account-1',
  currencyCode: 'USD',
  amountMinor: 250000,
  amountBaseMinor: 250000,
  exchangeRate: 1,
  date: '2026-12-01',
  description: 'salary',
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-01T09:00:00.000Z',
};

function readRequest(path = '/api/v1/transactions'): NextRequest {
  const headers = new Headers({ authorization: 'Bearer ftk_valid' });

  return new NextRequest(`http://localhost${path}`, {
    method: 'GET',
    headers,
  });
}

function paginated(items: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    data: items,
    total: items.length,
    page: 1,
    limit: 50,
    totalPages: 1,
    ...overrides,
  };
}

describe('GET /api/v1/transactions', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockRequireToken.mockResolvedValue({
      tokenId: 'token-1',
      userId: 'user-a',
      scopes: ['read'],
    });
    mockGetServiceClient.mockReturnValue({ from: jest.fn() } as never);
    mockCreateServerAppRepository.mockReturnValue({ transactions } as never);
    transactions.findByFilters.mockResolvedValue(paginated([LUNCH, SALARY]));
  });

  it('returns the transactions contract with amounts in minor units and their currency', async () => {
    const response = await GET(readRequest());
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.error).toBeNull();
    expect(payload.data.transactions).toEqual([
      {
        id: 'tx-1',
        type: 'EXPENSE',
        accountId: 'account-1',
        categoryId: 'cat-food',
        currencyCode: 'USD',
        amountMinor: 1250,
        amount: 12.5,
        amountBaseMinor: 1250,
        exchangeRate: 1,
        date: '2026-12-02',
        description: 'lunch',
        transferId: null,
        pending: false,
        createdAt: '2026-12-02T12:00:00.000Z',
      },
      {
        id: 'tx-2',
        type: 'INCOME',
        accountId: 'account-1',
        categoryId: null,
        currencyCode: 'USD',
        amountMinor: 250000,
        amount: 2500,
        amountBaseMinor: 250000,
        exchangeRate: 1,
        date: '2026-12-01',
        description: 'salary',
        transferId: null,
        pending: false,
        createdAt: '2026-12-01T09:00:00.000Z',
      },
    ]);
  });

  it('reads through the service client scoped by the token user id', async () => {
    await GET(readRequest());

    const arg = mockCreateServerAppRepository.mock.calls[0][0] as {
      supabase: unknown;
      requestContext?: { userId: string };
    };

    expect(arg.supabase).toBeDefined();
    // Route A (spec L6): the token user id replaces the browser session.
    expect(arg.requestContext?.userId).toBe('user-a');
    expect(mockRequireToken).toHaveBeenCalledWith(expect.anything(), 'read');
    expect(mockCreateClient).not.toHaveBeenCalled();
  });

  it('translates every supported filter into the repository query', async () => {
    await GET(
      readRequest(
        '/api/v1/transactions?dateFrom=2026-12-01&dateTo=2026-12-31' +
          '&type=EXPENSE,INCOME&accountId=account-1,account-2' +
          '&categoryId=cat-food&q=lunch&limit=25&page=2'
      )
    );

    expect(transactions.findByFilters).toHaveBeenCalledWith(
      {
        dateFrom: '2026-12-01',
        dateTo: '2026-12-31',
        types: ['EXPENSE', 'INCOME'],
        accountIds: ['account-1', 'account-2'],
        categoryIds: ['cat-food'],
        search: 'lunch',
      },
      { page: 2, limit: 25, sortBy: 'date', sortOrder: 'desc' }
    );
  });

  it('applies an explicit default limit and reports the pagination meta', async () => {
    transactions.findByFilters.mockResolvedValue(
      paginated([LUNCH, SALARY], { total: 120, totalPages: 3 })
    );

    const response = await GET(readRequest());
    const payload = await response.json();

    expect(transactions.findByFilters).toHaveBeenCalledWith(
      {},
      { page: 1, limit: 50, sortBy: 'date', sortOrder: 'desc' }
    );
    expect(payload.data.pagination).toEqual({
      page: 1,
      limit: 50,
      offset: 0,
      total: 120,
      totalPages: 3,
      hasMore: true,
      nextPage: 2,
    });
  });

  it('respects the requested limit and never returns more than it', async () => {
    transactions.findByFilters.mockResolvedValue(
      paginated([LUNCH], { limit: 1, total: 5, totalPages: 5 })
    );

    const response = await GET(readRequest('/api/v1/transactions?limit=1'));
    const payload = await response.json();

    expect(transactions.findByFilters).toHaveBeenCalledWith(
      {},
      { page: 1, limit: 1, sortBy: 'date', sortOrder: 'desc' }
    );
    expect(payload.data.pagination.limit).toBe(1);
    expect(payload.data.pagination.hasMore).toBe(true);
    expect(payload.data.transactions).toHaveLength(1);
  });

  it('reports no next page on the last page', async () => {
    transactions.findByFilters.mockResolvedValue(
      paginated([LUNCH], { total: 1, totalPages: 1 })
    );

    const response = await GET(readRequest());
    const payload = await response.json();

    expect(payload.data.pagination.hasMore).toBe(false);
    expect(payload.data.pagination.nextPage).toBeNull();
  });

  it.each([
    ['an unknown type', '?type=NOPE'],
    ['an unparseable date', '?dateFrom=not-a-date'],
    ['an inverted date range', '?dateFrom=2026-12-31&dateTo=2026-12-01'],
    ['a non numeric limit', '?limit=ten'],
    ['a zero limit', '?limit=0'],
    ['a limit above the maximum', '?limit=201'],
    ['a non numeric page', '?page=first'],
    ['a page below one', '?page=0'],
  ])('rejects %s with 400 VALIDATION_ERROR', async (_label, query) => {
    const response = await GET(readRequest(`/api/v1/transactions${query}`));
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(transactions.findByFilters).not.toHaveBeenCalled();
  });

  it('returns 401 for an invalid or revoked token', async () => {
    mockRequireToken.mockRejectedValue(
      new AuthError('Invalid or revoked API token')
    );

    const response = await GET(readRequest());

    expect(response.status).toBe(401);
    expect(transactions.findByFilters).not.toHaveBeenCalled();
  });

  it('returns 403 when the token lacks the read scope', async () => {
    mockRequireToken.mockRejectedValue(
      new InsufficientScopeError('read', ['write'])
    );

    const response = await GET(readRequest());
    const payload = await response.json();

    expect(response.status).toBe(403);
    expect(payload.error.code).toBe('INSUFFICIENT_SCOPE');
    expect(transactions.findByFilters).not.toHaveBeenCalled();
  });
});
