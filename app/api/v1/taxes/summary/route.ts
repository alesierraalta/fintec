import { NextRequest, NextResponse } from 'next/server';
import { successResponse } from '@/lib/api-response';
import { withErrorHandling } from '@/lib/api-middleware';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { parseTaxYearQuery, toTaxSummaryContract } from '@/lib/api/v1/taxes';
import { RequestContext } from '@/lib/cache/request-context';
import { loadTaxSummary } from '@/lib/taxes/server/tax-data';
import { createServerAppRepository } from '@/repositories/factory';

/**
 * GET /api/v1/taxes/summary?year=YYYY — what the bank and the state already
 * charged the token owner this fiscal year (#164, S1/S8).
 *
 * Bearer authenticated (scope: `read`). Amounts are structured JSON: integer
 * minor units for the base currency (`amount_base_minor` as stored) and for the
 * bolívar total, with the rate/rules block and the estimate notice next to
 * them. The identity comes from the token: no query parameter can name a user.
 *
 * `year` is a four-digit fiscal year (January–December) and defaults to the
 * current one, the same default the page opens with.
 */
export const GET = withErrorHandling(async (request: NextRequest) => {
  const auth = await requireToken(request, 'read');
  const year = parseTaxYearQuery(new URL(request.url).searchParams);

  const supabase = getExternalApiServiceClient();
  const repository = createServerAppRepository({
    supabase,
    requestContext: new RequestContext(auth.userId),
  });

  const { baseCurrencyCode, summary } = await loadTaxSummary(
    { repository, supabase, userId: auth.userId },
    year
  );

  return NextResponse.json(
    successResponse(toTaxSummaryContract(summary, baseCurrencyCode))
  );
});

export const dynamic = 'force-dynamic';
