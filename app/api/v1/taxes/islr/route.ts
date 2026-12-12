import { NextRequest, NextResponse } from 'next/server';
import { successResponse } from '@/lib/api-response';
import { withErrorHandling } from '@/lib/api-middleware';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { parseTaxYearQuery, toIslrContract } from '@/lib/api/v1/taxes';
import { RequestContext } from '@/lib/cache/request-context';
import { loadIslrEstimate } from '@/lib/taxes/server/tax-data';
import { createServerAppRepository } from '@/repositories/factory';

/**
 * GET /api/v1/taxes/islr?year=YYYY — the year's ISLR estimate for the token
 * owner (#164, S4/S8).
 *
 * Bearer authenticated (scope: `read`). The answer carries the converted income,
 * the UT value and Tarifa N° 1 with their sources, the step-by-step estimate,
 * the filing verdict and the estimate notice. The incomes the user excluded,
 * the UT value and the desgravamen mode come from the owner's saved
 * `tax_settings`; an income whose bolívar rate is unknown is disclosed and left
 * out instead of being counted as zero.
 */
export const GET = withErrorHandling(async (request: NextRequest) => {
  const auth = await requireToken(request, 'read');
  const year = parseTaxYearQuery(new URL(request.url).searchParams);

  const supabase = getExternalApiServiceClient();
  const repository = createServerAppRepository({
    supabase,
    requestContext: new RequestContext(auth.userId),
  });

  const {
    baseCurrencyCode,
    conversion,
    estimate,
    settings,
    excludedIncomeCount,
    rateDataAvailable,
  } = await loadIslrEstimate(
    { repository, supabase, userId: auth.userId },
    year
  );

  return NextResponse.json(
    successResponse(
      toIslrContract({
        year,
        conversion,
        excludedIncomeCount,
        rateDataAvailable,
        settings,
        estimate,
        baseCurrencyCode,
      })
    )
  );
});

export const dynamic = 'force-dynamic';
