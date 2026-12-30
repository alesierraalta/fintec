import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/api-middleware';
import { successResponse } from '@/lib/api-response';
import { withIdempotency } from '@/lib/api/idempotency/with-idempotency';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import {
  NOT_SPENDING_TAGS,
  REFUND_TAG,
  assertConsistent,
  completeFixedExpense,
  findByName,
  incomeRange,
  parseFixedExpenseChanges,
  parseFixedExpenseName,
  parseMonthQuery,
  summarizeFixedExpenses,
  summarizeIncome,
  trailingYearRange,
} from '@/lib/api/v1/fixed-expenses';
import { RequestContext } from '@/lib/cache/request-context';
import {
  fetchAllTransactions,
  loadBaseCurrencyCode,
} from '@/lib/taxes/server/tax-data';
import { createServerAppRepository } from '@/repositories/factory';
import {
  createFixedExpense,
  listFixedExpenses,
  updateFixedExpense,
} from '@/repositories/supabase/fixed-expenses';
import { TransactionType, type TransactionFilters } from '@/types';

function contextFor(userId: string) {
  const supabase = getExternalApiServiceClient();
  const repository = createServerAppRepository({
    supabase,
    requestContext: new RequestContext(userId),
  });
  return { supabase, repository };
}

/**
 * GET /api/v1/fixed-expenses?month=YYYY-MM — the owner's fixed expenses
 * without a date (#168), what was paid of each one in the month, and the rest
 * of the month's spending, plus the income of the month (#171) and what was
 * saved. Scope: `read`. Amounts are integer minor units of
 * the base currency.
 */
export const GET = withErrorHandling(async (request: NextRequest) => {
  const { userId } = await requireToken(request, 'read');
  const month = parseMonthQuery(new URL(request.url).searchParams);
  const { supabase, repository } = contextFor(userId);

  const filters: TransactionFilters = {
    types: [TransactionType.EXPENSE],
    debtMode: 'EXCLUDE_DEBT',
    ...trailingYearRange(month),
  };
  const incomeFilters: TransactionFilters = {
    types: [TransactionType.INCOME],
    debtMode: 'EXCLUDE_DEBT',
    ...incomeRange(month),
  };
  const read = (query: TransactionFilters) =>
    fetchAllTransactions(repository, query);
  const [
    baseCurrencyCode,
    entries,
    categories,
    expenses,
    notSpending,
    incomes,
    notIncome,
    refunds,
  ] = await Promise.all([
    loadBaseCurrencyCode(supabase, userId),
    listFixedExpenses(supabase, userId),
    repository.categories.findAll(),
    read(filters),
    read({ ...filters, tags: NOT_SPENDING_TAGS }),
    read(incomeFilters),
    read({ ...incomeFilters, tags: NOT_SPENDING_TAGS }),
    read({ ...incomeFilters, tags: [REFUND_TAG] }),
  ]);
  const idsOf = (items: { id: string }[]) =>
    new Set(items.map((item) => item.id));

  const spending = summarizeFixedExpenses({
    entries,
    transactions: expenses,
    notSpendingIds: idsOf(notSpending),
    categories,
    month,
    baseCurrencyCode,
  });
  const income = summarizeIncome({
    entries,
    transactions: incomes,
    notIncomeIds: idsOf(notIncome),
    refundIds: idsOf(refunds),
    categories,
    month,
    spentMinor: spending.spent.totalMinor,
  });

  return NextResponse.json(successResponse({ ...spending, ...income }));
});

/**
 * POST /api/v1/fixed-expenses — create a fixed expense, or change the sent
 * fields of the one that already has that name. Scope: `write`; needs an
 * `Idempotency-Key`. It never writes a movement.
 */
export const POST = withErrorHandling(
  withIdempotency(
    { authenticate: (request: NextRequest) => requireToken(request, 'write') },
    async (_request, { userId, body }) => {
      const name = parseFixedExpenseName(body);
      const { supabase, repository } = contextFor(userId);
      const [baseCurrencyCode, entries, categories] = await Promise.all([
        loadBaseCurrencyCode(supabase, userId),
        listFixedExpenses(supabase, userId),
        repository.categories.findAll(),
      ]);

      const changes = parseFixedExpenseChanges(
        body,
        categories,
        baseCurrencyCode
      );
      const existing = findByName(entries, name);
      if (existing) assertConsistent({ ...existing, ...changes });

      const fixedExpense = existing
        ? await updateFixedExpense(supabase, userId, existing.id, changes)
        : await createFixedExpense(
            supabase,
            userId,
            completeFixedExpense(name, changes)
          );

      return { status: 200, body: successResponse({ fixedExpense }) };
    }
  )
);

export const dynamic = 'force-dynamic';
