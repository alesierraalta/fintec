import { ValidationError } from '@/lib/errors/validation-error';
import { toMinorUnits } from '@/lib/money';
import { formatCaracasDayKey } from '@/lib/utils/date-key';
import {
  FIXED_EXPENSE_CADENCES,
  type FixedExpense,
  type FixedExpenseCadence,
  type FixedExpenseInput,
} from '@/repositories/supabase/fixed-expenses';
import type { Category, Transaction } from '@/types';

/** Movements that move or correct money without spending it. */
export const NOT_SPENDING_TAGS = [
  'debt-payment',
  'cambio-propio',
  'conciliacion',
];
export const REFUND_TAG = 'reembolso';
const NOT_SPENDING_CATEGORIES = ['deudas', 'ajustes y cambio de divisas'];
const NOT_INCOME_CATEGORIES = [...NOT_SPENDING_CATEGORIES, 'cobros de deudas'];

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Case- and accent-insensitive, the way people type descriptions. */
function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase();
}

/** `?month=YYYY-MM`; omitted, the current month in Caracas. */
export function parseMonthQuery(params: URLSearchParams): string {
  const month =
    params.get('month') ?? formatCaracasDayKey(new Date()).slice(0, 7);
  if (!MONTH_PATTERN.test(month)) {
    throw new ValidationError('month must be YYYY-MM', { field: 'month' });
  }
  return month;
}

/** The 12 months ending in `month`: enough to see the last yearly payment. */
export function trailingYearRange(month: string): {
  dateFrom: string;
  dateTo: string;
} {
  const [year, monthNumber] = month.split('-').map(Number);
  const day = (date: Date) => date.toISOString().slice(0, 10);
  return {
    dateFrom: day(new Date(Date.UTC(year, monthNumber - 12, 1))),
    dateTo: day(new Date(Date.UTC(year, monthNumber, 0))),
  };
}

function shiftMonth(month: string, months: number): string {
  const [year, monthNumber] = month.split('-').map(Number);
  return new Date(Date.UTC(year, monthNumber - 1 + months, 1))
    .toISOString()
    .slice(0, 7);
}

/** Also covers the next month: a late payment of `month` lands there. */
export function incomeRange(month: string): {
  dateFrom: string;
  dateTo: string;
} {
  return {
    dateFrom: trailingYearRange(month).dateFrom,
    dateTo: trailingYearRange(shiftMonth(month, 1)).dateTo,
  };
}

/**
 * The month a payment closes. With a window that crosses the end of the month
 * (30 -> 5), a payment nearer its end than the next start is a late one of the
 * month before, so being a day or two off the window does not move it.
 */
function monthClosedBy(entry: FixedExpense, date: string): string {
  const { payFromDay, payToDay } = entry;
  const month = date.slice(0, 7);
  if (payFromDay === null || payToDay === null || payFromDay <= payToDay) {
    return month;
  }
  const day = Number(date.slice(8, 10));
  return day <= (payFromDay + payToDay) / 2 ? shiftMonth(month, -1) : month;
}

function latestOf(transactions: Transaction[]) {
  const last = transactions.reduce<Transaction | null>(
    (latest, item) => (!latest || item.date > latest.date ? item : latest),
    null
  );
  return last
    ? { date: last.date.slice(0, 10), amountMinor: last.amountBaseMinor }
    : null;
}

function byAmount(totals: Map<string, number>) {
  return [...totals]
    .map(([category, amountMinor]) => ({ category, amountMinor }))
    .sort((a, b) => b.amountMinor - a.amountMinor);
}

const sumOf = (transactions: Transaction[]) =>
  transactions.reduce((sum, item) => sum + item.amountBaseMinor, 0);

function isPaymentOf(entry: FixedExpense, transaction: Transaction): boolean {
  if (!entry.categoryId && entry.matchTexts.length === 0) return false;
  if (entry.categoryId && transaction.categoryId !== entry.categoryId) {
    return false;
  }
  if (entry.matchTexts.length === 0) return true;

  const description = normalize(transaction.description ?? '');
  return entry.matchTexts.some((text) => description.includes(normalize(text)));
}

export function summarizeFixedExpenses(input: {
  entries: FixedExpense[];
  transactions: Transaction[];
  /** Movements tagged with `NOT_SPENDING_TAGS`: list reads carry no tags. */
  notSpendingIds: ReadonlySet<string>;
  categories: Category[];
  month: string;
  baseCurrencyCode: string;
}) {
  const { transactions, month, baseCurrencyCode } = input;
  const entries = input.entries.filter(
    (entry) => entry.active && entry.direction === 'expense'
  );
  const categoryNames = new Map(
    input.categories.map((category) => [category.id, category.name])
  );
  const nameOf = (id?: string | null) => (id && categoryNames.get(id)) || null;

  const payments = new Map<string, Transaction[]>();
  const rest = new Map<string, number>();
  let fixedMinor = 0;
  let restMinor = 0;

  for (const transaction of transactions) {
    const category = nameOf(transaction.categoryId);
    if (
      input.notSpendingIds.has(transaction.id) ||
      (category && NOT_SPENDING_CATEGORIES.includes(normalize(category)))
    ) {
      continue;
    }

    const inMonth = transaction.date.startsWith(month);
    // First match wins, so one movement never pays two entries.
    const entry = entries.find((item) => isPaymentOf(item, transaction));
    if (entry) {
      payments.set(entry.id, [...(payments.get(entry.id) ?? []), transaction]);
      if (inMonth) fixedMinor += transaction.amountBaseMinor;
    } else if (inMonth) {
      const label = category ?? 'Sin categoría';
      rest.set(label, (rest.get(label) ?? 0) + transaction.amountBaseMinor);
      restMinor += transaction.amountBaseMinor;
    }
  }

  const expectedOf = (cadence: FixedExpenseCadence) =>
    entries
      .filter((entry) => entry.cadence === cadence)
      .reduce((sum, entry) => sum + entry.amountBaseMinor, 0);
  const monthlyMinor = expectedOf('monthly');
  const yearlyMinor = expectedOf('yearly');

  return {
    month,
    baseCurrencyCode,
    expected: {
      monthlyMinor,
      yearlyMinor,
      perMonthMinor: monthlyMinor + Math.round(yearlyMinor / 12),
    },
    spent: {
      fixedMinor,
      restMinor,
      totalMinor: fixedMinor + restMinor,
      restByCategory: byAmount(rest),
    },
    items: entries.map((entry) => {
      const paid = payments.get(entry.id) ?? [];
      const thisMonth = paid.filter((item) => item.date.startsWith(month));
      return {
        id: entry.id,
        name: entry.name,
        cadence: entry.cadence,
        amountMinor: entry.amountBaseMinor,
        category: nameOf(entry.categoryId),
        matchTexts: entry.matchTexts,
        note: entry.note,
        paymentsThisMonth: thisMonth.length,
        paidThisMonthMinor: sumOf(thisMonth),
        lastPayment: latestOf(paid),
      };
    }),
  };
}

/** What came in for the month, and what is left after `spentMinor`. */
export function summarizeIncome(input: {
  entries: FixedExpense[];
  transactions: Transaction[];
  /** Movements tagged with `NOT_SPENDING_TAGS`. */
  notIncomeIds: ReadonlySet<string>;
  /** Movements tagged with `REFUND_TAG`: they lower the spending. */
  refundIds: ReadonlySet<string>;
  categories: Category[];
  month: string;
  spentMinor: number;
}) {
  const { month, spentMinor } = input;
  const entries = input.entries.filter(
    (entry) => entry.active && entry.direction === 'income'
  );
  const names = new Map(input.categories.map((item) => [item.id, item.name]));

  const payments = new Map<string, Transaction[]>();
  const other = new Map<string, number>();
  let otherMinor = 0;
  let refundsMinor = 0;

  for (const transaction of input.transactions) {
    const category = names.get(transaction.categoryId ?? '');
    if (
      input.notIncomeIds.has(transaction.id) ||
      (category && NOT_INCOME_CATEGORIES.includes(normalize(category)))
    ) {
      continue;
    }

    const entry = entries.find((item) => isPaymentOf(item, transaction));
    if (entry) {
      payments.set(entry.id, [...(payments.get(entry.id) ?? []), transaction]);
    } else if (transaction.date.startsWith(month)) {
      if (input.refundIds.has(transaction.id)) {
        refundsMinor += transaction.amountBaseMinor;
      } else {
        const label = category ?? 'Sin categoría';
        other.set(label, (other.get(label) ?? 0) + transaction.amountBaseMinor);
        otherMinor += transaction.amountBaseMinor;
      }
    }
  }

  const items = entries.map((entry) => {
    const paid = payments.get(entry.id) ?? [];
    const ofMonth = paid.filter(
      (item) => monthClosedBy(entry, item.date) === month
    );
    return {
      id: entry.id,
      name: entry.name,
      cadence: entry.cadence,
      amountMinor: entry.amountBaseMinor,
      payFromDay: entry.payFromDay,
      payToDay: entry.payToDay,
      note: entry.note,
      receivedMinor: sumOf(ofMonth),
      payments: ofMonth.map((item) => ({
        date: item.date.slice(0, 10),
        amountMinor: item.amountBaseMinor,
      })),
      lastPayment: latestOf(paid),
    };
  });

  const recurringMinor = items.reduce((sum, i) => sum + i.receivedMinor, 0);
  const totalMinor = recurringMinor + otherMinor;
  const savedMinor = totalMinor + refundsMinor - spentMinor;

  return {
    income: {
      expectedMonthlyMinor: entries
        .filter((entry) => entry.cadence === 'monthly')
        .reduce((sum, entry) => sum + entry.amountBaseMinor, 0),
      recurringMinor,
      otherMinor,
      otherByCategory: byAmount(other),
      refundsMinor,
      totalMinor,
      items,
    },
    saved: {
      amountMinor: savedMinor,
      /** Share of the income that was not spent; null without income. */
      rate:
        totalMinor > 0
          ? Math.round((savedMinor / totalMinor) * 10_000) / 10_000
          : null,
    },
  };
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ValidationError(`${field} must be a non-empty string`, { field });
  }
  return value.trim();
}

export function parseFixedExpenseName(body: Record<string, unknown>): string {
  return text(body.name, 'name');
}

export function findByName<T extends { name: string }>(
  items: T[],
  name: string
): T | undefined {
  return items.find((item) => normalize(item.name) === normalize(name));
}

const isMonthDay = (day: number) => day >= 1 && day <= 31;

/** The fields the request sent, validated; `name` identifies the entry. */
export function parseFixedExpenseChanges(
  body: Record<string, unknown>,
  categories: Category[],
  baseCurrencyCode: string
): Partial<FixedExpenseInput> {
  const changes: Partial<FixedExpenseInput> = {};

  if (body.direction !== undefined) {
    if (body.direction !== 'expense' && body.direction !== 'income') {
      throw new ValidationError('direction must be expense or income', {
        field: 'direction',
      });
    }
    changes.direction = body.direction;
  }
  for (const field of ['payFromDay', 'payToDay'] as const) {
    const day = body[field];
    if (day === undefined) continue;
    if (day !== null && !(Number.isInteger(day) && isMonthDay(Number(day)))) {
      throw new ValidationError(`${field} must be a day from 1 to 31`, {
        field,
      });
    }
    changes[field] = day as number | null;
  }
  if (body.cadence !== undefined) {
    const cadence = FIXED_EXPENSE_CADENCES.find(
      (item) => item === body.cadence
    );
    if (!cadence) {
      throw new ValidationError(
        `cadence must be one of: ${FIXED_EXPENSE_CADENCES.join(', ')}`,
        { field: 'cadence' }
      );
    }
    changes.cadence = cadence;
  }
  if (body.amount !== undefined) {
    const minor =
      typeof body.amount === 'number' && Number.isFinite(body.amount)
        ? toMinorUnits(body.amount, baseCurrencyCode)
        : NaN;
    if (!Number.isSafeInteger(minor) || minor <= 0) {
      throw new ValidationError('amount must be a number greater than 0', {
        field: 'amount',
      });
    }
    changes.amountBaseMinor = minor;
  }
  if (body.category !== undefined) {
    const name =
      body.category === null ? null : text(body.category, 'category');
    const category = name === null ? null : findByName(categories, name);
    if (category === undefined) {
      throw new ValidationError(`Unknown category: ${name}`, {
        field: 'category',
      });
    }
    changes.categoryId = category?.id ?? null;
  }
  if (body.matchTexts !== undefined) {
    if (!Array.isArray(body.matchTexts)) {
      throw new ValidationError('matchTexts must be a list of texts', {
        field: 'matchTexts',
      });
    }
    changes.matchTexts = body.matchTexts.map((item) =>
      text(item, 'matchTexts')
    );
    // An accent alone normalizes to '', which every description contains.
    if (changes.matchTexts.some((item) => normalize(item) === '')) {
      throw new ValidationError('matchTexts needs letters or numbers', {
        field: 'matchTexts',
      });
    }
  }
  if (body.note !== undefined) {
    changes.note = body.note === null ? null : text(body.note, 'note');
  }
  if (body.active !== undefined) {
    if (typeof body.active !== 'boolean') {
      throw new ValidationError('active must be a boolean', {
        field: 'active',
      });
    }
    changes.active = body.active;
  }
  return changes;
}

/** A complete entry, or the reason it cannot be one. */
export function completeFixedExpense(
  name: string,
  changes: Partial<FixedExpenseInput>
): FixedExpenseInput {
  const { cadence, amountBaseMinor } = changes;
  if (!cadence || !amountBaseMinor) {
    throw new ValidationError('A new fixed expense needs cadence and amount');
  }
  const entry: FixedExpenseInput = {
    name,
    direction: changes.direction ?? 'expense',
    cadence,
    amountBaseMinor,
    categoryId: changes.categoryId ?? null,
    matchTexts: changes.matchTexts ?? [],
    payFromDay: changes.payFromDay ?? null,
    payToDay: changes.payToDay ?? null,
    note: changes.note ?? null,
    active: changes.active ?? true,
  };
  assertConsistent(entry);
  return entry;
}

/** Rules over the whole entry, for a new one or an edited one. */
export function assertConsistent(entry: FixedExpenseInput): void {
  if ((entry.payFromDay === null) !== (entry.payToDay === null)) {
    throw new ValidationError('Set payFromDay and payToDay together');
  }
  if (!entry.categoryId && entry.matchTexts.length === 0) {
    throw new ValidationError(
      'Set category or matchTexts, so its payments can be recognized'
    );
  }
}
