-- Deadline reminders for the «Impuestos» section (#162).
--
-- Two things are needed on top of `public.tax_settings`:
--
--   1. the reminder settings the user chooses (how many days ahead, the dates
--      they configure by hand, and the fiscal years whose return they already
--      filed), and
--   2. a durable claim per reminder, so the daily cron can never send the same
--      reminder twice for the same deadline and year.
--
-- The settings join the existing owner-scoped row, so they inherit the
-- owner-only SELECT/INSERT/UPDATE policies of 20261211130000_tax_settings.sql;
-- no new policy is created here. The claim log is written only by the cron with
-- the service role, so it gets RLS enabled and no policy at all: nothing can
-- read it but the service role.

BEGIN;

ALTER TABLE public.tax_settings
  -- Días de anticipación con los que se envía el recordatorio. Tope de un
  -- trimestre: es el horizonte que la página puede anunciar con sentido.
  ADD COLUMN IF NOT EXISTS reminder_lead_days smallint NOT NULL DEFAULT 15,
  -- Fechas que el usuario configura a mano: [{ id, label, date }, ...].
  -- Se validan al leerlas (lib/taxes/reminders.ts); aquí solo se fija la forma.
  ADD COLUMN IF NOT EXISTS custom_deadlines jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Años fiscales cuya declaración el usuario ya presentó: sus recordatorios
  -- quedan resueltos.
  ADD COLUMN IF NOT EXISTS declared_years integer[] NOT NULL DEFAULT '{}'::integer[];

-- Constraints are dropped first so the migration can be re-applied.
ALTER TABLE public.tax_settings
  DROP CONSTRAINT IF EXISTS tax_settings_reminder_lead_days_check;
ALTER TABLE public.tax_settings
  ADD CONSTRAINT tax_settings_reminder_lead_days_check
  CHECK (reminder_lead_days BETWEEN 1 AND 90);

ALTER TABLE public.tax_settings
  DROP CONSTRAINT IF EXISTS tax_settings_custom_deadlines_check;
ALTER TABLE public.tax_settings
  ADD CONSTRAINT tax_settings_custom_deadlines_check
  CHECK (jsonb_typeof(custom_deadlines) = 'array');

COMMENT ON COLUMN public.tax_settings.reminder_lead_days IS
  'Dias de anticipacion del recordatorio de vencimientos fiscales (1 a 90).';
COMMENT ON COLUMN public.tax_settings.custom_deadlines IS
  'Vencimientos configurados por el usuario como [{ id, label, date }].';
COMMENT ON COLUMN public.tax_settings.declared_years IS
  'Anios fiscales ya declarados: sus recordatorios quedan resueltos.';

-- One row per (owner, deadline). PRIMARY KEY is the dedupe rule itself: the
-- cron claims a reminder with an ON CONFLICT DO NOTHING upsert on this pair, so
-- two runs — even concurrent ones — cannot both create a notification for the
-- same deadline and year.
CREATE TABLE IF NOT EXISTS public.tax_reminder_log (
  user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  -- Stable key built by lib/taxes/reminders.ts, e.g. 'islr-annual:2026' or
  -- 'custom:<id>:<date>'.
  deadline_key text NOT NULL,
  fiscal_year smallint NOT NULL,
  due_date date NOT NULL,
  sent_on date NOT NULL DEFAULT current_date,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tax_reminder_log_pkey PRIMARY KEY (user_id, deadline_key)
);

ALTER TABLE public.tax_reminder_log ENABLE ROW LEVEL SECURITY;

-- No policy on purpose: only the service role (the CRON_SECRET-protected
-- reminder job) writes and reads this log. Enabling RLS without a policy keeps
-- every anon/authenticated session out of it.

COMMENT ON TABLE public.tax_reminder_log IS
  'Recordatorios de vencimientos fiscales ya enviados (clave unica por usuario y vencimiento).';

COMMIT;
