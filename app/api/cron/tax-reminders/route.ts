import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/api-middleware';
import { successResponse } from '@/lib/api-response';
import { AppError } from '@/lib/errors/app-error';
import { runTaxReminderCron } from '@/lib/notifications/tax-reminders';
import { logger } from '@/lib/utils/logger';

/**
 * GET /api/cron/tax-reminders — send the day's tax deadline reminders (#162).
 *
 * Authenticated by the `CRON_SECRET` bearer, exactly like `app/api/cron/rates`,
 * `app/api/cron/recurring-transactions` and `app/api/cron/gmail`. The job itself
 * lives under `lib/notifications/**` because the RLS guardrail forbids importing
 * `@/lib/supabase/admin` from `app/api/**`.
 *
 * Running this twice on the same day is harmless: every reminder claims its
 * `(user_id, deadline_key)` row first, so a deadline that already went out is
 * counted as `alreadySent` instead of being notified again.
 */
export const GET = withErrorHandling(async (request: NextRequest) => {
  const cronSecret = process.env.CRON_SECRET;
  const authorization = request.headers.get('authorization');

  if (!cronSecret || authorization !== `Bearer ${cronSecret}`) {
    throw new AppError('Unauthorized', 'UNAUTHORIZED', 401);
  }

  const result = await runTaxReminderCron();

  logger.info(
    `Tax reminders: ${result.usersChecked} user(s), ${result.sent} sent, ${result.alreadySent} already sent, ${result.failed} failed.`
  );

  return NextResponse.json(successResponse(result));
});

export const dynamic = 'force-dynamic';
/** The paged run over every user needs more than the platform's default. */
export const maxDuration = 60;
