import { NextRequest } from 'next/server';
import { withErrorHandling } from '@/lib/api-middleware';
import { successResponse } from '@/lib/api-response';
import { withIdempotency } from '@/lib/api/idempotency/with-idempotency';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { RequestContext } from '@/lib/cache/request-context';
import { NotFoundError } from '@/lib/errors/not-found-error';
import {
  parseTransferInput,
  resolveTransferExchangeRate,
  toSourceMinorUnits,
  toTransferContract,
} from '@/lib/api/v1/transfers';
import { createServerAppRepository } from '@/repositories/factory';

/**
 * POST /api/v1/transfers — an external transfer between the caller's accounts
 * (spec T3, S1b/S4/S5).
 *
 * Bearer authenticated (scope: `write`) and idempotent: the request must carry
 * an `Idempotency-Key`, and a retry with the same key replays the original
 * answer instead of moving the money twice (spec S2b).
 *
 * The write goes through `repository.transfers.create` with the token's
 * explicit `userId` (spec L6, route A), so it reaches the same
 * `create_transfer` RPC the app uses and balances are adjusted atomically.
 *
 * Exchange rate: `resolveTransferExchangeRate` runs BEFORE the write. A
 * cross-currency transfer with no positive rate is a typed 400 and nothing is
 * written — this route never lets a USD/VES transfer pass at a 1:1 fallback.
 */

export const POST = withErrorHandling(
  withIdempotency(
    {
      authenticate: (request: NextRequest) => requireToken(request, 'write'),
    },
    async (_request, context) => {
      const input = parseTransferInput(context.body);

      const repository = createServerAppRepository({
        supabase: getExternalApiServiceClient(),
        requestContext: new RequestContext(context.userId),
      });

      // Ownership: the caller's own account list is the only source, so an
      // account id belonging to somebody else simply does not exist here.
      const accounts = await repository.accounts.findByUserId(context.userId);

      const fromAccount = accounts.find(
        (account) => account.id === input.fromAccountId
      );
      if (!fromAccount) {
        throw new NotFoundError('Source account not found', {
          accountId: input.fromAccountId,
        });
      }

      const toAccount = accounts.find(
        (account) => account.id === input.toAccountId
      );
      if (!toAccount) {
        throw new NotFoundError('Destination account not found', {
          accountId: input.toAccountId,
        });
      }

      const amountMinor = toSourceMinorUnits(
        input.amountMajor,
        fromAccount.currencyCode
      );

      const exchangeRate = resolveTransferExchangeRate({
        fromCurrency: fromAccount.currencyCode,
        toCurrency: toAccount.currencyCode,
        exchangeRate: input.exchangeRate,
      });

      const result = await repository.transfers.create(context.userId, {
        fromAccountId: fromAccount.id,
        toAccountId: toAccount.id,
        amountMajor: input.amountMajor,
        description: input.description,
        date: input.date,
        exchangeRate: exchangeRate.rate,
        rateSource: exchangeRate.rateSource,
      });

      return {
        status: 201,
        body: successResponse({
          transfer: toTransferContract({
            result,
            input: {
              fromAccountId: fromAccount.id,
              toAccountId: toAccount.id,
              amountMinor,
              description: input.description,
              date: input.date,
            },
            fromCurrency: fromAccount.currencyCode,
            toCurrency: toAccount.currencyCode,
            exchangeRate,
          }),
        }),
      };
    }
  )
);

export const dynamic = 'force-dynamic';
