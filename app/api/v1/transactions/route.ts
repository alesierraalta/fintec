import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/api-middleware';
import { successResponse } from '@/lib/api-response';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { RequestContext } from '@/lib/cache/request-context';
import {
  parseTransactionQuery,
  toTransactionContract,
} from '@/lib/api/v1/transactions-query';
import { toPageMeta } from '@/lib/api/v1/pagination';
import { createServerAppRepository } from '@/repositories/factory';

/**
 * GET /api/v1/transactions — external movement query (spec T3, S1b/S4/S5).
 *
 * Bearer authenticated (scope: `read`), answered as structured JSON only: no
 * display text and no raw tables. The caller can ask "what did I spend on
 * food in December?" with `dateFrom`/`dateTo`, `type`, `accountId`,
 * `categoryId` and `q`, and always gets a bounded page back.
 *
 * Ownership comes from the token's explicit `userId` (spec L6, route A) and
 * the repository intersects the requested `accountId` list with the accounts
 * the caller actually owns, so a foreign account id can only narrow the
 * result to nothing — never widen it.
 */

export const GET = withErrorHandling(async (request: NextRequest) => {
  const auth = await requireToken(request, 'read');
  const query = parseTransactionQuery(new URL(request.url).searchParams);

  const repository = createServerAppRepository({
    supabase: getExternalApiServiceClient(),
    requestContext: new RequestContext(auth.userId),
  });

  const result = await repository.transactions.findByFilters(
    query.filters,
    query.pagination
  );

  const transactions = result.data.map(toTransactionContract);

  return NextResponse.json(
    successResponse({
      transactions,
      count: transactions.length,
      pagination: toPageMeta(query.page, result.total),
    })
  );
});

export const dynamic = 'force-dynamic';
