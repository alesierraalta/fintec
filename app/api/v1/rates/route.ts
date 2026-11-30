import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/api-middleware';
import { successResponse } from '@/lib/api-response';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { RequestContext } from '@/lib/cache/request-context';
import { toRatesContract } from '@/lib/api/v1/rates';
import { createServerAppRepository } from '@/repositories/factory';

/**
 * GET /api/v1/rates — the USD/VES quotes the ledger already tracks
 * (spec T3, S1b/S4).
 *
 * Bearer authenticated (scope: `read`) and structured JSON only. Both
 * providers are always present in the payload; when one has no usable stored
 * quote it reports `status: "unavailable"` with `rate: null` instead of
 * pretending the rate is 0, so a caller can never convert at a fake rate.
 *
 * Rates are global reference data, not user data, so this read carries no
 * `user_id` filter — it still runs through the repository layer, never through
 * a raw table query from `app/api/**`.
 */

export const GET = withErrorHandling(async (request: NextRequest) => {
  const auth = await requireToken(request, 'read');

  const repository = createServerAppRepository({
    supabase: getExternalApiServiceClient(),
    requestContext: new RequestContext(auth.userId),
  });

  const [bcv, binance] = await Promise.all([
    repository.ratesHistory.getLatestBCVRate(),
    repository.ratesHistory.getLatestBinanceRate(),
  ]);

  return NextResponse.json(successResponse(toRatesContract({ bcv, binance })));
});

export const dynamic = 'force-dynamic';
