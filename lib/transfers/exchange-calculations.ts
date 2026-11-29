import { fromMinorUnits, toMinorUnits } from '@/lib/money';
import { isSameCurrencyTransfer } from './transfer-policy';

const RATE_SCALE = 1_000_000;

export type LastEditedTransferField = 'source' | 'target' | 'rate';

interface RecalculateTransferAmountsInput {
  fromCurrency?: string;
  toCurrency?: string;
  exchangeRate?: number;
  sourceAmountMajor: number;
  targetAmountMajor: number;
  lastEdited: LastEditedTransferField;
}

interface RecalculateTransferAmountsResult {
  sourceAmountMajor: number;
  targetAmountMajor: number;
}

function isPositiveFinite(value?: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function getScaledRate(exchangeRate: number): number {
  return Math.max(1, Math.round(exchangeRate * RATE_SCALE));
}

function multiplyByRate(minorAmount: number, exchangeRate: number): number {
  const scaledRate = getScaledRate(exchangeRate);
  return Math.round((minorAmount * scaledRate) / RATE_SCALE);
}

function divideByRate(minorAmount: number, exchangeRate: number): number {
  const scaledRate = getScaledRate(exchangeRate);
  return Math.round((minorAmount * RATE_SCALE) / scaledRate);
}

export function isExchangeableTransferPair(
  fromCurrency?: string,
  toCurrency?: string
): boolean {
  if (!fromCurrency || !toCurrency) return false;
  if (isSameCurrencyTransfer(fromCurrency, toCurrency)) return false;
  return (
    (fromCurrency === 'USD' && toCurrency === 'VES') ||
    (fromCurrency === 'VES' && toCurrency === 'USD')
  );
}

export function calculateExchangeRateFromAmounts(
  sourceAmountMajor: number,
  targetAmountMajor: number,
  fromCurrency: string,
  toCurrency: string
): number | undefined {
  if (
    !isPositiveFinite(sourceAmountMajor) ||
    !isPositiveFinite(targetAmountMajor)
  ) {
    return undefined;
  }

  const sourceMinor = toMinorUnits(sourceAmountMajor, fromCurrency);
  const targetMinor = toMinorUnits(targetAmountMajor, toCurrency);

  if (sourceMinor <= 0 || targetMinor <= 0) {
    return undefined;
  }

  const rawRate = targetMinor / sourceMinor;
  return getScaledRate(rawRate) / RATE_SCALE;
}

export function calculateTargetAmountFromSource(
  sourceAmountMajor: number,
  fromCurrency: string,
  toCurrency: string,
  exchangeRate?: number
): number {
  if (!isPositiveFinite(exchangeRate)) {
    return 0;
  }

  const sourceMinor = toMinorUnits(sourceAmountMajor, fromCurrency);
  const targetMinor = multiplyByRate(sourceMinor, exchangeRate);
  return fromMinorUnits(targetMinor, toCurrency);
}

/**
 * Amount the destination account receives. Returns undefined when it cannot be
 * known from a real rate, so a cross-currency transfer is never shown or saved
 * as if one unit of the source equaled one unit of the destination.
 */
export function calculateReceivedTargetAmount(input: {
  amountMajor: number;
  fromCurrency?: string;
  toCurrency?: string;
  exchangeRate?: number;
}): number | undefined {
  const { amountMajor, fromCurrency, toCurrency, exchangeRate } = input;

  if (!fromCurrency || !toCurrency) return undefined;
  if (isSameCurrencyTransfer(fromCurrency, toCurrency)) return amountMajor;
  if (!isPositiveFinite(exchangeRate)) return undefined;

  // The rate is destination-major per source-major, so the conversion must
  // happen in major units before rounding to the destination minor units.
  // Multiplying the SOURCE minor units by that rate would be off by
  // 10^(sourceDecimals - destinationDecimals). This mirrors what
  // create_transfer persists: (amount_major * rate * 10^dest_decimals)::BIGINT.
  const convertedMajor = amountMajor * exchangeRate;
  return fromMinorUnits(toMinorUnits(convertedMajor, toCurrency), toCurrency);
}

export function calculateSourceAmountFromTarget(
  targetAmountMajor: number,
  fromCurrency: string,
  toCurrency: string,
  exchangeRate?: number
): number {
  if (!isPositiveFinite(exchangeRate)) {
    return 0;
  }

  const targetMinor = toMinorUnits(targetAmountMajor, toCurrency);
  const sourceMinor = divideByRate(targetMinor, exchangeRate);
  return fromMinorUnits(sourceMinor, fromCurrency);
}

export function recalculateTransferAmounts(
  input: RecalculateTransferAmountsInput
): RecalculateTransferAmountsResult {
  const {
    fromCurrency,
    toCurrency,
    exchangeRate,
    sourceAmountMajor,
    targetAmountMajor,
    lastEdited,
  } = input;

  if (isSameCurrencyTransfer(fromCurrency, toCurrency)) {
    if (lastEdited === 'target') {
      return {
        sourceAmountMajor: targetAmountMajor,
        targetAmountMajor,
      };
    }
    return {
      sourceAmountMajor,
      targetAmountMajor: sourceAmountMajor,
    };
  }

  if (!isExchangeableTransferPair(fromCurrency, toCurrency)) {
    return {
      sourceAmountMajor,
      targetAmountMajor,
    };
  }

  if (!fromCurrency || !toCurrency || !isPositiveFinite(exchangeRate)) {
    return {
      sourceAmountMajor,
      targetAmountMajor: 0,
    };
  }

  if (lastEdited === 'target') {
    return {
      sourceAmountMajor: calculateSourceAmountFromTarget(
        targetAmountMajor,
        fromCurrency,
        toCurrency,
        exchangeRate
      ),
      targetAmountMajor,
    };
  }

  return {
    sourceAmountMajor,
    targetAmountMajor: calculateTargetAmountFromSource(
      sourceAmountMajor,
      fromCurrency,
      toCurrency,
      exchangeRate
    ),
  };
}
