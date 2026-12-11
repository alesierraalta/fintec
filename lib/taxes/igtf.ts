// IGTF (Impuesto a las Grandes Transacciones Financieras) estimate.
//
// The estimate answers one question: "how much IGTF did my foreign-currency
// payments cost me this fiscal year?". It is an estimate because FinTec only
// knows the payments the user recorded, not the tax withheld by every bank.
//
// Verified rate (single source of truth for the whole app):
//   Ley de Reforma Parcial del Decreto con Rango, Valor y Fuerza de Ley de
//   Impuesto a las Grandes Transacciones Financieras, Gaceta Oficial
//   Extraordinaria N° 6.687 del 25/02/2022, artículo 24: la alícuota queda en
//   3% para las transacciones de los contribuyentes de los numerales 5 y 6 del
//   artículo 4 (personas naturales y jurídicas que pagan en moneda distinta a
//   la de curso legal o en criptoactivos dentro del sistema bancario nacional).
//   El Decreto N° 4.972 (Gaceta Oficial Extraordinaria N° 6.821 del 12/07/2024,
//   vigente desde el 15/07/2024) fijó el 0% solo para los numerales 1 al 4, es
//   decir para los sujetos pasivos especiales; el 3% de los numerales 5 y 6
//   sigue vigente.

import { fiscalYearOfDate } from './charges';

/** 3% expressed in basis points (1% = 100 bp) so the arithmetic stays integer. */
export const IGTF_RATE_BASIS_POINTS = 300;

/** Human-readable rate for UI copy, derived from the single constant above. */
export const IGTF_RATE_PERCENT = IGTF_RATE_BASIS_POINTS / 100;

/** Basis-point scale used by `applyRateHalfUp`. */
const BASIS_POINT_SCALE = 10_000;

/**
 * Structural subset of a transaction needed to estimate IGTF. A persisted
 * `Transaction` satisfies it, so callers pass their rows unchanged.
 */
export interface IgtfTransactionLike {
  type: string;
  date: string;
  accountId: string;
  currencyCode: string;
  amountBaseMinor: number;
  transferId?: string;
  isDebt?: boolean;
}

export interface IgtfAccountLike {
  id: string;
  currencyCode: string;
}

export interface IgtfEstimate {
  year: number;
  rateBasisPoints: number;
  /** Sum of the qualifying payments, in the user's base currency. */
  baseMinor: number;
  /** rate × base, rounded half-up in minor units, in the base currency. */
  igtfMinor: number;
  paymentCount: number;
}

export interface IgtfAccountSelection {
  accountIds: string[];
  /** True when the user never saved a choice and every account is counted. */
  isDefault: boolean;
}

/**
 * Apply a rate in basis points to an integer minor-unit amount, rounding
 * half-up (0,5 rounds away from zero) without ever leaving integer arithmetic.
 */
export function applyRateHalfUp(
  amountMinor: number,
  rateBasisPoints: number
): number {
  assertSafeInteger(amountMinor, 'amountMinor');
  assertSafeInteger(rateBasisPoints, 'rateBasisPoints');

  const sign = amountMinor < 0 ? -1 : 1;
  const absolute = Math.abs(amountMinor);
  const scaled = absolute * rateBasisPoints + BASIS_POINT_SCALE / 2;
  const result = sign * Math.floor(scaled / BASIS_POINT_SCALE);

  if (!Number.isSafeInteger(result)) {
    throw new Error('IGTF estimate exceeds safe integer minor units');
  }

  return result;
}

function assertSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} must be an integer in minor units`);
  }
}

/** Non-VES (foreign currency or crypto) accounts are the IGTF candidates. */
export function isForeignCurrencyAccount(account: IgtfAccountLike): boolean {
  return account.currencyCode !== 'VES';
}

/**
 * Which non-VES accounts count for IGTF. Payments abroad (foreign
 * subscriptions, for example) are usually not subject, so the user's saved
 * choice wins; without a saved choice every foreign-currency account counts.
 */
export function resolveIgtfAccountSelection(input: {
  accounts: readonly IgtfAccountLike[];
  savedAccountIds: readonly string[] | null | undefined;
}): IgtfAccountSelection {
  const foreignAccountIds = input.accounts
    .filter(isForeignCurrencyAccount)
    .map((account) => account.id);

  if (input.savedAccountIds === null || input.savedAccountIds === undefined) {
    return { accountIds: foreignAccountIds, isDefault: true };
  }

  const saved = new Set(input.savedAccountIds);
  return {
    accountIds: foreignAccountIds.filter((id) => saved.has(id)),
    isDefault: false,
  };
}

/**
 * Estimate the year's IGTF: rate × the sum of the expenses paid from the
 * selected foreign-currency accounts, excluding transfers and debt records.
 */
export function estimateIgtf(input: {
  transactions: readonly IgtfTransactionLike[];
  accounts: readonly IgtfAccountLike[];
  selectedAccountIds: readonly string[];
  year: number;
  rateBasisPoints?: number;
}): IgtfEstimate {
  const rateBasisPoints = input.rateBasisPoints ?? IGTF_RATE_BASIS_POINTS;
  const foreignAccountIds = new Set(
    input.accounts.filter(isForeignCurrencyAccount).map((account) => account.id)
  );
  const selected = new Set(
    input.selectedAccountIds.filter((id) => foreignAccountIds.has(id))
  );

  let baseMinor = 0;
  let paymentCount = 0;

  for (const tx of input.transactions) {
    if (tx.type !== 'EXPENSE') continue;
    if (tx.transferId) continue;
    if (tx.isDebt) continue;
    if (!selected.has(tx.accountId)) continue;
    if (fiscalYearOfDate(tx.date) !== input.year) continue;

    baseMinor += tx.amountBaseMinor;
    paymentCount += 1;
  }

  return {
    year: input.year,
    rateBasisPoints,
    baseMinor,
    igtfMinor: applyRateHalfUp(baseMinor, rateBasisPoints),
    paymentCount,
  };
}
