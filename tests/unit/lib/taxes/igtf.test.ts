import {
  IGTF_RATE_BASIS_POINTS,
  IGTF_RATE_PERCENT,
  applyRateHalfUp,
  estimateIgtf,
  resolveIgtfAccountSelection,
  type IgtfAccountLike,
  type IgtfTransactionLike,
} from '@/lib/taxes/igtf';
import { defaultIslrSettings } from '@/lib/taxes/islr';
import { saveIgtfAccountIds, saveIslrSettings } from '@/lib/taxes/tax-settings';
import { createClient } from '@/lib/supabase/client';

jest.mock('@/lib/supabase/client', () => ({ createClient: jest.fn() }));

const accounts: IgtfAccountLike[] = [
  { id: 'acc-usd', currencyCode: 'USD' },
  { id: 'acc-usdt', currencyCode: 'USDT' },
  { id: 'acc-ves', currencyCode: 'VES' },
];

function payment(
  overrides: Partial<IgtfTransactionLike> = {}
): IgtfTransactionLike {
  return {
    type: 'EXPENSE',
    date: '2026-04-10',
    accountId: 'acc-usd',
    currencyCode: 'USD',
    amountBaseMinor: 10000,
    ...overrides,
  };
}

describe('IGTF rate', () => {
  it('is stored once, as a verified 3% (300 basis points)', () => {
    expect(IGTF_RATE_BASIS_POINTS).toBe(300);
    expect(IGTF_RATE_PERCENT).toBe(3);
  });
});

describe('applyRateHalfUp', () => {
  it('applies the rate with half-up rounding in integer minor units', () => {
    expect(applyRateHalfUp(10000, IGTF_RATE_BASIS_POINTS)).toBe(300);
    expect(applyRateHalfUp(0, IGTF_RATE_BASIS_POINTS)).toBe(0);
    // 50 * 3% = 1,5 minor units -> rounds up to 2
    expect(applyRateHalfUp(50, IGTF_RATE_BASIS_POINTS)).toBe(2);
    // 49 * 3% = 1,47 -> rounds down to 1
    expect(applyRateHalfUp(49, IGTF_RATE_BASIS_POINTS)).toBe(1);
    expect(applyRateHalfUp(1, IGTF_RATE_BASIS_POINTS)).toBe(0);
  });

  it('rounds symmetrically for negative amounts (refunds)', () => {
    expect(applyRateHalfUp(-50, IGTF_RATE_BASIS_POINTS)).toBe(-2);
    expect(applyRateHalfUp(-49, IGTF_RATE_BASIS_POINTS)).toBe(-1);
  });

  it('rejects non-integer minor units instead of drifting into floats', () => {
    expect(() => applyRateHalfUp(100.5, IGTF_RATE_BASIS_POINTS)).toThrow();
    expect(() => applyRateHalfUp(Number.NaN, IGTF_RATE_BASIS_POINTS)).toThrow();
    expect(() => applyRateHalfUp(10000, 12.5)).toThrow();
  });
});

describe('resolveIgtfAccountSelection', () => {
  it('defaults to every non-VES account when the user never chose', () => {
    expect(
      resolveIgtfAccountSelection({ accounts, savedAccountIds: null })
    ).toEqual({
      accountIds: ['acc-usd', 'acc-usdt'],
      isDefault: true,
    });
    expect(
      resolveIgtfAccountSelection({ accounts, savedAccountIds: undefined })
    ).toEqual({
      accountIds: ['acc-usd', 'acc-usdt'],
      isDefault: true,
    });
  });

  it('honours the saved choice, dropping accounts that no longer exist', () => {
    expect(
      resolveIgtfAccountSelection({
        accounts,
        savedAccountIds: ['acc-usdt', 'acc-deleted'],
      })
    ).toEqual({ accountIds: ['acc-usdt'], isDefault: false });
  });

  it('never counts VES accounts, even if a saved row still lists one', () => {
    expect(
      resolveIgtfAccountSelection({
        accounts,
        savedAccountIds: ['acc-ves', 'acc-usd'],
      })
    ).toEqual({ accountIds: ['acc-usd'], isDefault: false });
  });

  it('keeps an explicit empty selection empty', () => {
    expect(
      resolveIgtfAccountSelection({ accounts, savedAccountIds: [] })
    ).toEqual({ accountIds: [], isDefault: false });
  });

  it('covers an account added after an ISLR-only save (NULL is the default)', () => {
    const later = [...accounts, { id: 'acc-eur', currencyCode: 'EUR' }];
    expect(
      resolveIgtfAccountSelection({ accounts: later, savedAccountIds: null })
    ).toMatchObject({
      accountIds: ['acc-usd', 'acc-usdt', 'acc-eur'],
      isDefault: true,
    });
  });
});

describe('saving the tax settings row', () => {
  const upsert = jest.fn().mockResolvedValue({ error: null });

  beforeEach(() => {
    upsert.mockClear();
    (createClient as jest.Mock).mockReturnValue({
      from: jest.fn(() => ({ upsert })),
    });
  });

  it('writes only the ISLR columns, never igtf_account_ids', async () => {
    // An ISLR-only save must not freeze the implicit default into a snapshot.
    await saveIslrSettings('user-1', defaultIslrSettings());
    expect(upsert.mock.calls[0][0]).not.toHaveProperty('igtf_account_ids');
  });

  it('persists an explicit empty IGTF choice as empty, not as the default', async () => {
    await saveIgtfAccountIds('user-1', []);
    expect(upsert.mock.calls[0][0]).toMatchObject({ igtf_account_ids: [] });
  });
});

describe('estimateIgtf', () => {
  it('estimates the rate over qualifying payments in base currency', () => {
    const estimate = estimateIgtf({
      transactions: [
        payment({ amountBaseMinor: 5000 }),
        payment({
          accountId: 'acc-usdt',
          currencyCode: 'USDT',
          amountBaseMinor: 2500,
        }),
      ],
      accounts,
      selectedAccountIds: ['acc-usd', 'acc-usdt'],
      year: 2026,
    });

    expect(estimate).toEqual({
      year: 2026,
      rateBasisPoints: 300,
      baseMinor: 7500,
      igtfMinor: 225,
      paymentCount: 2,
    });
  });

  it('excludes transfers and debt records', () => {
    const estimate = estimateIgtf({
      transactions: [
        payment({ amountBaseMinor: 10000 }),
        payment({
          type: 'TRANSFER_OUT',
          transferId: 'tr-1',
          amountBaseMinor: 90000,
        }),
        payment({ transferId: 'tr-1', amountBaseMinor: 90000 }),
        payment({ isDebt: true, amountBaseMinor: 90000 }),
      ],
      accounts,
      selectedAccountIds: ['acc-usd'],
      year: 2026,
    });

    expect(estimate.baseMinor).toBe(10000);
    expect(estimate.igtfMinor).toBe(300);
    expect(estimate.paymentCount).toBe(1);
  });

  it('only counts the accounts the user selected, never VES accounts', () => {
    const estimate = estimateIgtf({
      transactions: [
        payment({ accountId: 'acc-usd', amountBaseMinor: 10000 }),
        payment({ accountId: 'acc-usdt', amountBaseMinor: 20000 }),
        payment({
          accountId: 'acc-ves',
          currencyCode: 'VES',
          amountBaseMinor: 40000,
        }),
      ],
      accounts,
      selectedAccountIds: ['acc-usdt', 'acc-ves'],
      year: 2026,
    });

    expect(estimate.baseMinor).toBe(20000);
    expect(estimate.igtfMinor).toBe(600);
    expect(estimate.paymentCount).toBe(1);
  });

  it('counts income records as out of scope and other years as separate', () => {
    const estimate = estimateIgtf({
      transactions: [
        payment({ type: 'INCOME', amountBaseMinor: 10000 }),
        payment({ date: '2025-12-31', amountBaseMinor: 10000 }),
      ],
      accounts,
      selectedAccountIds: ['acc-usd'],
      year: 2026,
    });

    expect(estimate).toEqual({
      year: 2026,
      rateBasisPoints: 300,
      baseMinor: 0,
      igtfMinor: 0,
      paymentCount: 0,
    });
  });

  it('reports no payments rather than an invented amount when nothing qualifies', () => {
    const estimate = estimateIgtf({
      transactions: [],
      accounts,
      selectedAccountIds: [],
      year: 2026,
    });

    expect(estimate.baseMinor).toBe(0);
    expect(estimate.igtfMinor).toBe(0);
    expect(estimate.paymentCount).toBe(0);
  });

  it('rounds the yearly estimate half-up in minor units', () => {
    const estimate = estimateIgtf({
      transactions: [payment({ amountBaseMinor: 50 })],
      accounts,
      selectedAccountIds: ['acc-usd'],
      year: 2026,
    });

    expect(estimate.baseMinor).toBe(50);
    expect(estimate.igtfMinor).toBe(2);
  });
});
