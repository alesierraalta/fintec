// Fiscal-year tax charges: the «Impuestos» page lists what the bank and the
// state already charged the user in the expense categories «Impuestos» and
// «Comisiones bancarias», broken down by charge type.
//
// This module is pure: it only classifies and sums stored amounts. Amounts are
// integer minor units taken from the transaction as persisted, so a total is
// exactly the sum of its transactions and never a re-conversion.

/**
 * The two user categories the section reports on. They are matched by name
 * per user: not every account has them and their ids are not stable, so ids
 * must never be hardcoded here.
 */
export const TAX_CATEGORY_NAMES = [
  'Impuestos',
  'Comisiones bancarias',
] as const;

export type TaxCategoryName = (typeof TAX_CATEGORY_NAMES)[number];

const UNCATEGORIZED_CHARGE_LABEL = 'Sin descripción';

/** Structural subset of a transaction needed to total tax charges. */
export interface TaxChargeTransactionLike {
  type: string;
  date: string;
  description?: string;
  categoryId?: string;
  currencyCode: string;
  amountMinor: number;
  amountBaseMinor: number;
}

export interface TaxCategoryLike {
  id: string;
  name: string;
}

export interface TaxCategoryMatch {
  name: TaxCategoryName;
  categoryId: string;
}

export interface TaxChargeTotals {
  /** Sum of `amountMinor` of VES-denominated charges (stored VES amounts). */
  vesMinor: number;
  /** Sum of `amountBaseMinor` of every counted charge, in the base currency. */
  baseMinor: number;
  transactionCount: number;
  /** How many of the counted charges carry a stored VES amount. */
  vesTransactionCount: number;
}

export interface TaxChargeRow extends TaxChargeTotals {
  category: TaxCategoryName;
  categoryId: string;
  chargeType: string;
}

export interface TaxChargeCategoryGroup {
  category: TaxCategoryName;
  categoryId: string;
  rows: TaxChargeRow[];
  totals: TaxChargeTotals;
}

export interface TaxChargeSummary {
  year: number;
  /** Only the categories that actually have charges this year, in spec order. */
  categories: TaxChargeCategoryGroup[];
  totals: TaxChargeTotals;
  hasData: boolean;
}

function normalizeTaxCategoryName(name: string): string {
  return name
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase('es');
}

/** Resolve the user's tax categories by name; missing ones are simply absent. */
export function findTaxCategories(
  categories: readonly TaxCategoryLike[]
): TaxCategoryMatch[] {
  const byNormalizedName = new Map<string, TaxCategoryLike>();
  for (const category of categories) {
    const key = normalizeTaxCategoryName(category.name);
    if (!byNormalizedName.has(key)) {
      byNormalizedName.set(key, category);
    }
  }

  return TAX_CATEGORY_NAMES.flatMap((name) => {
    const match = byNormalizedName.get(normalizeTaxCategoryName(name));
    return match ? [{ name, categoryId: match.id }] : [];
  });
}

/**
 * Fiscal year of a stored date key. Returns null for anything that is not an
 * ISO `YYYY-MM-DD`-prefixed value instead of guessing a year.
 */
export function fiscalYearOfDate(
  dateKey: string | null | undefined
): number | null {
  if (!dateKey) return null;
  const match = /^(\d{4})-\d{2}-\d{2}/.exec(dateKey.trim());
  return match ? Number(match[1]) : null;
}

/** Store-level date range of a fiscal year: January 1 to December 31. */
export function fiscalYearRange(year: number): {
  dateFrom: string;
  dateTo: string;
} {
  return { dateFrom: `${year}-01-01`, dateTo: `${year}-12-31` };
}

/**
 * Charge type = the transaction description without its trailing parenthesised
 * detail, so "IGTF (3% pago en divisas)" and "IGTF (cuota mensual)" are the same
 * charge. A description that is nothing but a parenthesised detail keeps its
 * raw text rather than becoming an empty label.
 */
export function chargeTypeOf(description: string | null | undefined): string {
  const raw = (description ?? '').trim();
  if (!raw) return UNCATEGORIZED_CHARGE_LABEL;

  let label = raw;
  let previous = '';
  while (label !== previous && label.length > 0) {
    previous = label;
    label = label.replace(/\s*\([^()]*\)\s*$/, '').trim();
  }

  return label.length > 0 ? label : raw;
}

const EMPTY_TOTALS: TaxChargeTotals = {
  vesMinor: 0,
  baseMinor: 0,
  transactionCount: 0,
  vesTransactionCount: 0,
};

function addCharge(totals: TaxChargeTotals, tx: TaxChargeTransactionLike) {
  totals.baseMinor += tx.amountBaseMinor;
  totals.transactionCount += 1;
  if (tx.currencyCode === 'VES') {
    totals.vesMinor += tx.amountMinor;
    totals.vesTransactionCount += 1;
  }
}

function emptyTotals(): TaxChargeTotals {
  return { ...EMPTY_TOTALS };
}

/**
 * Total the tax charges of one fiscal year (January–December) grouped by
 * category and charge type. Each row exposes the VES total of VES-denominated
 * charges and the base-currency total of every charge, so nothing is converted
 * or invented at display time.
 */
export function summarizeTaxCharges(input: {
  transactions: readonly TaxChargeTransactionLike[];
  matches: readonly TaxCategoryMatch[];
  year: number;
}): TaxChargeSummary {
  const { transactions, matches, year } = input;
  const categoryById = new Map(
    matches.map((match) => [match.categoryId, match])
  );

  const rowsByCategory = new Map<string, Map<string, TaxChargeRow>>();
  const totals = emptyTotals();

  for (const tx of transactions) {
    if (tx.type !== 'EXPENSE') continue;
    if (!tx.categoryId) continue;
    if (fiscalYearOfDate(tx.date) !== year) continue;

    const match = categoryById.get(tx.categoryId);
    if (!match) continue;

    const chargeType = chargeTypeOf(tx.description);
    let rowsByChargeType = rowsByCategory.get(match.categoryId);
    if (!rowsByChargeType) {
      rowsByChargeType = new Map<string, TaxChargeRow>();
      rowsByCategory.set(match.categoryId, rowsByChargeType);
    }

    let row = rowsByChargeType.get(chargeType);
    if (!row) {
      row = {
        category: match.name,
        categoryId: match.categoryId,
        chargeType,
        ...emptyTotals(),
      };
      rowsByChargeType.set(chargeType, row);
    }

    addCharge(row, tx);
    addCharge(totals, tx);
  }

  const categories: TaxChargeCategoryGroup[] = [];
  for (const match of matches) {
    const rowsByChargeType = rowsByCategory.get(match.categoryId);
    if (!rowsByChargeType) continue;

    const rows = Array.from(rowsByChargeType.values()).sort(
      (a, b) =>
        b.baseMinor - a.baseMinor ||
        a.chargeType.localeCompare(b.chargeType, 'es')
    );
    const groupTotals = emptyTotals();
    for (const row of rows) {
      groupTotals.vesMinor += row.vesMinor;
      groupTotals.baseMinor += row.baseMinor;
      groupTotals.transactionCount += row.transactionCount;
      groupTotals.vesTransactionCount += row.vesTransactionCount;
    }

    categories.push({
      category: match.name,
      categoryId: match.categoryId,
      rows,
      totals: groupTotals,
    });
  }

  return {
    year,
    categories,
    totals,
    hasData: totals.transactionCount > 0,
  };
}

/** Fiscal years that actually have tax charges, newest first. */
export function listFiscalYearsWithCharges(input: {
  transactions: readonly TaxChargeTransactionLike[];
  matches: readonly TaxCategoryMatch[];
}): number[] {
  const categoryIds = new Set(input.matches.map((match) => match.categoryId));
  const years = new Set<number>();

  for (const tx of input.transactions) {
    if (tx.type !== 'EXPENSE') continue;
    if (!tx.categoryId || !categoryIds.has(tx.categoryId)) continue;
    const year = fiscalYearOfDate(tx.date);
    if (year !== null) years.add(year);
  }

  return Array.from(years).sort((a, b) => b - a);
}
