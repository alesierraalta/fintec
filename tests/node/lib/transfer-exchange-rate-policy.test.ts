import { resolveTransferExchangeRate } from '@/lib/transfers/transfer-policy';

describe('resolveTransferExchangeRate', () => {
  it('forces rate 1 for a same-currency transfer', () => {
    const resolution = resolveTransferExchangeRate({
      fromCurrency: 'USD',
      toCurrency: 'USD',
      requestedRate: 40,
    });

    expect(resolution).toEqual({ ok: true, rate: 1 });
  });

  it('keeps the requested rate for a cross-currency transfer', () => {
    const resolution = resolveTransferExchangeRate({
      fromCurrency: 'USD',
      toCurrency: 'VES',
      requestedRate: 36.5,
    });

    expect(resolution).toEqual({ ok: true, rate: 36.5 });
  });

  it('refuses a cross-currency transfer with no rate instead of converting 1:1', () => {
    const resolution = resolveTransferExchangeRate({
      fromCurrency: 'USD',
      toCurrency: 'VES',
    });

    expect(resolution).toEqual({
      ok: false,
      message: 'An exchange rate is required between USD and VES',
    });
  });

  it('refuses a specific non-positive rate with the existing message', () => {
    expect(
      resolveTransferExchangeRate({
        fromCurrency: 'USD',
        toCurrency: 'VES',
        requestedRate: 0,
      })
    ).toEqual({
      ok: false,
      message: 'exchangeRate must be a positive finite number',
    });

    expect(
      resolveTransferExchangeRate({
        fromCurrency: 'USD',
        toCurrency: 'VES',
        requestedRate: Number.NaN,
      })
    ).toEqual({
      ok: false,
      message: 'exchangeRate must be a positive finite number',
    });
  });

  it('refuses to assume 1:1 when the account currencies are unknown', () => {
    const resolution = resolveTransferExchangeRate({});

    expect(resolution).toEqual({
      ok: false,
      message:
        'An exchange rate is required when the source and destination currencies are unknown',
    });
  });
});
