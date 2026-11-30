import type { CreateTransferResult } from '@/repositories/contracts';
import { ValidationError } from '@/lib/errors/validation-error';
import { resolveTransferExchangeRate as resolvePolicyExchangeRate } from '@/lib/transfers/transfer-policy';
import { fromMinorUnits, toMinorUnits } from '@/lib/money';
import { getTargetMinorForTransfer } from '@/lib/transfers/transfer-policy';

/**
 * `POST /api/v1/transfers` contract (spec T3, S1b/S4/S5).
 *
 * Two rules are enforced here, before the repository is touched:
 *
 *  1. A cross-currency transfer needs an explicit positive rate. The
 *     repository's own resolution falls back to 1, which between USD and VES
 *     would move the wrong amount of money, so this surface resolves the rate
 *     itself and refuses instead of falling back.
 *  2. Amounts travel as major units and are converted with the SOURCE
 *     account's currency decimals, so the caller never has to know whether a
 *     currency has 0 or 2 decimals.
 */

const DESCRIPTION_MAX_LENGTH = 500;

export interface TransferInput {
  fromAccountId: string;
  toAccountId: string;
  amountMajor: number;
  exchangeRate?: number;
  description?: string;
  date?: string;
}

export interface ResolvedTransferRate {
  rate: number;
  sameCurrency: boolean;
  /** Where the rate came from; null when the currencies matched. */
  rateSource: 'client' | null;
}

function requireString(
  value: unknown,
  field: string,
  maxLength?: number
): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ValidationError(`${field} is required`, { field });
  }

  const trimmed = value.trim();
  if (maxLength !== undefined && trimmed.length > maxLength) {
    throw new ValidationError(
      `${field} must be at most ${maxLength} characters`,
      { field, maxLength }
    );
  }

  return trimmed;
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Validates the write body before any account or rate resolution. */
export function parseTransferInput(
  body: Record<string, unknown>
): TransferInput {
  const fromAccountId = requireString(body.fromAccountId, 'fromAccountId');
  const toAccountId = requireString(body.toAccountId, 'toAccountId');

  if (fromAccountId === toAccountId) {
    throw new ValidationError(
      'fromAccountId and toAccountId must be different accounts',
      { field: 'toAccountId', fromAccountId }
    );
  }

  const amountMajor = body.amountMajor;
  if (typeof amountMajor !== 'number' || !Number.isFinite(amountMajor)) {
    throw new ValidationError('amountMajor must be a number', {
      field: 'amountMajor',
    });
  }
  if (amountMajor <= 0) {
    throw new ValidationError('amountMajor must be greater than 0', {
      field: 'amountMajor',
    });
  }

  let exchangeRate: number | undefined;
  if (body.exchangeRate !== undefined && body.exchangeRate !== null) {
    if (!isPositiveFiniteNumber(body.exchangeRate)) {
      throw new ValidationError(
        'exchangeRate must be a positive finite number',
        { field: 'exchangeRate' }
      );
    }
    exchangeRate = body.exchangeRate;
  }

  const description =
    body.description === undefined || body.description === null
      ? undefined
      : requireString(body.description, 'description', DESCRIPTION_MAX_LENGTH);

  let date: string | undefined;
  if (body.date !== undefined && body.date !== null) {
    const raw = requireString(body.date, 'date');
    if (Number.isNaN(Date.parse(raw))) {
      throw new ValidationError('date must be a valid ISO date', {
        field: 'date',
      });
    }
    date = raw;
  }

  return {
    fromAccountId,
    toAccountId,
    amountMajor,
    exchangeRate,
    description,
    date,
  };
}

/**
 * Resolves the rate a transfer must apply.
 *
 * Same currency ⇒ 1, without consulting the caller. Different currencies ⇒ the
 * caller's positive rate, or a typed 400. This function never returns 1 as a
 * stand-in for "unknown", which is exactly the bug it exists to prevent.
 */
export function resolveTransferExchangeRate(input: {
  fromCurrency: string;
  toCurrency: string;
  exchangeRate?: number;
}): ResolvedTransferRate {
  // One rule lives in lib/transfers/transfer-policy.ts and both the app tab and
  // this surface consult it, so the two can never disagree about a 1:1 fallback.
  const resolution = resolvePolicyExchangeRate({
    fromCurrency: input.fromCurrency,
    toCurrency: input.toCurrency,
    requestedRate: input.exchangeRate,
  });

  if (!resolution.ok) {
    throw new ValidationError(resolution.message, {
      field: 'exchangeRate',
      fromCurrency: input.fromCurrency,
      toCurrency: input.toCurrency,
      reason: 'exchange_rate_required',
    });
  }

  const sameCurrency = input.fromCurrency === input.toCurrency;

  return {
    rate: resolution.rate,
    sameCurrency,
    rateSource: sameCurrency ? null : 'client',
  };
}

/** Source-currency minor units; rejects a sub-unit or overflowing amount. */
export function toSourceMinorUnits(
  amountMajor: number,
  currencyCode: string
): number {
  const amountMinor = toMinorUnits(amountMajor, currencyCode);

  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new ValidationError(
      `amountMajor is below the smallest unit of ${currencyCode}`,
      { field: 'amountMajor', currencyCode, amountMajor }
    );
  }

  return amountMinor;
}

export interface TransferContract {
  id: string;
  fromAccountId: string;
  toAccountId: string;
  fromTransactionId: string | null;
  toTransactionId: string | null;
  amountMinor: number;
  amount: number;
  currencyCode: string;
  targetAmountMinor: number;
  targetAmount: number;
  targetCurrencyCode: string;
  exchangeRate: number;
  sameCurrency: boolean;
  description: string | null;
  date: string;
}

export interface ToTransferContractInput {
  result: CreateTransferResult;
  input: {
    fromAccountId: string;
    toAccountId: string;
    amountMinor: number;
    description?: string;
    date?: string;
  };
  fromCurrency: string;
  toCurrency: string;
  exchangeRate: ResolvedTransferRate;
}

/** The transfer shape the external surface promises: JSON, minor units. */
export function toTransferContract({
  result,
  input,
  fromCurrency,
  toCurrency,
  exchangeRate,
}: ToTransferContractInput): TransferContract {
  const targetAmountMinor = getTargetMinorForTransfer(
    input.amountMinor,
    fromCurrency,
    toCurrency,
    exchangeRate.rate
  );

  return {
    id: result.transferId,
    fromAccountId: input.fromAccountId,
    toAccountId: input.toAccountId,
    fromTransactionId: result.fromTransactionId ?? null,
    toTransactionId: result.toTransactionId ?? null,
    amountMinor: input.amountMinor,
    amount: fromMinorUnits(input.amountMinor, fromCurrency),
    currencyCode: fromCurrency,
    targetAmountMinor,
    targetAmount: fromMinorUnits(targetAmountMinor, toCurrency),
    targetCurrencyCode: toCurrency,
    exchangeRate: exchangeRate.rate,
    sameCurrency: exchangeRate.sameCurrency,
    description: input.description ?? null,
    date: input.date ?? new Date().toISOString().slice(0, 10),
  };
}
