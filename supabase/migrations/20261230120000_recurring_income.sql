-- Recurring income next to the fixed expenses (#171).
--
-- An income is paid once a month inside a window of days instead of on a date.
-- A window that crosses the end of the month (30 -> 5) closes the month it
-- starts in, so a payment on the 2nd belongs to the month before.

BEGIN;

ALTER TABLE public.fixed_expenses
  ADD COLUMN IF NOT EXISTS direction text NOT NULL DEFAULT 'expense'
    CHECK (direction IN ('expense', 'income')),
  ADD COLUMN IF NOT EXISTS pay_from_day smallint
    CHECK (pay_from_day BETWEEN 1 AND 31),
  ADD COLUMN IF NOT EXISTS pay_to_day smallint
    CHECK (pay_to_day BETWEEN 1 AND 31);

ALTER TABLE public.fixed_expenses
  DROP CONSTRAINT IF EXISTS fixed_expenses_pay_window_complete;
ALTER TABLE public.fixed_expenses
  ADD CONSTRAINT fixed_expenses_pay_window_complete
    CHECK ((pay_from_day IS NULL) = (pay_to_day IS NULL));

COMMIT;
