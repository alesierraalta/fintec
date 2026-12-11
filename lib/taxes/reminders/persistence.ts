'use client';

// Persistence for the deadline reminders (#162): how many days ahead the user
// wants to be warned, the dates they configure by hand and the years whose
// return is already filed. They live in the same owner-scoped `tax_settings`
// row as the rest of the section (#160/#161), gated by `auth.uid() = user_id`,
// so the browser client reads and writes them directly.

import { createClient } from '@/lib/supabase/client';
import {
  normalizeTaxReminderSettings,
  type TaxReminderSettings,
} from '@/lib/taxes/reminders';

const TABLE = 'tax_settings';

const SELECT_COLUMNS = [
  'reminder_lead_days',
  'custom_deadlines',
  'declared_years',
].join(', ');

interface TaxReminderSettingsRow {
  reminder_lead_days?: number | null;
  custom_deadlines?: unknown;
  declared_years?: number[] | null;
}

export async function fetchTaxReminderSettings(
  userId: string
): Promise<TaxReminderSettings> {
  const supabase = createClient();
  const { data, error } = await supabase
    .from(TABLE)
    .select(SELECT_COLUMNS)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    throw new Error(`Could not load the tax reminders: ${error.message}`);
  }

  const row = data as TaxReminderSettingsRow | null;
  return normalizeTaxReminderSettings({
    leadDays: row?.reminder_lead_days ?? undefined,
    customDeadlines: row?.custom_deadlines ?? undefined,
    declaredYears: row?.declared_years ?? undefined,
  });
}

/**
 * Save the reminder settings.
 *
 * `tax_settings` is one row per user, so the first save of the section can be
 * this one. On that insert the columns that are not part of the payload take
 * their defaults, which would turn "the user never chose which accounts count
 * for IGTF" into "the user chose none" and empty the IGTF estimate (#160). The
 * caller therefore passes the IGTF selection it is showing (`null` = leave the
 * column alone, because the row and its choice already exist) — the same
 * contract as `saveIslrSettings` in `lib/taxes/tax-settings.ts`.
 */
export async function saveTaxReminderSettings(
  userId: string,
  settings: TaxReminderSettings,
  igtfAccountIds: readonly string[] | null
): Promise<void> {
  const normalized = normalizeTaxReminderSettings(settings);
  const payload: Record<string, unknown> = {
    user_id: userId,
    reminder_lead_days: normalized.leadDays,
    custom_deadlines: normalized.customDeadlines,
    declared_years: normalized.declaredYears,
    updated_at: new Date().toISOString(),
  };
  if (igtfAccountIds !== null) {
    payload.igtf_account_ids = [...igtfAccountIds];
  }

  const supabase = createClient();
  const { error } = await supabase
    .from(TABLE)
    .upsert(payload, { onConflict: 'user_id' });

  if (error) {
    throw new Error(`Could not save the tax reminders: ${error.message}`);
  }
}
