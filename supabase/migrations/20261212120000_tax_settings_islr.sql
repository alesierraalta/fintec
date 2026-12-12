-- ISLR calculator settings for the «Impuestos» section (#161).
--
-- The annual ISLR estimate of a resident individual depends on choices only
-- the user can make: the value of the UT (the law fixes every threshold in UT
-- but not the bolívar value of the UT, nor which year's UT a return must use),
-- the desgravamen mode, the detailed desgravámenes, the family loads, and which
-- incomes count. They live in the same per-user row as the IGTF choice because
-- `public.tax_settings` is already one row per owner with owner-only RLS.
--
-- No new policy is needed: the row is created and read by its owner and every
-- INSERT/UPDATE/SELECT there is already gated by `auth.uid() = user_id` in
-- 20261211130000_tax_settings.sql. A new column cannot be read from another
-- user's row because the row itself is not visible to them.

BEGIN;

ALTER TABLE public.tax_settings
  -- Valor de la UT en céntimos de bolívar. Default: Bs 43,00
  -- (Providencia SNAT/2025/000048, Gaceta Oficial N° 43.140 del 02/06/2025).
  -- Editable because neither the value nor the applicable year is fixed by law.
  ADD COLUMN IF NOT EXISTS islr_ut_value_minor bigint NOT NULL DEFAULT 4300,
  -- 'unico' (774 UT, Art. 61) or 'detallado' (Art. 60 items).
  ADD COLUMN IF NOT EXISTS islr_deduction_mode text NOT NULL DEFAULT 'unico',
  -- Art. 60 desgravámenes detallados, as integer bolívar minor units per item.
  ADD COLUMN IF NOT EXISTS islr_detailed_deductions jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Art. 62 family loads (spouse, resident ascendant or descendant).
  ADD COLUMN IF NOT EXISTS islr_family_loads smallint NOT NULL DEFAULT 0,
  -- Incomes the user excluded from the estimate, one by one or by category.
  ADD COLUMN IF NOT EXISTS islr_excluded_income_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  ADD COLUMN IF NOT EXISTS islr_excluded_income_category_ids uuid[] NOT NULL DEFAULT '{}'::uuid[];

-- The IGTF choice becomes nullable. NULL means "the user never chose", the
-- documented implicit default (every non-VES account counts, including the ones
-- added later); without it an ISLR-only save inserts the NOT NULL default '{}'
-- and silently empties the IGTF estimate. An explicit '{}' stays explicit.
ALTER TABLE public.tax_settings
  ALTER COLUMN igtf_account_ids DROP NOT NULL,
  ALTER COLUMN igtf_account_ids SET DEFAULT NULL;

-- Constraints are dropped first so the migration can be re-applied.
ALTER TABLE public.tax_settings
  DROP CONSTRAINT IF EXISTS tax_settings_islr_deduction_mode_check;
ALTER TABLE public.tax_settings
  ADD CONSTRAINT tax_settings_islr_deduction_mode_check
  CHECK (islr_deduction_mode IN ('unico', 'detallado'));

ALTER TABLE public.tax_settings
  DROP CONSTRAINT IF EXISTS tax_settings_islr_family_loads_check;
ALTER TABLE public.tax_settings
  ADD CONSTRAINT tax_settings_islr_family_loads_check
  CHECK (islr_family_loads >= 0);

-- A zero or negative UT would divide by zero in every threshold.
ALTER TABLE public.tax_settings
  DROP CONSTRAINT IF EXISTS tax_settings_islr_ut_value_check;
ALTER TABLE public.tax_settings
  ADD CONSTRAINT tax_settings_islr_ut_value_check
  CHECK (islr_ut_value_minor > 0);

COMMENT ON COLUMN public.tax_settings.islr_ut_value_minor IS
  'Valor de la UT en centimos de bolivar usado por la calculadora de ISLR (editable: la ley no fija el valor ni el ejercicio al que corresponde).';

COMMIT;
