/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';

import { GET } from '@/app/api/v1/taxes/igtf/route';
import { InsufficientScopeError } from '@/lib/api/tokens/errors';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { AuthError } from '@/lib/errors/auth-error';
import { createServerAppRepository } from '@/repositories/factory';
import { TransactionType } from '@/types';

import {
  accountRow,
  createFakeTaxBackend,
  transactionRow,
} from './support/tax-backend';

/**
 * `GET /api/v1/taxes/igtf` (#164, S3/S8).
 *
 * The IGTF estimate for the token owner: the base (payments from the selected
 * non-VES accounts), the 3% rate with its source, and the resulting amount.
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

const accounts = [
  accountRow('account-usd', 'USD'),
  accountRow('account-usdt', 'USDT'),
  accountRow('account-ves', 'VES'),
];

const transactions = [
  transactionRow({
    id: 'p1',
    date: '2026-02-01',
    accountId: 'account-usd',
    amountMinor: 1_000,
  }),
  transactionRow({
    id: 'p2',
    date: '2026-03-01',
    accountId: 'account-usdt',
    currencyCode: 'USDT',
    amountMinor: 2_000,
  }),
  // Paid from a bolívar account: not an IGTF payment.
  transactionRow({
    id: 'p3',
    date: '2026-02-05',
    accountId: 'account-ves',
    currencyCode: 'VES',
    amountMinor: 500_000,
    amountBaseMinor: 10_000,
  }),
  // A transfer, a linked transfer leg and a debt record never count.
  transactionRow({
    id: 'p4',
    date: '2026-02-06',
    type: TransactionType.TRANSFER_OUT,
    accountId: 'account-usd',
    amountMinor: 4_000,
  }),
  transactionRow({
    id: 'p5',
    date: '2026-02-07',
    accountId: 'account-usd',
    amountMinor: 5_000,
    transferId: 'tr-1',
  }),
  transactionRow({
    id: 'p6',
    date: '2026-02-08',
    accountId: 'account-usd',
    amountMinor: 7_000,
    isDebt: true,
  }),
  // Another fiscal year.
  transactionRow({
    id: 'p7',
    date: '2025-01-01',
    accountId: 'account-usd',
    amountMinor: 999,
  }),
];

function backendWith(taxSettings?: Record<string, unknown> | null) {
  return createFakeTaxBackend({
    'user-a': {
      baseCurrencyCode: 'USD',
      accounts,
      transactions,
      taxSettings: taxSettings ?? null,
    },
    'user-b': {
      baseCurrencyCode: 'USD',
      accounts: [accountRow('other-usd', 'USD')],
      transactions: [
        transactionRow({
          id: 'other-p1',
          date: '2026-02-01',
          accountId: 'other-usd',
          amountMinor: 900_000,
        }),
      ],
    },
  });
}

let backend = backendWith();

function igtfRequest(query = '?year=2026'): NextRequest {
  return new NextRequest(`http://localhost/api/v1/taxes/igtf${query}`, {
    method: 'GET',
    headers: new Headers({ authorization: 'Bearer ftk_valid' }),
  });
}

function primeBackend(next: ReturnType<typeof backendWith>): void {
  backend = next;
  mockGetServiceClient.mockReturnValue(backend.supabase as never);
  mockCreateServerAppRepository.mockImplementation((options) => {
    backend.scopeTo(options?.requestContext?.userId ?? null);
    return backend.repository as never;
  });
}

describe('GET /api/v1/taxes/igtf', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockRequireToken.mockResolvedValue({
      tokenId: 'token-1',
      userId: 'user-a',
      scopes: ['read'],
    });
    primeBackend(backendWith());
  });

  it('estimates 3% of the year payments made from non-VES accounts', async () => {
    const response = await GET(igtfRequest());
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.data.year).toBe(2026);
    expect(payload.data.baseCurrencyCode).toBe('USD');
    expect(payload.data.hasData).toBe(true);

    expect(payload.data.estimate).toEqual({
      year: 2026,
      rateBasisPoints: 300,
      baseMinor: 3_000,
      base: 30,
      igtfMinor: 90,
      igtf: 0.9,
      paymentCount: 2,
    });

    // Never chosen before: every foreign-currency account counts.
    expect(payload.data.selection).toEqual({
      accountIds: ['account-usd', 'account-usdt'],
      isDefault: true,
    });
  });

  it('states the rate, its source and which payments are counted', async () => {
    const response = await GET(igtfRequest());
    const payload = await response.json();

    expect(payload.data.notice).toContain('Estimación');
    expect(payload.data.rules.rateBasisPoints).toBe(300);
    expect(payload.data.rules.ratePercent).toBe(3);
    expect(payload.data.rules.source).toContain('Gaceta Oficial');
    expect(payload.data.rules.countedPayments).toContain('no en bolívares');
  });

  it('respects the accounts the user chose for the estimate', async () => {
    primeBackend(
      backendWith({
        igtf_account_ids: ['account-usd'],
        islr_ut_value_minor: 4300,
      })
    );

    const response = await GET(igtfRequest());
    const payload = await response.json();

    expect(payload.data.selection).toEqual({
      accountIds: ['account-usd'],
      isDefault: false,
    });
    expect(payload.data.estimate.baseMinor).toBe(1_000);
    expect(payload.data.estimate.igtfMinor).toBe(30);
    expect(payload.data.estimate.paymentCount).toBe(1);
  });

  it('honours an explicit empty choice instead of counting everything', async () => {
    primeBackend(backendWith({ igtf_account_ids: [] }));

    const response = await GET(igtfRequest());
    const payload = await response.json();

    expect(payload.data.selection.isDefault).toBe(false);
    expect(payload.data.selection.accountIds).toEqual([]);
    expect(payload.data.hasData).toBe(false);
    expect(payload.data.estimate.paymentCount).toBe(0);
  });

  it('reads the payments of the token owner only', async () => {
    await GET(igtfRequest());

    expect(backend.calls.accountReads).toEqual(['user-a']);
    const filters = backend.calls.transactionReads[0].filters;
    expect(filters).toEqual({
      types: [expenses],
      accountIds: ['account-usd', 'account-usdt'],
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
    });
  });

  it('checks the token with the read scope', async () => {
    const request = igtfRequest();

    await GET(request);

    expect(mockRequireToken).toHaveBeenCalledWith(request, 'read');
  });

  it('rejects a year that is not a four-digit fiscal year', async () => {
    const response = await GET(igtfRequest('?year=nope'));
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(mockCreateServerAppRepository).not.toHaveBeenCalled();
  });

  it('returns 401 without a usable token', async () => {
    mockRequireToken.mockRejectedValue(
      new AuthError('Invalid or revoked API token')
    );

    const response = await GET(igtfRequest());

    expect(response.status).toBe(401);
    expect(mockCreateServerAppRepository).not.toHaveBeenCalled();
  });

  it('returns 403 when the token lacks the read scope', async () => {
    mockRequireToken.mockRejectedValue(
      new InsufficientScopeError('read', ['write'])
    );

    const response = await GET(igtfRequest());
    const payload = await response.json();

    expect(response.status).toBe(403);
    expect(payload.error.code).toBe('INSUFFICIENT_SCOPE');
    expect(mockCreateServerAppRepository).not.toHaveBeenCalled();
  });
});
