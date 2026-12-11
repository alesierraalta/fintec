'use client';

// Persistence for the tax section's per-user choice of which non-VES accounts
// count for the IGTF estimate (#160). The row is owner-scoped by RLS
// (`tax_settings`), so the browser client can read and write it directly.

import { createClient } from '@/lib/supabase/client';

const TABLE = 'tax_settings';

export interface TaxSettings {
  /** `null` means the user never saved a choice (every account counts). */
  igtfAccountIds: string[] | null;
}

export async function fetchTaxSettings(userId: string): Promise<TaxSettings> {
  const supabase = createClient();
  const { data, error } = await supabase
    .from(TABLE)
    .select('igtf_account_ids')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    throw new Error(`Could not load tax settings: ${error.message}`);
  }

  const row = data as { igtf_account_ids?: string[] | null } | null;
  return { igtfAccountIds: row?.igtf_account_ids ?? null };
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
