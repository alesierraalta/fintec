import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/api-middleware';
import { successResponse } from '@/lib/api-response';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { RequestContext } from '@/lib/cache/request-context';
import { toPageMeta } from '@/lib/api/v1/pagination';
import {
  filterPendingItems,
  pageOf,
  parsePendingQuery,
  toPendingContract,
} from '@/lib/api/v1/pending';
import { createServerAppRepository } from '@/repositories/factory';

/**
 * GET /api/v1/pending — items still waiting for confirmation
 * (spec T3, S1b/S4/S5).
 *
 * Bearer authenticated (scope: `read`) and answered as structured JSON: the
 * proposed value of each item, never a formatted string. Writes from outside
 * the app land here and are confirmed in the app (spec S2a/L5), so this read is
 * how an external client sees what it still has to settle.
 *
 * `repository.pendingItems.findByUser` already filters by the token's explicit
 * `userId` (spec L6, route A); this route adds the "still pending" filter, the
 * optional `kind` filter and an explicit page window.
 */

export const GET = withErrorHandling(async (request: NextRequest) => {
  const auth = await requireToken(request, 'read');
  const query = parsePendingQuery(new URL(request.url).searchParams);

  const repository = createServerAppRepository({
    supabase: getExternalApiServiceClient(),
    requestContext: new RequestContext(auth.userId),
  });

  const items = await repository.pendingItems.findByUser(auth.userId);
  const pending = filterPendingItems(items, query.kind);
  const page = pageOf(pending, query.page);

  return NextResponse.json(
    successResponse({
      items: page.map((item) =>
        toPendingContract(item, { currencyCode: query.currencyCode })
      ),
      count: page.length,
      pagination: toPageMeta(query.page, pending.length),
    })
  );
});

export const dynamic = 'force-dynamic';
