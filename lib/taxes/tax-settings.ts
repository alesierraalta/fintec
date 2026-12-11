'use client';

// Persistence for the tax section's per-user settings: which non-VES accounts
// count for the IGTF estimate (#160) and how the ISLR estimate is configured
// (#161). Both live in the single owner-scoped `tax_settings` row, gated by
// `auth.uid() = user_id`, so the browser client can read and write it directly.

import { createClient } from '@/lib/supabase/client';
import {
  defaultIslrSettings,
  normalizeIslrSettings,
  type IslrSettings,
} from './islr';

const TABLE = 'tax_settings';

export interface TaxSettings {
  /** `null` means the user never saved a choice (every account counts). */
  igtfAccountIds: string[] | null;
  islr: IslrSettings;
}

interface TaxSettingsRow {
  igtf_account_ids?: string[] | null;
  islr_ut_value_minor?: number | null;
  islr_deduction_mode?: string | null;
  islr_detailed_deductions?: unknown;
  islr_family_loads?: number | null;
  islr_excluded_income_ids?: string[] | null;
  islr_excluded_income_category_ids?: string[] | null;
}

const SELECT_COLUMNS = [
  'igtf_account_ids',
  'islr_ut_value_minor',
  'islr_deduction_mode',
  'islr_detailed_deductions',
  'islr_family_loads',
  'islr_excluded_income_ids',
  'islr_excluded_income_category_ids',
].join(', ');

function toIslrSettings(row: TaxSettingsRow | null): IslrSettings {
  if (!row) return defaultIslrSettings();

  return normalizeIslrSettings({
    utValueMinor: row.islr_ut_value_minor ?? undefined,
    deductionMode:
      row.islr_deduction_mode === 'detallado' ||
      row.islr_deduction_mode === 'unico'
        ? row.islr_deduction_mode
        : undefined,
    detailedDeductions:
      row.islr_detailed_deductions &&
      typeof row.islr_detailed_deductions === 'object'
        ? (row.islr_detailed_deductions as IslrSettings['detailedDeductions'])
        : undefined,
    familyLoads: row.islr_family_loads ?? undefined,
    excludedIncomeIds: row.islr_excluded_income_ids ?? undefined,
    excludedIncomeCategoryIds:
      row.islr_excluded_income_category_ids ?? undefined,
  });
}

export async function fetchTaxSettings(userId: string): Promise<TaxSettings> {
  const supabase = createClient();
  const { data, error } = await supabase
    .from(TABLE)
    .select(SELECT_COLUMNS)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    throw new Error(`Could not load tax settings: ${error.message}`);
  }

  const row = data as TaxSettingsRow | null;
  return {
    igtfAccountIds: row?.igtf_account_ids ?? null,
    islr: toIslrSettings(row),
  };
}

export async function saveIgtfAccountIds(
  userId: string,
  accountIds: readonly string[]
): Promise<void> {
  const supabase = createClient();
  const { error } = await supabase.from(TABLE).upsert(
    {
      user_id: userId,
      igtf_account_ids: [...accountIds],
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id' }
  );

  if (error) {
    throw new Error(`Could not save tax settings: ${error.message}`);
  }
}

/**
 * Save the ISLR settings.
 *
 * `tax_settings` is one row per user. On the first insert the columns that are
 * not part of the payload take their defaults, which would turn "the user never
 * chose which accounts count for IGTF" into "the user chose none" and empty the
 * IGTF estimate. The caller therefore passes the IGTF selection it is showing
 * (`null` = leave the column alone, because the row and its choice already
 * exist).
 */
export async function saveIslrSettings(
  userId: string,
  settings: IslrSettings,
  igtfAccountIds: readonly string[] | null
): Promise<void> {
  const normalized = normalizeIslrSettings(settings);
  const payload: Record<string, unknown> = {
    user_id: userId,
    islr_ut_value_minor: normalized.utValueMinor,
    islr_deduction_mode: normalized.deductionMode,
    islr_detailed_deductions: normalized.detailedDeductions,
    islr_family_loads: normalized.familyLoads,
    islr_excluded_income_ids: [...normalized.excludedIncomeIds],
    islr_excluded_income_category_ids: [
      ...normalized.excludedIncomeCategoryIds,
    ],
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
    throw new Error(`Could not save the ISLR settings: ${error.message}`);
  }
}
