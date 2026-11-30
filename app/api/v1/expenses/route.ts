import { NextRequest } from 'next/server';
import { withErrorHandling } from '@/lib/api-middleware';
import { successResponse } from '@/lib/api-response';
import { withIdempotency } from '@/lib/api/idempotency/with-idempotency';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { RequestContext } from '@/lib/cache/request-context';
import { NotFoundError } from '@/lib/errors/not-found-error';
import { ValidationError } from '@/lib/errors/validation-error';
import { fromMinorUnits, toMinorUnits } from '@/lib/money';
import { createServerAppRepository } from '@/repositories/factory';
import { TransactionType } from '@/types';

/**
 * POST /api/v1/expenses — the first external WRITE endpoint.
 *
 * Bearer authenticated (scope: `write`) and idempotent: the request must carry
 * an `Idempotency-Key`, and a retry with the same key replays the original
 * response instead of creating a second movement (spec S2b).
 *
 * The write goes through the repository layer with the token's explicit
 * `userId` (spec L6, route A), which reaches the same
 * `create_transaction_and_adjust_balance` RPC `/api/transactions` uses — never
 * a direct table insert, so balances stay consistent.
 *
 * Money: the amount arrives in major units and is converted with the ACCOUNT's
 * currency. A request that names another currency is rejected rather than
 * converted — this surface never guesses an exchange rate.
 */

const SUPPORTED_TYPES: readonly TransactionType[] = [
  TransactionType.EXPENSE,
  TransactionType.INCOME,
];

const DESCRIPTION_MAX_LENGTH = 500;

interface ExpenseInput {
  accountId: string;
  amountMajor: number;
  description: string;
  categoryId: string;
  date: string;
  type: TransactionType;
  currencyCode?: string;
}

function requireString(
  value: unknown,
  field: string,
  maxLength?: number
): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ValidationError(`${field} is required`, { field });
  }

  const trimmed = value.trim();
  if (maxLength !== undefined && trimmed.length > maxLength) {
    throw new ValidationError(
      `${field} must be at most ${maxLength} characters`,
      { field, maxLength }
    );
  }

  return trimmed;
}

function parseExpenseInput(body: Record<string, unknown>): ExpenseInput {
  const accountId = requireString(body.accountId, 'accountId');
  const categoryId = requireString(body.categoryId, 'categoryId');
  const description = requireString(
    body.description,
    'description',
    DESCRIPTION_MAX_LENGTH
  );

  const amountMajor = body.amountMajor;
  if (typeof amountMajor !== 'number' || !Number.isFinite(amountMajor)) {
    throw new ValidationError('amountMajor must be a number', {
      field: 'amountMajor',
    });
  }
  if (amountMajor <= 0) {
    throw new ValidationError('amountMajor must be greater than 0', {
      field: 'amountMajor',
    });
  }

  const type = body.type;
  if (
    typeof type !== 'string' ||
    !SUPPORTED_TYPES.includes(type as TransactionType)
  ) {
    throw new ValidationError(
      `type must be one of: ${SUPPORTED_TYPES.join(', ')}`,
      { field: 'type', allowed: [...SUPPORTED_TYPES] }
    );
  }

  const date = requireString(body.date, 'date');
  if (Number.isNaN(Date.parse(date))) {
    throw new ValidationError('date must be a valid ISO date', {
      field: 'date',
    });
  }

  const currencyCode =
    body.currencyCode === undefined || body.currencyCode === null
      ? undefined
      : requireString(body.currencyCode, 'currencyCode').toUpperCase();

  return {
    accountId,
    amountMajor,
    description,
    categoryId,
    date,
    type: type as TransactionType,
    currencyCode,
  };
}

export const POST = withErrorHandling(
  withIdempotency(
    { authenticate: (request: NextRequest) => requireToken(request, 'write') },
    async (_request, context) => {
      const input = parseExpenseInput(context.body);

      const repository = createServerAppRepository({
        supabase: getExternalApiServiceClient(),
        requestContext: new RequestContext(context.userId),
      });

      // Ownership: the caller's own account list is the only source, so an
      // account id belonging to somebody else simply does not exist here.
      const accounts = await repository.accounts.findByUserId(context.userId);
      const account = accounts.find(
        (candidate) => candidate.id === input.accountId
      );

      if (!account) {
        throw new NotFoundError('Account not found', {
          accountId: input.accountId,
        });
      }

      if (input.currencyCode && input.currencyCode !== account.currencyCode) {
        throw new ValidationError(
          'Cross-currency expenses are not supported: the account currency is the expense currency',
          {
            accountCurrency: account.currencyCode,
            requestCurrency: input.currencyCode,
          }
        );
      }

      const amountMinor = toMinorUnits(input.amountMajor, account.currencyCode);
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        throw new ValidationError(
          `amountMajor is below the smallest unit of ${account.currencyCode}`,
          {
            accountCurrency: account.currencyCode,
            amountMajor: input.amountMajor,
          }
        );
      }

      const transaction = await repository.transactions.create({
        accountId: account.id,
        amountMinor,
        currencyCode: account.currencyCode,
        type: input.type,
        categoryId: input.categoryId,
        description: input.description,
        date: input.date,
      });

      return {
        status: 201,
        body: successResponse({
          transaction: {
            id: transaction.id,
            accountId: transaction.accountId,
            categoryId: transaction.categoryId ?? null,
            type: transaction.type,
            currencyCode: transaction.currencyCode,
            amountMinor: transaction.amountMinor,
            amount: fromMinorUnits(
              transaction.amountMinor,
              transaction.currencyCode
            ),
            description: transaction.description ?? '',
            date: transaction.date,
            createdAt: transaction.createdAt,
          },
        }),
      };
    }
  )
);

export const dynamic = 'force-dynamic';
