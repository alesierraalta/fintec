/**
 * @jest-environment node
 */
import {
  RATE_PROVIDERS,
  toRateQuote,
  toRatesContract,
} from '@/lib/api/v1/rates';

/**
 * Contract tests for the T3 rates read (#148, S1b/S4): an unavailable quote
 * must be an explicit state, never a rate of 0.
 */

describe('toRateQuote', () => {
  it('projects an available quote with its timestamp', () => {
    expect(
      toRateQuote('bcv', {
        date: '2026-12-02',
        usd: 36.54,
        source: 'bcv',
        timestamp: '2026-12-02T13:05:00.000Z',
      })
    ).toEqual({
      provider: 'bcv',
      pair: 'USD/VES',
      status: 'available',
      rate: 36.54,
      quotedAt: '2026-12-02T13:05:00.000Z',
      date: '2026-12-02',
      source: 'bcv',
      reason: null,
    });
  });

  it('projects a missing quote as unavailable, never as zero', () => {
    const quote = toRateQuote('binance', null);

    expect(quote).toEqual({
      provider: 'binance',
      pair: 'USD/VES',
      status: 'unavailable',
      rate: null,
      quotedAt: null,
      date: null,
      source: null,
      reason: 'no_rate_recorded',
    });
    expect(quote.rate).not.toBe(0);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'treats a stored rate of %s as unavailable',
    (usd) => {
      const quote = toRateQuote('bcv', {
        date: '2026-12-02',
        usd,
        source: 'bcv',
        timestamp: '2026-12-02T13:05:00.000Z',
      });

      expect(quote.status).toBe('unavailable');
      expect(quote.rate).toBeNull();
      expect(quote.reason).toBe('invalid_rate');
    }
  );

  it('keeps the timestamp null when the row carries none', () => {
    expect(
      toRateQuote('bcv', {
        date: '2026-12-02',
        usd: 36.54,
        source: 'bcv',
        timestamp: null as unknown as string,
      }).quotedAt
    ).toBeNull();
  });
});

describe('toRatesContract', () => {
  it('lists every configured provider and counts the available ones', () => {
    const contract = toRatesContract({
      bcv: {
        date: '2026-12-02',
        usd: 36.54,
        source: 'bcv',
        timestamp: '2026-12-02T13:05:00.000Z',
      },
      binance: null,
    });

    expect(RATE_PROVIDERS).toEqual(['bcv', 'binance']);
    expect(contract.pair).toBe('USD/VES');
    expect(contract.baseCurrency).toBe('USD');
    expect(contract.quoteCurrency).toBe('VES');
    expect(contract.rates.bcv.status).toBe('available');
    expect(contract.rates.binance.status).toBe('unavailable');
    expect(contract.unavailableProviders).toEqual(['binance']);
    expect(contract.availableCount).toBe(1);
  });
});
