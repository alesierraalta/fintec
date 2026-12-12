-- «Guardar papeles de cada declaración» (#163).
--
-- Two things are stored per fiscal year:
--
--   1. the summary the user keeps of the declaration (declared amount, paid
--      amount, currency, filing date and notes) in `public.tax_declarations`,
--      one row per owner and year, and
--   2. the metadata of the private receipts they upload (return form,
--      withholding certificates, payment vouchers) in `public.tax_documents`.
--
-- The files themselves live in the private `tax-documents` bucket under
-- `<auth.uid()>/<fiscal_year>/...`. Both tables and the bucket are gated by
-- `auth.uid()`: no other user can read, write or delete them.
--
-- Why there is no trigger keeping `tax_settings.declared_years` in sync: that
-- flag is what the reminders (#162) read, and `tax_settings` is one row per
-- user whose `igtf_account_ids` column is nullable with no default. NULL means
-- "the user never chose": the implicit default of the IGTF estimate (#160),
-- where every non-VES account counts. The empty selection '{}' means the user
-- picked no accounts and would empty that estimate. A trigger creating the row
-- on the first filed summary would have to guess that selection, so the merge
-- of the declared year happens next to the summary write, in
-- `lib/taxes/documents/persistence.ts`, which never writes the column.

BEGIN;

-- ---------------------------------------------------------------------------
-- The summary save relies on `igtf_account_ids` being nullable: an insert
-- without it must mean "no choice yet", never "no accounts".
-- `20261212120000_tax_settings_islr.sql` already makes it so; repeating the
-- idempotent ALTER here keeps that guarantee independent of the order in which
-- both migrations are applied (#163 review R1-002).
-- ---------------------------------------------------------------------------
ALTER TABLE public.tax_settings
  ALTER COLUMN igtf_account_ids DROP NOT NULL,
  ALTER COLUMN igtf_account_ids SET DEFAULT NULL;

-- ---------------------------------------------------------------------------
-- Storage: private `tax-documents` bucket.
--
-- 10 MiB and PDF/JPG/PNG/WEBP are the caps the app already enforces for
-- payment receipts (lib/payment-orders/order-service.ts), so a tax paper is
-- accepted exactly when a payment receipt would be.
-- ---------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'tax-documents',
  'tax-documents',
  false,
  10485760,
  ARRAY[
    'application/pdf',
    'image/jpeg',
    'image/jpg',
    'image/png',
    'image/webp'
  ]::text[]
)
ON CONFLICT (id) DO UPDATE
SET public             = EXCLUDED.public,
    file_size_limit    = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS "Tax documents are readable by their owner" ON storage.objects;
DROP POLICY IF EXISTS "Tax documents are insertable by their owner" ON storage.objects;
DROP POLICY IF EXISTS "Tax documents are updatable by their owner" ON storage.objects;
DROP POLICY IF EXISTS "Tax documents are deletable by their owner" ON storage.objects;

-- The first path segment is the owner id (see `buildTaxDocumentStoragePath`):
-- `<auth.uid()>/<fiscal_year>/<stamp>-<file>`. A file dropped anywhere else is
-- refused, and no user can list or read another user's folder.
CREATE POLICY "Tax documents are readable by their owner"
  ON storage.objects FOR SELECT
  USING (
    bucket_id = 'tax-documents'
    AND (storage.foldername(name))[1] = ((select auth.uid())::text)
  );

CREATE POLICY "Tax documents are insertable by their owner"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'tax-documents'
    AND (storage.foldername(name))[1] = ((select auth.uid())::text)
  );

CREATE POLICY "Tax documents are updatable by their owner"
  ON storage.objects FOR UPDATE
  USING (
    bucket_id = 'tax-documents'
    AND (storage.foldername(name))[1] = ((select auth.uid())::text)
  )
  WITH CHECK (
    bucket_id = 'tax-documents'
    AND (storage.foldername(name))[1] = ((select auth.uid())::text)
  );

CREATE POLICY "Tax documents are deletable by their owner"
  ON storage.objects FOR DELETE
  USING (
    bucket_id = 'tax-documents'
    AND (storage.foldername(name))[1] = ((select auth.uid())::text)
  );

-- ---------------------------------------------------------------------------
-- Declaration summary: one row per owner and fiscal year.
--
-- The amounts are integer minor units of `currency`. They are nullable on
-- purpose: NULL is "the user has not recorded this amount yet", which the page
-- renders as an honest empty field instead of an invented 0,00 (S7).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tax_declarations (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id              uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  fiscal_year          smallint NOT NULL,
  declared_amount_minor bigint,
  paid_amount_minor    bigint,
  currency             text NOT NULL DEFAULT 'VES',
  filed_on             date,
  notes                text NOT NULL DEFAULT '',
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT tax_declarations_user_year_key UNIQUE (user_id, fiscal_year),
  CONSTRAINT tax_declarations_fiscal_year_check
    CHECK (fiscal_year BETWEEN 2000 AND 9999),
  CONSTRAINT tax_declarations_declared_amount_check
    CHECK (declared_amount_minor >= 0),
  CONSTRAINT tax_declarations_paid_amount_check
    CHECK (paid_amount_minor >= 0),
  CONSTRAINT tax_declarations_currency_check
    CHECK (char_length(currency) = 3)
);

ALTER TABLE public.tax_declarations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tax_declarations_select_own ON public.tax_declarations;
CREATE POLICY tax_declarations_select_own
  ON public.tax_declarations FOR SELECT
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS tax_declarations_insert_own ON public.tax_declarations;
CREATE POLICY tax_declarations_insert_own
  ON public.tax_declarations FOR INSERT
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS tax_declarations_update_own ON public.tax_declarations;
CREATE POLICY tax_declarations_update_own
  ON public.tax_declarations FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS tax_declarations_delete_own ON public.tax_declarations;
CREATE POLICY tax_declarations_delete_own
  ON public.tax_declarations FOR DELETE
  USING (auth.uid() = user_id);

COMMENT ON TABLE public.tax_declarations IS
  'Resumen por anio fiscal de la declaracion del usuario (montos en unidades menores).';

-- ---------------------------------------------------------------------------
-- Receipt metadata: one row per uploaded object.
--
-- `file_name` is what the user sees; `storage_path` is where the object really
-- lives, always under the owner prefix. `size_bytes` and `mime_type` are what
-- the bucket enforces, so the list can be rendered without touching storage.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tax_documents (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  fiscal_year  smallint NOT NULL,
  kind         text NOT NULL,
  file_name    text NOT NULL,
  storage_path text NOT NULL,
  mime_type    text NOT NULL,
  size_bytes   bigint NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT tax_documents_user_path_key UNIQUE (user_id, storage_path),
  CONSTRAINT tax_documents_fiscal_year_check
    CHECK (fiscal_year BETWEEN 2000 AND 9999),
  CONSTRAINT tax_documents_kind_check
    CHECK (kind IN ('declaracion', 'retencion', 'pago', 'otro')),
  CONSTRAINT tax_documents_mime_type_check
    CHECK (mime_type IN ('application/pdf', 'image/jpeg', 'image/jpg', 'image/png', 'image/webp')),
  CONSTRAINT tax_documents_size_check
    CHECK (size_bytes > 0 AND size_bytes <= 10485760)
);

-- The list is always read per owner and year, newest first.
CREATE INDEX IF NOT EXISTS idx_tax_documents_user_year
  ON public.tax_documents (user_id, fiscal_year, created_at DESC);

ALTER TABLE public.tax_documents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tax_documents_select_own ON public.tax_documents;
CREATE POLICY tax_documents_select_own
  ON public.tax_documents FOR SELECT
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS tax_documents_insert_own ON public.tax_documents;
CREATE POLICY tax_documents_insert_own
  ON public.tax_documents FOR INSERT
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS tax_documents_update_own ON public.tax_documents;
CREATE POLICY tax_documents_update_own
  ON public.tax_documents FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS tax_documents_delete_own ON public.tax_documents;
CREATE POLICY tax_documents_delete_own
  ON public.tax_documents FOR DELETE
  USING (auth.uid() = user_id);

COMMENT ON TABLE public.tax_documents IS
  'Metadatos de los papeles privados de cada declaracion (objetos del bucket tax-documents).';

COMMIT;
