/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';

import { GET } from '@/app/api/v1/taxes/summary/route';
import { InsufficientScopeError } from '@/lib/api/tokens/errors';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { AuthError } from '@/lib/errors/auth-error';
import { createServerAppRepository } from '@/repositories/factory';
import { TransactionType } from '@/types';

import {
  accountRow,
  categoryRow,
  createFakeTaxBackend,
  transactionRow,
} from './support/tax-backend';

/**
 * `GET /api/v1/taxes/summary` (#164, S1/S8).
 *
 * The paid-by-year summary of the two tax categories, for the token owner only,
 * with the base, the rule that groups the charges and the estimate notice.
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

const expenses = TransactionType.EXPENSE;
const income = TransactionType.INCOME;

const backend = createFakeTaxBackend({
  'user-a': {
    baseCurrencyCode: 'USD',
    accounts: [
      accountRow('account-usd', 'USD'),
      accountRow('account-ves', 'VES'),
    ],
    categories: [
      categoryRow('cat-tax', 'Impuestos', expenses),
      categoryRow('cat-fees', 'Comisiones bancarias', expenses),
      categoryRow('cat-food', 'Comida', expenses),
    ],
    transactions: [
      transactionRow({
        id: 't1',
        date: '2026-03-05',
        categoryId: 'cat-tax',
        accountId: 'account-ves',
        currencyCode: 'VES',
        amountMinor: 50_000,
        amountBaseMinor: 1_000,
        description: 'IVA (declaración mensual)',
      }),
      transactionRow({
        id: 't2',
        date: '2026-04-10',
        categoryId: 'cat-tax',
        amountMinor: 2_000,
        amountBaseMinor: 2_000,
        description: 'IGTF (3% pago en divisas)',
      }),
      transactionRow({
        id: 't3',
        date: '2026-05-01',
        categoryId: 'cat-fees',
        accountId: 'account-ves',
        currencyCode: 'VES',
        amountMinor: 30_000,
        amountBaseMinor: 600,
        description: 'Comisión mensual (cuenta)',
      }),
      // Another fiscal year: never counted.
      transactionRow({
        id: 't4',
        date: '2025-12-31',
        categoryId: 'cat-tax',
        amountMinor: 999,
        amountBaseMinor: 999,
        description: 'IVA (diciembre)',
      }),
      // An income and a non-tax expense are not charges.
      transactionRow({
        id: 't5',
        date: '2026-06-01',
        type: income,
        categoryId: 'cat-food',
        amountMinor: 1_500,
        amountBaseMinor: 1_500,
      }),
      transactionRow({
        id: 't6',
        date: '2026-07-01',
        categoryId: 'cat-food',
        amountMinor: 1_234,
        amountBaseMinor: 1_234,
      }),
    ],
  },
  'user-b': {
    baseCurrencyCode: 'USD',
    accounts: [accountRow('other-usd', 'USD')],
    categories: [categoryRow('other-tax', 'Impuestos', expenses)],
    transactions: [
      transactionRow({
        id: 'other-t1',
        date: '2026-02-02',
        categoryId: 'other-tax',
        accountId: 'other-usd',
        amountMinor: 500_000,
        amountBaseMinor: 500_000,
        description: 'IVA de otra persona',
      }),
    ],
  },
});

function summaryRequest(query = '?year=2026'): NextRequest {
  return new NextRequest(`http://localhost/api/v1/taxes/summary${query}`, {
    method: 'GET',
    headers: new Headers({ authorization: 'Bearer ftk_valid' }),
  });
}

describe('GET /api/v1/taxes/summary', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    backend.resetCalls();

    mockRequireToken.mockResolvedValue({
      tokenId: 'token-1',
      userId: 'user-a',
      scopes: ['read'],
    });
    mockGetServiceClient.mockReturnValue(backend.supabase as never);
    mockCreateServerAppRepository.mockImplementation((options) => {
      backend.scopeTo(options?.requestContext?.userId ?? null);
      return backend.repository as never;
    });
  });

  it('returns the year total of both tax categories for the token owner', async () => {
    const response = await GET(summaryRequest());
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.error).toBeNull();
    expect(payload.data.year).toBe(2026);
    expect(payload.data.baseCurrencyCode).toBe('USD');
    expect(payload.data.hasData).toBe(true);

    expect(payload.data.totals).toEqual({
      vesMinor: 80_000,
      ves: 800,
      baseMinor: 3_600,
      base: 36,
      transactionCount: 3,
      vesTransactionCount: 2,
    });

    expect(
      payload.data.categories.map(
        (category: { category: string }) => category.category
      )
    ).toEqual(['Impuestos', 'Comisiones bancarias']);

    const [taxes, fees] = payload.data.categories;
    expect(taxes.categoryId).toBe('cat-tax');
    expect(
      taxes.rows.map((row: { chargeType: string }) => row.chargeType)
    ).toEqual(['IGTF', 'IVA']);
    expect(taxes.totals).toEqual({
      vesMinor: 50_000,
      ves: 500,
      baseMinor: 3_000,
      base: 30,
      transactionCount: 2,
      vesTransactionCount: 1,
    });
    expect(fees.rows[0]).toEqual({
      chargeType: 'Comisión mensual',
      vesMinor: 30_000,
      ves: 300,
      baseMinor: 600,
      base: 6,
      transactionCount: 1,
      vesTransactionCount: 1,
    });
  });

  it('fails the request when the base currency cannot be read', async () => {
    backend.failUserReads(true);

    const response = await GET(summaryRequest());
    const payload = await response.json();

    expect(response.status).toBe(500);
    expect(payload.error.code).toBe('INTERNAL_ERROR');
  });

  it('states the base, the grouping rule and the estimate notice', async () => {
    const response = await GET(summaryRequest());
    const payload = await response.json();

    expect(payload.data.notice).toContain('Estimación');
    expect(payload.data.rules.categories).toEqual([
      'Impuestos',
      'Comisiones bancarias',
    ]);
    expect(payload.data.rules.chargeType).toContain('paréntesis');
    expect(payload.data.rules.baseCurrency).toBe(
      'La moneda base del usuario: cada cargo se suma con su amount_base_minor guardado.'
    );
    expect(payload.data.rules.vesAmount).toContain('bolívares');
  });

  it('never reads another user, even when the query names one', async () => {
    const response = await GET(summaryRequest('?year=2026&userId=user-b'));

    expect(response.status).toBe(400);
  });

  it('scopes every read to the token identity', async () => {
    await GET(summaryRequest());

    const options = mockCreateServerAppRepository.mock.calls[0][0];
    expect(options?.requestContext?.userId).toBe('user-a');
    expect(backend.calls.categoryReads).toBe(1);
    expect(backend.calls.transactionReads).toHaveLength(1);
    expect(backend.calls.transactionReads[0].filters).toEqual({
      types: [expenses],
      categoryIds: ['cat-tax', 'cat-fees'],
    });
  });

  it('checks the token with the read scope', async () => {
    const request = summaryRequest();

    await GET(request);

    expect(mockRequireToken).toHaveBeenCalledWith(request, 'read');
  });

  it('reports an honest empty year instead of an invented zero', async () => {
    const response = await GET(summaryRequest('?year=2019'));
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.data.hasData).toBe(false);
    expect(payload.data.categories).toEqual([]);
    expect(payload.data.totals.transactionCount).toBe(0);
  });

  it('defaults to the current fiscal year', async () => {
    const response = await GET(summaryRequest(''));
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.data.year).toBe(new Date().getFullYear());
  });

  it.each(['?year=abc', '?year=26', '?year=2026-01', '?year=2.026'])(
    'rejects %s with 400',
    async (query) => {
      const response = await GET(summaryRequest(query));
      const payload = await response.json();

      expect(response.status).toBe(400);
      expect(payload.error.code).toBe('VALIDATION_ERROR');
      expect(mockCreateServerAppRepository).not.toHaveBeenCalled();
    }
  );

  it('returns 401 without a usable token', async () => {
    mockRequireToken.mockRejectedValue(
      new AuthError('Missing Authorization header')
    );

    const response = await GET(summaryRequest());

    expect(response.status).toBe(401);
    expect(mockCreateServerAppRepository).not.toHaveBeenCalled();
  });

  it('returns 403 when the token lacks the read scope', async () => {
    mockRequireToken.mockRejectedValue(
      new InsufficientScopeError('read', ['capture'])
    );

    const response = await GET(summaryRequest());
    const payload = await response.json();

    expect(response.status).toBe(403);
    expect(payload.error.code).toBe('INSUFFICIENT_SCOPE');
    expect(mockCreateServerAppRepository).not.toHaveBeenCalled();
  });
});
