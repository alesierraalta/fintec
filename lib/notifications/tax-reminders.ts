// Daily tax deadline reminders (#162).
//
// This is the only place that turns a user's deadlines into notifications that
// go out without the page being open. It lives under `lib/notifications/`
// rather than in the route because the RLS guardrail forbids importing the
// service-role client from `app/api/**` (see
// `scripts/guardrails/check-rls-boundary.js`), exactly like the Gmail cron.
//
// Idempotency is enforced by the database, not by this loop: every reminder
// calls `send_tax_reminder`, which claims its `(user_id, deadline_key)` row in
// `public.tax_reminder_log` and inserts the notification in one transaction. A
// second run — including a concurrent one — gets `false` back and therefore
// cannot create a second notification for the same deadline and year. A failed
// call records nothing, so the next daily run retries it.

import { type SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/admin';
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
const TAX_REMINDER_LOG_TABLE = 'tax_reminder_log';
const SEND_REMINDER_FUNCTION = 'send_tax_reminder';

/** PostgREST caps every response, so every read is paged explicitly. */
const PAGE_SIZE = 1000;

/** Bounded parallelism: the route has 60 seconds and each send is one RPC. */
const SEND_CONCURRENCY = 10;

/**
 * `tax_settings` is newer than the generated Database types, so the service
 * client is used untyped for it. The notification is written by the RPC.
 */
type ReminderClient = SupabaseClient;

/** Narrow the typed service client to one that can name the new tables. */
function untypedServiceClient(): ReminderClient {
  // SAFETY: `tax_settings` and `tax_reminder_log` are newer than the generated
  // `Database` types, so the typed client cannot name them. Only the table names
  // and row shapes declared in this file are used through this client.
  return createServiceClient() as unknown as ReminderClient;
}

export interface TaxReminderCronResult {
  /** Caracas day key the run was computed for. */
  today: string;
  usersChecked: number;
  sent: number;
  /** Deadlines already sent by an earlier run. */
  alreadySent: number;
  failed: number;
}

interface StoredTaxReminderSettings {
  user_id: string;
  reminder_lead_days?: number | null;
  custom_deadlines?: unknown;
  declared_years?: number[] | null;
}

interface PendingTaxReminder {
  userId: string;
  deadline: UpcomingTaxDeadline;
}

/** The log's primary key, flattened into one comparable string. */
function reminderLogKey(userId: string, deadlineKey: string): string {
  return `${userId}:${deadlineKey}`;
}

interface PageResult<T> {
  data: T[] | null;
  error: { message: string } | null;
}

/**
 * Read every row of one table, one ordered page at a time. A short page is the
 * last one. A failed page aborts the run instead of silently leaving users out:
 * a truncated user list skips people, and a truncated settings row would fall
 * back to defaults and remind a year the user already declared.
 */
async function readAllPages<T>(
  what: string,
  fetchPage: (from: number, to: number) => PromiseLike<PageResult<T>>
): Promise<T[]> {
  const rows: T[] = [];

  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await fetchPage(from, from + PAGE_SIZE - 1);
    if (error) {
      throw new Error(`Could not read the ${what}: ${error.message}`);
    }

    const page = data ?? [];
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
}

/** The keys an earlier run already logged; a sent reminder costs no RPC. */
async function readSentReminderKeys(
  client: ReminderClient,
  fiscalYears: readonly number[]
): Promise<Set<string>> {
  const years = Array.from(new Set(fiscalYears)).sort((a, b) => a - b);
  if (years.length === 0) return new Set();

  const rows = await readAllPages<{ user_id: string; deadline_key: string }>(
    'tax reminder log',
    (from, to) =>
      client
        .from(TAX_REMINDER_LOG_TABLE)
        .select('user_id, deadline_key')
        .in('fiscal_year', years)
        .order('user_id')
        .order('deadline_key')
        .range(from, to)
  );

  return new Set(
    rows.map((row) => reminderLogKey(row.user_id, row.deadline_key))
  );
}

/**
 * Send one reminder atomically. True means this run sent it; false means the
 * deadline was already sent and nothing was written.
 */
async function sendReminder(
  client: ReminderClient,
  userId: string,
  deadline: UpcomingTaxDeadline
): Promise<boolean> {
  const notification = buildTaxReminderNotification(deadline);
  const { data, error } = await client.rpc(SEND_REMINDER_FUNCTION, {
    p_user_id: userId,
    p_deadline_key: deadline.key,
    p_fiscal_year: deadline.fiscalYear,
    p_due_date: deadline.dueDate,
    p_title: notification.title,
    p_message: notification.message,
    p_type: notification.type,
    p_action_url: notification.action_url,
  });

  if (error) {
    throw new Error(`Could not send the reminder: ${error.message}`);
  }

  return data === true;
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

  const users = await readAllPages<{ id: string }>('users', (from, to) =>
    client.from(USERS_TABLE).select('id').order('id').range(from, to)
  );

  const settingsRows = await readAllPages<StoredTaxReminderSettings>(
    'tax settings',
    (from, to) =>
      client
        .from(TAX_SETTINGS_TABLE)
        .select('user_id, reminder_lead_days, custom_deadlines, declared_years')
        .order('user_id')
        .range(from, to)
  );

  const settingsByUser = new Map<string, StoredTaxReminderSettings>();
  for (const row of settingsRows) {
    settingsByUser.set(row.user_id, row);
  }

  const pending: PendingTaxReminder[] = [];

  for (const user of users) {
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
      // The normalizer caps the custom dates at `MAX_CUSTOM_TAX_DEADLINES`, so
      // one user's list can never make the shared run unbounded.
      for (const deadline of pendingReminders({ today, settings })) {
        pending.push({ userId: user.id, deadline });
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

  // Only the fiscal years this run touches are read: the log read stays bounded.
  const sentKeys = await readSentReminderKeys(
    client,
    pending.map((item) => item.deadline.fiscalYear)
  );

  const toSend = pending.filter((item) => {
    const logged = sentKeys.has(reminderLogKey(item.userId, item.deadline.key));
    if (logged) result.alreadySent += 1;
    return !logged;
  });

  async function sendOne({ userId, deadline }: PendingTaxReminder) {
    try {
      if (await sendReminder(client, userId, deadline)) {
        result.sent += 1;
        logger.info(
          `Tax reminders: ${deadline.key} (${deadline.dueDate}) sent to user ${userId}`
        );
      } else {
        // A concurrent run claimed it first; nothing was written twice.
        result.alreadySent += 1;
      }
    } catch (error) {
      // One failed deadline must not skip this user's other deadlines.
      result.failed += 1;
      logger.error(
        `Tax reminders: user ${userId} deadline ${deadline.key} failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  for (let from = 0; from < toSend.length; from += SEND_CONCURRENCY) {
    await Promise.all(toSend.slice(from, from + SEND_CONCURRENCY).map(sendOne));
  }

  return result;
}
