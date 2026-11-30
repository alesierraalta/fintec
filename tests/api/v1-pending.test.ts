/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/v1/pending/route';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { createServerAppRepository } from '@/repositories/factory';
import { InsufficientScopeError } from '@/lib/api/tokens/errors';

/**
 * T3 read surface (#148, S1b/S4/S5): `GET /api/v1/pending` answers the items
 * still waiting for confirmation with their proposed values, as structured
 * JSON — no display text and no raw tables.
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

const pendingItems = { findByUser: jest.fn() };

const SUPERMARKET = {
  id: 'pending-1',
  userId: 'user-a',
  kind: 'purchase',
  name: 'supermarket',
  amountBaseMinor: 4500,
  done: false,
  doneAt: null,
  convertedTransactionId: null,
  createdAt: '2026-12-02T10:00:00.000Z',
};

const RENT = {
  id: 'pending-2',
  userId: 'user-a',
  kind: 'payment',
  name: 'rent',
  amountBaseMinor: null,
  done: false,
  doneAt: null,
  convertedTransactionId: null,
  createdAt: '2026-12-02T11:00:00.000Z',
};

const DONE = {
  ...SUPERMARKET,
  id: 'pending-3',
  name: 'paid already',
  done: true,
  doneAt: '2026-12-02T12:00:00.000Z',
  convertedTransactionId: 'tx-9',
};

function readRequest(path = '/api/v1/pending'): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: 'GET',
    headers: new Headers({ authorization: 'Bearer ftk_valid' }),
  });
}

describe('GET /api/v1/pending', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockRequireToken.mockResolvedValue({
      tokenId: 'token-1',
      userId: 'user-a',
      scopes: ['read'],
    });
    mockGetServiceClient.mockReturnValue({ from: jest.fn() } as never);
    mockCreateServerAppRepository.mockReturnValue({ pendingItems } as never);
    pendingItems.findByUser.mockResolvedValue([SUPERMARKET, RENT, DONE]);
  });

  it('returns the pending items contract with their proposed values', async () => {
    const response = await GET(readRequest('/api/v1/pending?currency=USD'));
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.error).toBeNull();
    expect(payload.data.items).toEqual([
      {
        id: 'pending-1',
        kind: 'purchase',
        name: 'supermarket',
        proposed: { currencyCode: 'USD', amountMinor: 4500, amount: 45 },
        done: false,
        doneAt: null,
        convertedTransactionId: null,
        createdAt: '2026-12-02T10:00:00.000Z',
      },
      {
        id: 'pending-2',
        kind: 'payment',
        name: 'rent',
        proposed: { currencyCode: 'USD', amountMinor: null, amount: null },
        done: false,
        doneAt: null,
        convertedTransactionId: null,
        createdAt: '2026-12-02T11:00:00.000Z',
      },
    ]);
    expect(payload.data.count).toBe(2);
  });

  it('leaves the major amount null when the caller names no currency', async () => {
    const response = await GET(readRequest());
    const payload = await response.json();

    expect(payload.data.items[0].proposed).toEqual({
      currencyCode: null,
      amountMinor: 4500,
      amount: null,
    });
  });

  it('never includes items that are already done', async () => {
    const response = await GET(readRequest());
    const payload = await response.json();

    expect(
      payload.data.items.map((item: { id: string }) => item.id)
    ).not.toContain('pending-3');
    expect(pendingItems.findByUser).toHaveBeenCalledWith('user-a');
  });

  it('filters by kind when asked', async () => {
    const response = await GET(readRequest('/api/v1/pending?kind=purchase'));
    const payload = await response.json();

    expect(payload.data.items.map((item: { id: string }) => item.id)).toEqual([
      'pending-1',
    ]);
  });

  it('respects the requested limit', async () => {
    const response = await GET(readRequest('/api/v1/pending?limit=1'));
    const payload = await response.json();

    expect(payload.data.items).toHaveLength(1);
    expect(payload.data.pagination).toEqual({
      page: 1,
      limit: 1,
      offset: 0,
      total: 2,
      totalPages: 2,
      hasMore: true,
      nextPage: 2,
    });
  });

  it.each([
    ['an unknown kind', '?kind=lottery'],
    ['an unsupported currency', '?currency=XXX'],
    ['a limit above the maximum', '?limit=999'],
  ])('rejects %s with 400 VALIDATION_ERROR', async (_label, query) => {
    const response = await GET(readRequest(`/api/v1/pending${query}`));
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 403 when the token lacks the read scope', async () => {
    mockRequireToken.mockRejectedValue(
      new InsufficientScopeError('read', ['write'])
    );

    const response = await GET(readRequest());
    const payload = await response.json();

    expect(response.status).toBe(403);
    expect(payload.error.code).toBe('INSUFFICIENT_SCOPE');
    expect(pendingItems.findByUser).not.toHaveBeenCalled();
  });
});
