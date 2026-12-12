/**
 * In-memory backend for the `/api/v1/taxes/*` contract tests (#164, S8).
 *
 * Two things are faked, and only two:
 *  - the repository layer, which serves the rows of the user the route scoped
 *    its `RequestContext` to (so a route that forgot the token identity reads
 *    nothing and the test fails);
 *  - the two owner-scoped tables the tax section reads with an explicit
 *    `user_id` (`users.base_currency`, `tax_settings`).
 *
 * Everything else — the fiscal-year filtering, the tariff, the IGTF rate, the
 * response envelope — is the real implementation.
 */
import type {
  Account,
  Category,
  ExchangeRate,
  PaginatedResult,
  PaginationParams,
  Transaction,
  TransactionFilters,
} from '@/types';

export interface FakeTaxUser {
  baseCurrencyCode: string;
  accounts?: Account[];
  categories?: Category[];
  transactions?: Transaction[];
  rates?: ExchangeRate[];
  /** The stored `public.tax_settings` row, or null when the user never saved one. */
  taxSettings?: Record<string, unknown> | null;
}

export interface FakeTaxBackend {
  repository: Record<string, unknown>;
  supabase: { from: (table: string) => unknown };
  /** Records the identity the route scoped its repository to. */
  scopeTo: (userId: string | null) => void;
  /** Clears the recorded reads between tests. */
  resetCalls: () => void;
  /** Makes the owner-scoped `users` read fail, as a broken profile read does. */
  failUserReads: (fail: boolean) => void;
  calls: {
    accountReads: string[];
    categoryReads: number;
    transactionReads: Array<{
      filters: TransactionFilters;
      pagination?: PaginationParams;
    }>;
    rateReads: Array<{ dateFrom: string; dateTo: string }>;
  };
}

export function accountRow(id: string, currencyCode: string): Account {
  return {
    id,
    userId: 'user-a',
    name: `Cuenta ${id}`,
    type: 'BANK' as Account['type'],
    currencyCode,
    balance: 0,
    active: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

export function categoryRow(
  id: string,
  name: string,
  kind: Category['kind']
): Category {
  return { id, name, kind, color: '#000', icon: 'tag' } as Category;
}

function dateKeyOf(date: string): string {
  return date.slice(0, 10);
}

function matchesFilters(
  transaction: Transaction,
  filters: TransactionFilters
): boolean {
  if (filters.types && !filters.types.includes(transaction.type)) return false;
  if (
    filters.accountIds &&
    !filters.accountIds.includes(transaction.accountId)
  ) {
    return false;
  }
  if (filters.categoryIds) {
    const categoryId = transaction.categoryId;
    if (!categoryId || !filters.categoryIds.includes(categoryId)) return false;
  }
  const dateKey = dateKeyOf(transaction.date);
  if (filters.dateFrom && dateKey < filters.dateFrom) return false;
  if (filters.dateTo && dateKey > filters.dateTo) return false;
  return true;
}

export function createFakeTaxBackend(
  users: Record<string, FakeTaxUser>
): FakeTaxBackend {
  let scopedUserId: string | null = null;
  let userReadFails = false;

  const calls: FakeTaxBackend['calls'] = {
    accountReads: [],
    categoryReads: 0,
    transactionReads: [],
    rateReads: [],
  };

  const userOrThrow = (userId: string | null): FakeTaxUser => {
    const user = userId === null ? undefined : users[userId];
    if (!user) {
      throw new Error(
        `The route read data without a token identity: ${String(userId)}`
      );
    }
    return user;
  };

  const repository = {
    accounts: {
      findAll: async () => {
        calls.accountReads.push(String(scopedUserId));
        return userOrThrow(scopedUserId).accounts ?? [];
      },
      findByUserId: async (userId: string) => {
        calls.accountReads.push(userId);
        return users[userId]?.accounts ?? [];
      },
    },
    categories: {
      findAll: async () => {
        calls.categoryReads += 1;
        return userOrThrow(scopedUserId).categories ?? [];
      },
    },
    transactions: {
      findByFilters: async (
        filters: TransactionFilters,
        pagination?: PaginationParams
      ): Promise<PaginatedResult<Transaction>> => {
        calls.transactionReads.push({ filters, pagination });
        const user = userOrThrow(scopedUserId);

        const matched = (user.transactions ?? []).filter((transaction) =>
          matchesFilters(transaction, filters)
        );
        const page = pagination?.page ?? 1;
        const limit = pagination?.limit ?? matched.length;
        const offset = (page - 1) * limit;

        return {
          data: matched.slice(offset, offset + limit),
          total: matched.length,
          page,
          limit,
          totalPages: limit > 0 ? Math.ceil(matched.length / limit) : 0,
        };
      },
    },
    exchangeRates: {
      findByDateRange: async (dateFrom: string, dateTo: string) => {
        calls.rateReads.push({ dateFrom, dateTo });
        const user = userOrThrow(scopedUserId);
        return (user.rates ?? []).filter(
          (rate) => rate.date >= dateFrom && rate.date <= dateTo
        );
      },
    },
  };

  const supabase = {
    from(table: string) {
      let column = '';
      let value: unknown;

      async function resolve() {
        if (column !== 'id' && column !== 'user_id') {
          return {
            data: null,
            error: { message: `unscoped read of ${table}` },
          };
        }
        const user = users[String(value)];
        if (!user) return { data: null, error: null };

        if (table === 'users') {
          if (userReadFails) {
            return { data: null, error: { message: 'users read failed' } };
          }
          return {
            data: { base_currency: user.baseCurrencyCode },
            error: null,
          };
        }
        if (table === 'tax_settings') {
          return { data: user.taxSettings ?? null, error: null };
        }

        return { data: null, error: { message: `unexpected table ${table}` } };
      }

      const builder = {
        select: () => builder,
        eq: (name: string, next: unknown) => {
          column = name;
          value = next;
          return builder;
        },
        single: async () => resolve(),
        maybeSingle: async () => resolve(),
      };

      return builder;
    },
  };

  return {
    repository,
    supabase,
    calls,
    failUserReads: (fail: boolean) => {
      userReadFails = fail;
    },
    resetCalls: () => {
      userReadFails = false;
      calls.accountReads.length = 0;
      calls.categoryReads = 0;
      calls.transactionReads.length = 0;
      calls.rateReads.length = 0;
    },
    scopeTo: (userId: string | null) => {
      scopedUserId = userId;
    },
  };
}

/** A stored transaction, with only the fields the tax contract reads. */
export function transactionRow(
  overrides: Partial<Transaction> & Pick<Transaction, 'id' | 'date'>
): Transaction {
  const amountMinor = overrides.amountMinor ?? 0;

  return {
    type: 'EXPENSE' as Transaction['type'],
    accountId: 'account-usd',
    currencyCode: 'USD',
    amountMinor,
    amountBaseMinor: overrides.amountBaseMinor ?? amountMinor,
    exchangeRate: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as Transaction;
}

export function rateRow(
  baseCurrency: string,
  quoteCurrency: string,
  rate: number,
  date: string
): ExchangeRate {
  return {
    id: `rate-${baseCurrency}-${quoteCurrency}-${date}`,
    baseCurrency,
    quoteCurrency,
    rate,
    date,
    provider: 'test',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}
