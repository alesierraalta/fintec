// Daily tax deadline reminders (#162).
//
// This is the only place that turns a user's deadlines into notifications that
// go out without the page being open. It lives under `lib/notifications/`
// rather than in the route because the RLS guardrail forbids importing the
// service-role client from `app/api/**` (see
// `scripts/guardrails/check-rls-boundary.js`), exactly like the Gmail cron.
//
// Idempotency is enforced by the database, not by this loop: every reminder
// first claims its `(user_id, deadline_key)` row in `public.tax_reminder_log`,
// whose primary key is that pair. A second run — including a concurrent one —
// gets no row back and therefore cannot create a second notification for the
// same deadline and year. The key comes from `lib/taxes/reminders.ts`.

import { type SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/admin';
import { createServerAppRepository } from '@/repositories/factory';
import { RequestContext } from '@/lib/cache/request-context';
import { formatCaracasDayKey } from '@/lib/utils/date-key';
import { logger } from '@/lib/utils/logger';
import {
  buildTaxReminderNotification,
  normalizeTaxReminderSettings,
  pendingReminders,
  type UpcomingTaxDeadline,
} from '@/lib/taxes/reminders';

const USERS_TABLE = 'users';
const TAX_SETTINGS_TABLE = 'tax_settings';
const REMINDER_LOG_TABLE = 'tax_reminder_log';

/**
 * `tax_settings` and `tax_reminder_log` are newer than the generated Database
 * types, so the service client is used untyped for them. The notification
 * itself still goes through the repository, which is the only writer of
 * `notifications` in this codebase.
 */
type ReminderClient = SupabaseClient;

/** Narrow the typed service client to one that can name the new tables. */
function untypedServiceClient(): ReminderClient {
  // SAFETY: `tax_settings` and `tax_reminder_log` are newer than the generated
  // `Database` types, so the typed client cannot name them. Only the table names
  // and row shapes declared in this file are used through this client, and every
  // `notifications` write still goes through the typed repository.
  return createServiceClient() as unknown as ReminderClient;
}

export interface TaxReminderCronResult {
  /** Caracas day key the run was computed for. */
  today: string;
  usersChecked: number;
  sent: number;
  /** Deadlines already claimed by an earlier run. */
  alreadySent: number;
  failed: number;
}

interface StoredTaxReminderSettings {
  user_id: string;
  reminder_lead_days?: number | null;
  custom_deadlines?: unknown;
  declared_years?: number[] | null;
}

/**
 * Claim one reminder. Returns true only when this run inserted the claim: the
 * `ignoreDuplicates` upsert is `ON CONFLICT DO NOTHING` on the log's primary
 * key, so a reminder that already went out returns no row.
 */
async function claimReminder(
  client: ReminderClient,
  userId: string,
  deadline: UpcomingTaxDeadline
): Promise<boolean> {
  const { data, error } = await client
    .from(REMINDER_LOG_TABLE)
    .upsert(
      {
        user_id: userId,
        deadline_key: deadline.key,
        fiscal_year: deadline.fiscalYear,
        due_date: deadline.dueDate,
      },
      { onConflict: 'user_id,deadline_key', ignoreDuplicates: true }
    )
    .select('deadline_key');

  if (error) {
    throw new Error(`Could not claim the reminder: ${error.message}`);
  }

  return Array.isArray(data) && data.length > 0;
}

/** Give the claim back so a later run can retry a reminder that never went out. */
async function releaseReminder(
  client: ReminderClient,
  userId: string,
  deadlineKey: string
): Promise<void> {
  const { error } = await client
    .from(REMINDER_LOG_TABLE)
    .delete()
    .eq('user_id', userId)
    .eq('deadline_key', deadlineKey);

  if (error) {
    logger.error(
      `Tax reminders: could not release ${deadlineKey} for user ${userId}: ${error.message}`
    );
  }
}

/**
 * Send today's tax deadline reminders to every user. One user's failure is
 * counted and reported, never allowed to stop the loop.
 */
export async function runTaxReminderCron(
  options: { today?: string } = {}
): Promise<TaxReminderCronResult> {
  const today = options.today ?? formatCaracasDayKey(new Date());
  const client = untypedServiceClient();

  const result: TaxReminderCronResult = {
    today,
    usersChecked: 0,
    sent: 0,
    alreadySent: 0,
    failed: 0,
  };

  const { data: users, error: usersError } = await client
    .from(USERS_TABLE)
    .select('id');
  if (usersError) {
    throw new Error(`Could not list the users: ${usersError.message}`);
  }

  const { data: settingsRows, error: settingsError } = await client
    .from(TAX_SETTINGS_TABLE)
    .select('user_id, reminder_lead_days, custom_deadlines, declared_years');
  if (settingsError) {
    throw new Error(
      `Could not read the tax settings: ${settingsError.message}`
    );
  }

  const settingsByUser = new Map<string, StoredTaxReminderSettings>();
  for (const row of (settingsRows ?? []) as StoredTaxReminderSettings[]) {
    settingsByUser.set(row.user_id, row);
  }

  for (const user of (users ?? []) as Array<{ id: string }>) {
    result.usersChecked += 1;
    const stored = settingsByUser.get(user.id);
    // A user who never opened the section still has to be reminded of the
    // annual return, so a missing row means "defaults", not "skip".
    const settings = normalizeTaxReminderSettings({
      leadDays: stored?.reminder_lead_days ?? undefined,
      customDeadlines: stored?.custom_deadlines ?? undefined,
      declaredYears: stored?.declared_years ?? undefined,
    });

    try {
      const reminders = pendingReminders({ today, settings });
      if (reminders.length === 0) continue;

      const repository = createServerAppRepository({
        supabase: client,
        requestContext: new RequestContext(user.id),
      });

      for (const deadline of reminders) {
        if (!(await claimReminder(client, user.id, deadline))) {
          result.alreadySent += 1;
          continue;
        }

        try {
          await repository.notifications.create(
            user.id,
            buildTaxReminderNotification(deadline)
          );
          result.sent += 1;
          logger.info(
            `Tax reminders: ${deadline.key} (${deadline.dueDate}) sent to user ${user.id}`
          );
        } catch (error) {
          result.failed += 1;
          await releaseReminder(client, user.id, deadline.key);
          logger.error(
            `Tax reminders: could not notify ${deadline.key} to user ${user.id}: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
      }
    } catch (error) {
      result.failed += 1;
      logger.error(
        `Tax reminders: user ${user.id} failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  return result;
}
