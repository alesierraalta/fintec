import { NextRequest, NextResponse } from 'next/server';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { createServerAppRepository } from '@/repositories/factory';
import { withErrorHandling } from '@/lib/api-middleware';
import { successResponse } from '@/lib/api-response';
import { fromMinorUnits } from '@/lib/money';

// GET /api/v1/accounts - External read of the caller's active accounts.
// Bearer authenticated (scope: read) and resolved through the repository layer
// with the token's explicit user_id, never through a browser session.
export const GET = withErrorHandling(async (request: NextRequest) => {
  const auth = await requireToken(request, 'read');

  const repository = createServerAppRepository({
    supabase: getExternalApiServiceClient(),
  });

  const accounts = await repository.accounts.findByUserId(auth.userId);

  const data = accounts.map((account) => ({
    id: account.id,
    name: account.name,
    currencyCode: account.currencyCode,
    balanceMinor: account.balance,
    balance: fromMinorUnits(account.balance, account.currencyCode),
  }));

  return NextResponse.json(
    successResponse({ accounts: data, count: data.length })
  );
});
