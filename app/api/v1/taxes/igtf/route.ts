import { NextRequest, NextResponse } from 'next/server';
import { successResponse } from '@/lib/api-response';
import { withErrorHandling } from '@/lib/api-middleware';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { parseTaxYearQuery, toIgtfContract } from '@/lib/api/v1/taxes';
import { RequestContext } from '@/lib/cache/request-context';
import { loadIgtfEstimate } from '@/lib/taxes/server/tax-data';
import { createServerAppRepository } from '@/repositories/factory';

/**
 * GET /api/v1/taxes/igtf?year=YYYY — the year's IGTF estimate for the token
 * owner (#164, S3/S8).
 *
 * Bearer authenticated (scope: `read`). The answer carries the base (the
 * qualifying payments), the 3% rate with its legal source, which non-VES
 * accounts were counted and the estimate notice. The accounts come from the
 * owner's saved `tax_settings`; without a saved choice every non-VES account
 * counts, exactly like the page.
 */
export const GET = withErrorHandling(async (request: NextRequest) => {
  const auth = await requireToken(request, 'read');
  const year = parseTaxYearQuery(new URL(request.url).searchParams);

  const supabase = getExternalApiServiceClient();
  const repository = createServerAppRepository({
    supabase,
    requestContext: new RequestContext(auth.userId),
  });

  const { baseCurrencyCode, estimate, selection } = await loadIgtfEstimate(
    { repository, supabase, userId: auth.userId },
    year
  );

  return NextResponse.json(
    successResponse(toIgtfContract({ estimate, selection, baseCurrencyCode }))
  );
});

export const dynamic = 'force-dynamic';
