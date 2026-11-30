import type {
  PaginationParams,
  Transaction,
  TransactionFilters,
  TransactionType,
} from '@/types';
import { TransactionType as TransactionTypeEnum } from '@/types';
import { ValidationError } from '@/lib/errors/validation-error';
import { fromMinorUnits } from '@/lib/money';
import { parsePageRequest, type PageRequest } from './pagination';

/**
 * `GET /api/v1/transactions` query contract (spec T3, S1b/S4).
 *
 * The external surface exposes a fixed, documented set of filters instead of
 * forwarding arbitrary query strings into the repository, so an unknown filter
 * is a typed 400 rather than a silently ignored parameter.
 */

const ALLOWED_TYPES: readonly TransactionType[] = [
  TransactionTypeEnum.INCOME,
  TransactionTypeEnum.EXPENSE,
  TransactionTypeEnum.TRANSFER_OUT,
  TransactionTypeEnum.TRANSFER_IN,
];

const SEARCH_MAX_LENGTH = 200;

const SUPPORTED_PARAMS = new Set([
  'date',
  'dateFrom',
  'dateTo',
  'type',
  'accountId',
  'categoryId',
  'q',
  'page',
  'limit',
]);

export interface TransactionQuery {
  filters: TransactionFilters;
  pagination: PaginationParams;
  page: PageRequest;
}

function splitList(
  searchParams: URLSearchParams,
  name: string
): string[] | undefined {
  if (!searchParams.has(name)) return undefined;

  const values = searchParams
    .getAll(name)
    .join(',')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);

  if (values.length === 0) {
    throw new ValidationError(`${name} must not be empty`, { field: name });
  }

  return values;
}

function readIsoDate(
  searchParams: URLSearchParams,
  name: string
): string | undefined {
  const raw = searchParams.get(name);
  if (raw === null) return undefined;

  const trimmed = raw.trim();
  if (trimmed === '' || Number.isNaN(Date.parse(trimmed))) {
    throw new ValidationError(`${name} must be a valid ISO date`, {
      field: name,
    });
  }

  return trimmed;
}

/** Validates the query string and translates it into repository arguments. */
export function parseTransactionQuery(
  searchParams: URLSearchParams
): TransactionQuery {
  for (const name of searchParams.keys()) {
    if (!SUPPORTED_PARAMS.has(name)) {
      throw new ValidationError(`Unsupported query parameter: ${name}`, {
        field: name,
        supported: [...SUPPORTED_PARAMS],
      });
    }
  }

  const date = readIsoDate(searchParams, 'date');
  const dateFrom = readIsoDate(searchParams, 'dateFrom') ?? date;
  const dateTo = readIsoDate(searchParams, 'dateTo') ?? date;

  if (dateFrom && dateTo && Date.parse(dateFrom) > Date.parse(dateTo)) {
    throw new ValidationError('dateFrom must not be after dateTo', {
      field: 'dateFrom',
      dateFrom,
      dateTo,
    });
  }

  const types = splitList(searchParams, 'type');
  if (types) {
    for (const type of types) {
      if (!ALLOWED_TYPES.includes(type as TransactionType)) {
        throw new ValidationError(
          `type must be one of: ${ALLOWED_TYPES.join(', ')}`,
          { field: 'type', allowed: [...ALLOWED_TYPES] }
        );
      }
    }
  }

  const accountIds = splitList(searchParams, 'accountId');
  const categoryIds = splitList(searchParams, 'categoryId');

  const rawSearch = searchParams.get('q');
  let search: string | undefined;
  if (rawSearch !== null) {
    const trimmed = rawSearch.trim();
    if (trimmed === '') {
      throw new ValidationError('q must not be blank', { field: 'q' });
    }
    if (trimmed.length > SEARCH_MAX_LENGTH) {
      throw new ValidationError(
        `q must be at most ${SEARCH_MAX_LENGTH} characters`,
        { field: 'q', maxLength: SEARCH_MAX_LENGTH }
      );
    }
    search = trimmed;
  }

  const page = parsePageRequest(searchParams);

  const filters: TransactionFilters = {};
  if (dateFrom) filters.dateFrom = dateFrom;
  if (dateTo) filters.dateTo = dateTo;
  if (types) filters.types = types as TransactionType[];
  if (accountIds) filters.accountIds = accountIds;
  if (categoryIds) filters.categoryIds = categoryIds;
  if (search) filters.search = search;

  return {
    filters,
    pagination: {
      page: page.page,
      limit: page.limit,
      sortBy: 'date',
      sortOrder: 'desc',
    },
    page,
  };
}

/** The transaction shape the external surface promises: JSON, minor units. */
export interface TransactionContract {
  id: string;
  type: TransactionType;
  accountId: string;
  categoryId: string | null;
  currencyCode: string;
  amountMinor: number;
  amount: number;
  amountBaseMinor: number;
  exchangeRate: number;
  date: string;
  description: string | null;
  transferId: string | null;
  pending: boolean;
  createdAt: string;
}

export function toTransactionContract(
  transaction: Transaction
): TransactionContract {
  return {
    id: transaction.id,
    type: transaction.type,
    accountId: transaction.accountId,
    categoryId: transaction.categoryId ?? null,
    currencyCode: transaction.currencyCode,
    amountMinor: transaction.amountMinor,
    amount: fromMinorUnits(transaction.amountMinor, transaction.currencyCode),
    amountBaseMinor: transaction.amountBaseMinor,
    exchangeRate: transaction.exchangeRate,
    date: transaction.date,
    description: transaction.description ?? null,
    transferId: transaction.transferId ?? null,
    pending: transaction.pending ?? false,
    createdAt: transaction.createdAt,
  };
}
