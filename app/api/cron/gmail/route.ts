import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/api-middleware';
import { successResponse } from '@/lib/api-response';
import { AppError } from '@/lib/errors/app-error';
import { runGmailChannelCron } from '@/lib/api/gmail/dependencies';
import { logger } from '@/lib/utils/logger';

/**
 * GET /api/cron/gmail — pull the connected Gmail labels into the capture inbox.
 *
 * Spec T6 / S6. Authenticated by the `CRON_SECRET` bearer, exactly like
 * `app/api/cron/rates` and `app/api/cron/recurring-transactions`. The service
 * client and the whole sync live under `lib/api/gmail/**` because the RLS
 * guardrail forbids importing `@/lib/supabase/admin` from `app/api/**`.
 *
 * One user's failure (revoked token, missing label, broken message) is reported
 * per user and never stops the loop; the response carries one summary line per
 * connected user plus the aggregate counters. Posting the same message twice
 * cannot create a second capture: message ids are claimed before any work.
 */
export const GET = withErrorHandling(async (request: NextRequest) => {
  const cronSecret = process.env.CRON_SECRET;
  const authorization = request.headers.get('authorization');

  if (!cronSecret || authorization !== `Bearer ${cronSecret}`) {
    throw new AppError('Unauthorized', 'UNAUTHORIZED', 401);
  }

  const result = await runGmailChannelCron();

  logger.info(
    `Gmail cron: ${result.connectedUsers} connected user(s), ${result.captures} capture(s), ${result.failed} failed.`
  );

  return NextResponse.json(successResponse(result));
});

export const dynamic = 'force-dynamic';
