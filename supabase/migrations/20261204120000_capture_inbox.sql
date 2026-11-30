-- Capture inbox: one durable place for everything that arrives from outside
-- the app (terminal/CLI, Gmail, phone share sheet).
--
-- Spec T5 / S2c: screenshots, audio and text share one inbox and the existing
-- extraction pipeline. Spec S2a / L5: the inbox only PROPOSES movements and
-- creates pending items; money is confirmed by the user inside the app through
-- `settle_pending_expense`, never from an external request.
BEGIN;

-- ---------------------------------------------------------------------------
-- Storage: private `captures` bucket.
--
-- 10 MiB is the image cap the in-app capture UI already enforces; audio is
-- stricter (4 MiB) and that remains an application rule. Objects live under
-- `<user_id>/...`, which is what the owner policies below use.
-- ---------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'captures',
  'captures',
  false,
  10485760,
  ARRAY[
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/heic',
    'image/gif',
    'audio/webm',
    'audio/mpeg',
    'audio/mp4',
    'audio/ogg',
    'audio/wav',
    'audio/x-m4a'
  ]::text[]
)
ON CONFLICT (id) DO UPDATE
SET public             = EXCLUDED.public,
    file_size_limit    = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS "Capture objects are readable by their owner" ON storage.objects;
DROP POLICY IF EXISTS "Capture objects are insertable by their owner" ON storage.objects;
DROP POLICY IF EXISTS "Capture objects are deletable by their owner" ON storage.objects;

CREATE POLICY "Capture objects are readable by their owner"
  ON storage.objects FOR SELECT
  USING (
    bucket_id = 'captures'
    AND (storage.foldername(name))[1] = ((select auth.uid())::text)
  );

CREATE POLICY "Capture objects are insertable by their owner"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'captures'
    AND (storage.foldername(name))[1] = ((select auth.uid())::text)
  );

CREATE POLICY "Capture objects are deletable by their owner"
  ON storage.objects FOR DELETE
  USING (
    bucket_id = 'captures'
    AND (storage.foldername(name))[1] = ((select auth.uid())::text)
  );

-- ---------------------------------------------------------------------------
-- Inbox table.
--
-- `extraction` keeps the full proposal plus the pending item ids, so the app
-- can render a capture exactly as it arrived even after items are settled.
-- `pending_item_id` is the first still-unsettled item (the single-movement
-- case), and it is what the confirmation screen confirms by default.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.capture_inbox (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  source          text NOT NULL,
  kind            text NOT NULL,
  storage_path    text,
  mime_type       text,
  status          text NOT NULL DEFAULT 'received',
  extraction      jsonb,
  pending_item_id uuid REFERENCES public.pending_items(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT capture_inbox_source_check
    CHECK (source IN ('terminal', 'gmail', 'share')),
  CONSTRAINT capture_inbox_kind_check
    CHECK (kind IN ('image', 'audio', 'text')),
  CONSTRAINT capture_inbox_status_check
    CHECK (status IN ('received', 'extracted', 'failed', 'confirmed')),
  -- Media must point at an object and know its type; text is inline only.
  CONSTRAINT capture_inbox_media_storage
    CHECK (
      (kind = 'text' AND storage_path IS NULL AND mime_type IS NULL)
      OR (kind <> 'text' AND storage_path IS NOT NULL AND mime_type IS NOT NULL)
    )
);

-- The inbox is always read per owner, newest first.
CREATE INDEX IF NOT EXISTS idx_capture_inbox_user_created
  ON public.capture_inbox (user_id, created_at DESC);

-- The confirmation screen filters by status ("received"/"extracted").
CREATE INDEX IF NOT EXISTS idx_capture_inbox_user_status
  ON public.capture_inbox (user_id, status);

-- FK index: settling/removing a pending item must not scan the inbox.
CREATE INDEX IF NOT EXISTS idx_capture_inbox_pending_item
  ON public.capture_inbox (pending_item_id);

ALTER TABLE public.capture_inbox ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own captures" ON public.capture_inbox;
DROP POLICY IF EXISTS "Users can insert own captures" ON public.capture_inbox;
DROP POLICY IF EXISTS "Users can update own captures" ON public.capture_inbox;
DROP POLICY IF EXISTS "Users can delete own captures" ON public.capture_inbox;

CREATE POLICY "Users can view own captures"
  ON public.capture_inbox FOR SELECT
  USING ((select auth.uid()) = user_id);

CREATE POLICY "Users can insert own captures"
  ON public.capture_inbox FOR INSERT
  WITH CHECK ((select auth.uid()) = user_id);

CREATE POLICY "Users can update own captures"
  ON public.capture_inbox FOR UPDATE
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id);

CREATE POLICY "Users can delete own captures"
  ON public.capture_inbox FOR DELETE
  USING ((select auth.uid()) = user_id);

-- The browser confirmation surface reads and marks captures confirmed. The
-- external API uses the service role (all privileges); anon gets nothing.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.capture_inbox TO authenticated;
GRANT ALL ON TABLE public.capture_inbox TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
