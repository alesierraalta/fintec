-- Expenses the user always has to pay but that have no date (#168).
--
-- `recurring_transactions` needs a next execution date and creates movements on
-- its own. These entries do neither: they only describe the expense and how to
-- recognize its payments among the movements that already exist.

BEGIN;

CREATE TABLE IF NOT EXISTS public.fixed_expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (btrim(name) <> ''),
  -- `occasional` = every few months; it never counts in the expected totals.
  cadence text NOT NULL CHECK (cadence IN ('monthly', 'yearly', 'occasional')),
  -- Approximate amount per payment period, in the user's base currency.
  amount_base_minor bigint NOT NULL CHECK (amount_base_minor > 0),
  -- A movement is a payment when it satisfies every matcher that is set.
  category_id uuid REFERENCES public.categories (id) ON DELETE SET NULL,
  match_texts text[] NOT NULL DEFAULT '{}'::text[],
  note text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS fixed_expenses_user_name_unique
  ON public.fixed_expenses (user_id, lower(name));

-- No policies on purpose: only the service role behind `/api/v1` reads and
-- writes this table, always with the token owner's explicit `user_id`.
ALTER TABLE public.fixed_expenses ENABLE ROW LEVEL SECURITY;

COMMIT;
