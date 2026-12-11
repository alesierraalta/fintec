// Server-side read of the per-user tax settings for the external API (#164).
//
// The page reads the same row through the browser client
// (`lib/taxes/tax-settings.ts`), which is a client module and cannot be used in
// a route handler. This module reads it with the service client and an explicit
// `user_id`: the service role bypasses RLS, so ownership is enforced here by the
// query, never by a browser session and never by an id sent by the caller.
//
// The rules are not duplicated: the stored values are fed to the same
// `normalizeIslrSettings`, so a stored value the calculator could not use falls
// back to the same documented default in both surfaces.

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  defaultIslrSettings,
  normalizeIslrSettings,
  type IslrSettings,
} from '../islr';

const TABLE = 'tax_settings';

export interface ServerTaxSettings {
  /** `null` means the user never saved a choice (every non-VES account counts). */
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

/**
 * Loads the owner's tax settings, or the documented defaults when the user
 * never saved any. A failed read is an error, not a silent default: answering
 * with defaults would report a UT value and an account selection the user never
 * chose.
 */
export async function fetchTaxSettingsForUser(
  supabase: SupabaseClient,
  userId: string
): Promise<ServerTaxSettings> {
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
