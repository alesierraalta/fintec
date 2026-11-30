import { calculateReceivedTargetAmount } from '@/lib/transfers/exchange-calculations';
import { toMinorUnits } from '@/lib/money';

// create_transfer persists:
//   v_to_amount_minor := (p_amount_major * p_exchange_rate * POWER(10, v_to_decimals))::BIGINT
// so the received amount must be derived in major units, not by scaling the
// source minor units with a destination-major rate.
describe('calculateReceivedTargetAmount', () => {
  it('converts in major units for a zero-decimal destination', () => {
    const received = calculateReceivedTargetAmount({
      amountMajor: 9.99,
      fromCurrency: 'USD',
      toCurrency: 'JPY',
      exchangeRate: 150,
    });

    expect(received).toBe(1499);
    expect(toMinorUnits(received as number, 'JPY')).toBe(
      Math.round(9.99 * 150 * Math.pow(10, 0))
    );
  });

  it('does not under-report when the source has zero decimals', () => {
    const received = calculateReceivedTargetAmount({
      amountMajor: 1500,
      fromCurrency: 'JPY',
      toCurrency: 'USD',
      exchangeRate: 0.006667,
    });

    expect(received).toBe(10);
    expect(toMinorUnits(received as number, 'USD')).toBe(
      Math.round(1500 * 0.006667 * Math.pow(10, 2))
    );
  });

  it('keeps USD to VES byte-identical for equal scales', () => {
    const received = calculateReceivedTargetAmount({
      amountMajor: 9.99,
      fromCurrency: 'USD',
      toCurrency: 'VES',
      exchangeRate: 36.5,
    });

    expect(received).toBe(364.64);
    expect(toMinorUnits(received as number, 'VES')).toBe(
      Math.round(9.99 * 36.5 * Math.pow(10, 2))
    );
  });
});
