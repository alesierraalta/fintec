import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/api-middleware';
import { successResponse } from '@/lib/api-response';
import { withIdempotency } from '@/lib/api/idempotency/with-idempotency';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import {
  NOT_SPENDING_TAGS,
  assertRecognizable,
  completeFixedExpense,
  findByName,
  parseFixedExpenseChanges,
  parseFixedExpenseName,
  parseMonthQuery,
  summarizeFixedExpenses,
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
 * of the month's spending. Scope: `read`. Amounts are integer minor units of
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
  const [baseCurrencyCode, entries, categories, transactions, notSpending] =
    await Promise.all([
      loadBaseCurrencyCode(supabase, userId),
      listFixedExpenses(supabase, userId),
      repository.categories.findAll(),
      fetchAllTransactions(repository, filters),
      fetchAllTransactions(repository, { ...filters, tags: NOT_SPENDING_TAGS }),
    ]);

  return NextResponse.json(
    successResponse(
      summarizeFixedExpenses({
        entries,
        transactions,
        notSpendingIds: new Set(notSpending.map((item) => item.id)),
        categories,
        month,
        baseCurrencyCode,
      })
    )
  );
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
      if (existing) assertRecognizable({ ...existing, ...changes });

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
