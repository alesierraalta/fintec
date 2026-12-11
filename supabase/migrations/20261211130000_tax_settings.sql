-- Per-user settings for the «Impuestos» section (#160).
--
-- The IGTF estimate counts only the non-VES accounts the user chooses: payments
-- abroad (foreign subscriptions, for example) are usually not subject to IGTF.
-- There is no existing per-user preferences table, and creating one table for
-- this single persisted choice keeps the row owner-scoped instead of widening
-- an unrelated table.

BEGIN;

CREATE TABLE IF NOT EXISTS public.tax_settings (
  user_id uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
  -- Non-VES account ids that count for the IGTF estimate. An empty array is a
  -- deliberate "none selected" choice; a missing row means "never chosen".
  igtf_account_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.tax_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tax_settings_select_own ON public.tax_settings;
CREATE POLICY tax_settings_select_own
  ON public.tax_settings
  FOR SELECT
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS tax_settings_insert_own ON public.tax_settings;
CREATE POLICY tax_settings_insert_own
  ON public.tax_settings
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS tax_settings_update_own ON public.tax_settings;
CREATE POLICY tax_settings_update_own
  ON public.tax_settings
  FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- No DELETE policy: the row is replaced in place by the settings screen.
-- Account ids are not validated against public.accounts here because the row is
-- only readable by its owner and the client intersects the stored ids with that
-- owner's accounts before using them, so a tampered array cannot reach another
-- user's data.

COMMIT;
