import type { PendingItem, PendingItemKind } from '@/types/pending-item';
import { ValidationError } from '@/lib/errors/validation-error';
import { fromMinorUnits, getSupportedCurrencies } from '@/lib/money';
import { parsePageRequest, type PageRequest } from './pagination';

/**
 * `GET /api/v1/pending` contract (spec T3, S1b/S4/S5).
 *
 * An external client asks "what is still waiting for confirmation?" and gets
 * the proposed value of each item as JSON. The pending table stores amounts in
 * the user's BASE currency, and this surface has no profile read, so the major
 * amount is only computed when the caller names the currency it holds
 * (`?currency=USD`); otherwise both stay explicitly unset instead of being
 * guessed.
 */

export const PENDING_KINDS: readonly PendingItemKind[] = [
  'purchase',
  'payment',
  'receipt',
];

const SUPPORTED_PARAMS = new Set(['kind', 'currency', 'page', 'limit']);

export interface PendingQuery {
  kind: PendingItemKind | null;
  currencyCode: string | null;
  page: PageRequest;
}

export interface PendingProposedValue {
  currencyCode: string | null;
  amountMinor: number | null;
  amount: number | null;
}

export interface PendingContract {
  id: string;
  kind: PendingItemKind;
  name: string;
  proposed: PendingProposedValue;
  done: boolean;
  doneAt: string | null;
  convertedTransactionId: string | null;
  createdAt: string;
}

const SUPPORTED_CURRENCIES = new Set(
  getSupportedCurrencies().map((currency) => currency.code)
);

/** Validates the query string of the pending read. */
export function parsePendingQuery(searchParams: URLSearchParams): PendingQuery {
  for (const name of searchParams.keys()) {
    if (!SUPPORTED_PARAMS.has(name)) {
      throw new ValidationError(`Unsupported query parameter: ${name}`, {
        field: name,
        supported: [...SUPPORTED_PARAMS],
      });
    }
  }

  const rawKind = searchParams.get('kind');
  let kind: PendingItemKind | null = null;
  if (rawKind !== null) {
    const trimmed = rawKind.trim();
    if (!PENDING_KINDS.includes(trimmed as PendingItemKind)) {
      throw new ValidationError(
        `kind must be one of: ${PENDING_KINDS.join(', ')}`,
        { field: 'kind', allowed: [...PENDING_KINDS] }
      );
    }
    kind = trimmed as PendingItemKind;
  }

  const rawCurrency = searchParams.get('currency');
  let currencyCode: string | null = null;
  if (rawCurrency !== null) {
    const upper = rawCurrency.trim().toUpperCase();
    if (!SUPPORTED_CURRENCIES.has(upper)) {
      throw new ValidationError(`currency is not supported: ${rawCurrency}`, {
        field: 'currency',
        supported: [...SUPPORTED_CURRENCIES],
      });
    }
    currencyCode = upper;
  }

  return {
    kind,
    currencyCode,
    page: parsePageRequest(searchParams),
  };
}

/** Projects one pending item into the external contract. */
export function toPendingContract(
  item: PendingItem,
  options: { currencyCode: string | null }
): PendingContract {
  const amountMinor = item.amountBaseMinor ?? null;
  const currencyCode = options.currencyCode;

  return {
    id: item.id,
    kind: item.kind,
    name: item.name,
    proposed: {
      currencyCode,
      amountMinor,
      amount:
        amountMinor === null || currencyCode === null
          ? null
          : fromMinorUnits(amountMinor, currencyCode),
    },
    done: item.done,
    doneAt: item.doneAt,
    convertedTransactionId: item.convertedTransactionId,
    createdAt: item.createdAt,
  };
}

/** The default read only answers what is still pending. */
export function isPending(item: PendingItem): boolean {
  return item.done === false;
}

/** Applies the `kind` filter before pagination. */
export function filterPendingItems(
  items: readonly PendingItem[],
  kind: PendingItemKind | null
): PendingItem[] {
  return items.filter(
    (item) => isPending(item) && (kind === null || item.kind === kind)
  );
}

/** Slices the page window out of the filtered list. */
export function pageOf<T>(items: readonly T[], page: PageRequest): T[] {
  const offset = (page.page - 1) * page.limit;
  return items.slice(offset, offset + page.limit);
}
