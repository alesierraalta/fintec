/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';

import { GET } from '@/app/api/v1/taxes/islr/route';
import { InsufficientScopeError } from '@/lib/api/tokens/errors';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { AuthError } from '@/lib/errors/auth-error';
import { createServerAppRepository } from '@/repositories/factory';
import { TransactionType } from '@/types';

import {
  accountRow,
  createFakeTaxBackend,
  rateRow,
  transactionRow,
} from './support/tax-backend';

/**
 * `GET /api/v1/taxes/islr` (#164, S4/S8).
 *
 * The annual ISLR estimate of a resident individual for the token owner: the
 * year's incomes converted to bolívares, the UT value and the Tarifa N° 1 with
 * their sources, the breakdown, and the filing verdict.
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

const income = TransactionType.INCOME;

const incomes = [
  transactionRow({
    id: 'i1',
    date: '2026-01-15',
    type: income,
    accountId: 'account-usd',
    amountMinor: 100_000,
    amountBaseMinor: 100_000,
  }),
  transactionRow({
    id: 'i2',
    date: '2026-02-15',
    type: income,
    accountId: 'account-ves',
    currencyCode: 'VES',
    amountMinor: 4_300_000,
    amountBaseMinor: 4_300_000,
  }),
  transactionRow({
    id: 'i3',
    date: '2026-03-15',
    type: income,
    accountId: 'account-eur',
    currencyCode: 'EUR',
    amountMinor: 10_000,
    amountBaseMinor: 10_600,
  }),
  // Another fiscal year.
  transactionRow({
    id: 'i4',
    date: '2025-12-20',
    type: income,
    amountMinor: 9_999_999,
  }),
];

const rates = [
  rateRow('USD', 'VES', 40, '2026-01-01'),
  rateRow('EUR', 'VES', 45, '2026-01-01'),
];

function backendWith(
  options: {
    taxSettings?: Record<string, unknown> | null;
    rates?: typeof rates;
  } = {}
) {
  return createFakeTaxBackend({
    'user-a': {
      baseCurrencyCode: 'USD',
      accounts: [
        accountRow('account-usd', 'USD'),
        accountRow('account-ves', 'VES'),
        accountRow('account-eur', 'EUR'),
      ],
      transactions: incomes,
      rates: options.rates ?? rates,
      taxSettings: options.taxSettings ?? null,
    },
    'user-b': {
      baseCurrencyCode: 'USD',
      accounts: [accountRow('other-usd', 'USD')],
      transactions: [
        transactionRow({
          id: 'other-i1',
          date: '2026-01-15',
          type: income,
          accountId: 'other-usd',
          amountMinor: 99_000_000,
        }),
      ],
      rates,
    },
  });
}

let backend = backendWith();

function islrRequest(query = '?year=2026'): NextRequest {
  return new NextRequest(`http://localhost/api/v1/taxes/islr${query}`, {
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

describe('GET /api/v1/taxes/islr', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockRequireToken.mockResolvedValue({
      tokenId: 'token-1',
      userId: 'user-a',
      scopes: ['read'],
    });
    primeBackend(backendWith());
  });

  it('estimates the year ISLR from the incomes converted to bolívares', async () => {
    const response = await GET(islrRequest());
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.data.year).toBe(2026);
    expect(payload.data.hasData).toBe(true);
    expect(payload.data.income.totalVesMinor).toBe(8_750_000);
    expect(payload.data.income.incomeCount).toBe(3);
    expect(payload.data.income.missingRateCount).toBe(0);

    const estimate = payload.data.estimate;
    expect(estimate.utValueMinor).toBe(4300);
    expect(estimate.deductionMode).toBe('unico');
    expect(estimate.deductionVesMinor).toBe(3_328_200);
    expect(estimate.rentaGravableVesMinor).toBe(5_421_800);
    expect(estimate.bracket.ratePercent).toBe(9);
    expect(estimate.impuestoCausadoVesMinor).toBe(358_962);
    expect(estimate.rebajasVesMinor).toBe(43_000);
    expect(estimate.impuestoAPagarVesMinor).toBe(315_962);
    expect(estimate.filingVerdict).toBe('must_file');
    expect(estimate.steps.length).toBeGreaterThan(0);
  });

  it('states the UT value, the tariff and their sources', async () => {
    const response = await GET(islrRequest());
    const payload = await response.json();

    expect(payload.data.notice).toContain('Estimación');
    expect(payload.data.notice).toContain('contador');
    expect(payload.data.rules.utValueMinor).toBe(4300);
    expect(payload.data.rules.utValue).toBe(43);
    expect(payload.data.rules.utSource).toContain('Providencia');
    expect(payload.data.rules.source).toContain('Ley de ISLR');
    expect(payload.data.rules.tariff).toHaveLength(8);
    expect(payload.data.rules.tariff[0]).toEqual({
      upToUt: 1000,
      ratePercent: 6,
      sustraendoUt: 0,
    });
  });

  it('applies the settings the user saved', async () => {
    primeBackend(
      backendWith({
        taxSettings: {
          islr_ut_value_minor: 5000,
          islr_excluded_income_ids: ['i2'],
          islr_deduction_mode: 'unico',
          islr_family_loads: 0,
        },
      })
    );

    const response = await GET(islrRequest());
    const payload = await response.json();

    expect(payload.data.settings.utValueMinor).toBe(5000);
    expect(payload.data.income.incomeCount).toBe(2);
    expect(payload.data.income.excludedIncomeCount).toBe(1);
    expect(payload.data.income.totalVesMinor).toBe(4_450_000);
    expect(payload.data.estimate.utValueMinor).toBe(5000);
    // 580.000 VES gravables al 6% son 34.800 VES de impuesto causado, y las
    // rebajas (10 UT = 50.000 VES) lo dejan en cero: nunca negativo.
    expect(payload.data.estimate.impuestoCausadoVesMinor).toBe(34_800);
    expect(payload.data.estimate.impuestoAPagarVesMinor).toBe(0);
  });

  it('discloses an income it could not convert instead of counting it as zero', async () => {
    primeBackend(
      backendWith({ rates: [rateRow('USD', 'VES', 40, '2026-01-01')] })
    );

    const response = await GET(islrRequest());
    const payload = await response.json();

    expect(payload.data.income.totalVesMinor).toBe(8_300_000);
    expect(payload.data.income.missingRateCount).toBe(1);
    expect(payload.data.income.missingRateBaseMinor).toBe(10_600);
  });

  it('converts a January income with the last rate published before the year', async () => {
    primeBackend(
      createFakeTaxBackend({
        'user-a': {
          baseCurrencyCode: 'USD',
          accounts: [accountRow('account-usd', 'USD')],
          transactions: [
            transactionRow({
              id: 'jan-2',
              date: '2026-01-02',
              type: income,
              accountId: 'account-usd',
              amountMinor: 100_000,
              amountBaseMinor: 100_000,
            }),
          ],
          rates: [rateRow('USD', 'VES', 40, '2025-12-30')],
        },
      })
    );

    const response = await GET(islrRequest());
    const payload = await response.json();

    expect(payload.data.income.totalVesMinor).toBe(4_000_000);
    expect(payload.data.income.missingRateCount).toBe(0);
  });

  it('answers an honest empty year when there is no income', async () => {
    const response = await GET(islrRequest('?year=2019'));
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.data.hasData).toBe(false);
    expect(payload.data.income.incomeCount).toBe(0);
    expect(payload.data.estimate.filingVerdict).toBe('not_required');
  });

  it('scopes every read to the token identity', async () => {
    await GET(islrRequest());

    expect(
      mockCreateServerAppRepository.mock.calls[0][0]?.requestContext?.userId
    ).toBe('user-a');
    expect(backend.calls.transactionReads[0].filters).toEqual({
      types: [income],
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
    });
    expect(backend.calls.rateReads).toEqual([
      { dateFrom: '2025-12-01', dateTo: '2026-12-31' },
    ]);
  });

  it('checks the token with the read scope', async () => {
    const request = islrRequest();

    await GET(request);

    expect(mockRequireToken).toHaveBeenCalledWith(request, 'read');
  });

  it('rejects a year that is not a four-digit fiscal year', async () => {
    const response = await GET(islrRequest('?year=26'));
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(mockCreateServerAppRepository).not.toHaveBeenCalled();
  });

  it('returns 401 without a usable token', async () => {
    mockRequireToken.mockRejectedValue(
      new AuthError('Malformed Authorization header')
    );

    const response = await GET(islrRequest());

    expect(response.status).toBe(401);
    expect(mockCreateServerAppRepository).not.toHaveBeenCalled();
  });

  it('returns 403 when the token lacks the read scope', async () => {
    mockRequireToken.mockRejectedValue(
      new InsufficientScopeError('read', ['capture'])
    );

    const response = await GET(islrRequest());
    const payload = await response.json();

    expect(response.status).toBe(403);
    expect(payload.error.code).toBe('INSUFFICIENT_SCOPE');
    expect(mockCreateServerAppRepository).not.toHaveBeenCalled();
  });
});
