/**
 * @jest-environment node
 */
import {
  parseTransferInput,
  resolveTransferExchangeRate,
  toTransferContract,
} from '@/lib/api/v1/transfers';
import { ValidationError } from '@/lib/errors/validation-error';

/**
 * Contract tests for the T3 transfer write (#148, S1b/S4/S5).
 *
 * The load-bearing rule: a cross-currency transfer without a positive rate is
 * a typed 400. It must never be resolved as 1:1, because 1:1 between USD and
 * VES would move the wrong amount of money.
 */

const VALID_BODY = {
  fromAccountId: 'account-usd',
  toAccountId: 'account-ves',
  amountMajor: 10,
  exchangeRate: 41.2,
  description: 'to my bolivars',
  date: '2026-12-02',
};

describe('resolveTransferExchangeRate', () => {
  it('uses the provided rate for a cross-currency transfer', () => {
    expect(
      resolveTransferExchangeRate({
        fromCurrency: 'USD',
        toCurrency: 'VES',
        exchangeRate: 41.2,
      })
    ).toEqual({ rate: 41.2, sameCurrency: false, rateSource: 'client' });
  });

  it('forces 1 for a same-currency transfer and ignores a provided rate', () => {
    expect(
      resolveTransferExchangeRate({
        fromCurrency: 'USD',
        toCurrency: 'USD',
        exchangeRate: 41.2,
      })
    ).toEqual({ rate: 1, sameCurrency: true, rateSource: null });
  });

  it('never falls back to 1:1 when a cross-currency rate is missing', () => {
    expect(() =>
      resolveTransferExchangeRate({
        fromCurrency: 'USD',
        toCurrency: 'VES',
      })
    ).toThrow(ValidationError);

    try {
      resolveTransferExchangeRate({
        fromCurrency: 'USD',
        toCurrency: 'VES',
      });
    } catch (error) {
      const validation = error as ValidationError;
      expect(validation.code).toBe('VALIDATION_ERROR');
      expect(validation.details).toMatchObject({
        fromCurrency: 'USD',
        toCurrency: 'VES',
        reason: 'exchange_rate_required',
      });
    }
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, null, '41.2'])(
    'rejects a non-positive or non-numeric rate (%s) instead of converting',
    (exchangeRate) => {
      expect(() =>
        resolveTransferExchangeRate({
          fromCurrency: 'USD',
          toCurrency: 'VES',
          exchangeRate: exchangeRate as number,
        })
      ).toThrow(
        exchangeRate === null
          ? 'An exchange rate is required between USD and VES'
          : 'exchangeRate must be a positive finite number'
      );
    }
  );
});

describe('parseTransferInput', () => {
  it('parses a complete transfer body', () => {
    expect(parseTransferInput(VALID_BODY)).toEqual({
      fromAccountId: 'account-usd',
      toAccountId: 'account-ves',
      amountMajor: 10,
      exchangeRate: 41.2,
      description: 'to my bolivars',
      date: '2026-12-02',
    });
  });

  it('treats the optional members as absent', () => {
    expect(
      parseTransferInput({
        fromAccountId: 'account-usd',
        toAccountId: 'account-ves',
        amountMajor: 10,
      })
    ).toEqual({
      fromAccountId: 'account-usd',
      toAccountId: 'account-ves',
      amountMajor: 10,
      exchangeRate: undefined,
      description: undefined,
      date: undefined,
    });
  });

  it.each([
    ['a missing source account', { fromAccountId: undefined }],
    ['a missing destination account', { toAccountId: undefined }],
    ['the same account on both sides', { toAccountId: 'account-usd' }],
    ['a zero amount', { amountMajor: 0 }],
    ['a negative amount', { amountMajor: -10 }],
    ['a non-numeric amount', { amountMajor: '10' }],
    ['an unparseable date', { date: 'not-a-date' }],
    ['a non-numeric rate', { exchangeRate: '41.2' }],
    ['a blank description', { description: '   ' }],
  ])('rejects %s with a typed validation error', (_label, patch) => {
    expect(() => parseTransferInput({ ...VALID_BODY, ...patch })).toThrow(
      ValidationError
    );
  });

  it('caps the description length', () => {
    expect(() =>
      parseTransferInput({
        ...VALID_BODY,
        description: 'a'.repeat(501),
      })
    ).toThrow('description must be at most 500 characters');
  });
});

describe('toTransferContract', () => {
  it('projects both legs with the rate that was applied', () => {
    expect(
      toTransferContract({
        result: {
          transferId: 'transfer-1',
          fromTransactionId: 'tx-out',
          toTransactionId: 'tx-in',
        },
        input: {
          fromAccountId: 'account-usd',
          toAccountId: 'account-ves',
          amountMinor: 1000,
          description: 'to my bolivars',
          date: '2026-12-02',
        },
        fromCurrency: 'USD',
        toCurrency: 'VES',
        exchangeRate: { rate: 41.2, sameCurrency: false, rateSource: 'client' },
      })
    ).toEqual({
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

  it('keeps both legs identical for a same-currency transfer', () => {
    const contract = toTransferContract({
      result: { transferId: 'transfer-2' },
      input: {
        fromAccountId: 'account-usd',
        toAccountId: 'account-usd-2',
        amountMinor: 2500,
      },
      fromCurrency: 'USD',
      toCurrency: 'USD',
      exchangeRate: { rate: 1, sameCurrency: true, rateSource: null },
    });

    expect(contract).toMatchObject({
      amountMinor: 2500,
      targetAmountMinor: 2500,
      targetAmount: 25,
      exchangeRate: 1,
      sameCurrency: true,
      description: null,
      fromTransactionId: null,
      toTransactionId: null,
    });
  });
});
