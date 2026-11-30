-- Gmail channel into the capture inbox (T6, #151; specs S2 and S6).
--
-- One connection per user. The channel is read-only on purpose:
--   * `gmail.readonly` is the only scope requested, so FinTec can never send,
--     delete or label anything on the user's behalf;
--   * a Gmail attachment becomes a `capture_inbox` row with pending items, and
--     the user still confirms every movement inside the app (spec S2a / L5).
--
-- ENCRYPTION AT REST
-- ------------------
-- The OAuth refresh token is the only long-lived secret this feature holds. It
-- is NEVER stored in clear:
--   * `lib/api/gmail/crypto.ts` encrypts it with AES-256-GCM using a 32-byte
--     server-side key read from the `GMAIL_TOKEN_ENCRYPTION_KEY` environment
--     variable (base64 or 64-char hex). The key never enters the database.
--   * The stored value is the self-describing envelope
--     `v1.<base64 iv>.<base64 auth tag>.<base64 ciphertext>`, with a fresh
--     12-byte IV per encryption, so equal tokens never share a ciphertext.
--   * The CHECK below rejects anything that is not that envelope, which makes
--     "store the raw token" impossible without a schema change.
--   * Losing the key therefore loses the ability to decrypt: rotating the key
--     means the user reconnects Gmail. That is the intended trade-off.
--
-- IDEMPOTENCY
-- -----------
-- Gmail may replay the same message (cron retries, overlapping history windows).
-- `gmail_processed_messages` claims a message id before any capture is created,
-- keyed by `(user_id, message_id)`, so one email can never produce two captures
-- (spec S2b in spirit: an outside channel never duplicates a movement).
BEGIN;

-- ---------------------------------------------------------------------------
-- Connections.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.gmail_credentials (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id               uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  email                 text NOT NULL CHECK (position('@' in email) > 1),
  -- AES-256-GCM envelope produced by lib/api/gmail/crypto.ts. The plaintext
  -- refresh token exists only inside the process, never in this table.
  refresh_token_encrypted text NOT NULL,
  -- Gmail label the watcher reads. Defaults to the label the user is asked to
  -- create; it is a plain text label, never an id, so it survives re-creation.
  label                 text NOT NULL DEFAULT 'FinTec' CHECK (length(btrim(label)) BETWEEN 1 AND 100),
  -- Incremental sync cursor (Gmail history id) and the last successful run.
  last_history_id       text,
  last_synced_at        timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT gmail_credentials_token_envelope
    CHECK (refresh_token_encrypted LIKE 'v1.%')
);

-- The cron orders connected users by last activity to spread Gmail quota.
CREATE INDEX IF NOT EXISTS idx_gmail_credentials_last_synced
  ON public.gmail_credentials (last_synced_at NULLS FIRST);

ALTER TABLE public.gmail_credentials ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own gmail connection" ON public.gmail_credentials;
DROP POLICY IF EXISTS "Users can insert own gmail connection" ON public.gmail_credentials;
DROP POLICY IF EXISTS "Users can update own gmail connection" ON public.gmail_credentials;
DROP POLICY IF EXISTS "Users can delete own gmail connection" ON public.gmail_credentials;

CREATE POLICY "Users can view own gmail connection"
  ON public.gmail_credentials FOR SELECT
  USING ((select auth.uid()) = user_id);

CREATE POLICY "Users can insert own gmail connection"
  ON public.gmail_credentials FOR INSERT
  WITH CHECK ((select auth.uid()) = user_id);

CREATE POLICY "Users can update own gmail connection"
  ON public.gmail_credentials FOR UPDATE
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id);

CREATE POLICY "Users can delete own gmail connection"
  ON public.gmail_credentials FOR DELETE
  USING ((select auth.uid()) = user_id);

-- Column-level privileges for the browser role: the owner may see the
-- connection, rename the label and disconnect, but the ciphertext column is
-- deliberately NOT in the SELECT list, so a session client can never read the
-- token blob even with the owner policy satisfied. Connecting Gmail (which is
-- the only step that writes the ciphertext) runs server-side with the service
-- role, see the header of lib/api/gmail/index.ts.
GRANT SELECT (id, user_id, email, label, last_history_id, last_synced_at, created_at, updated_at)
  ON TABLE public.gmail_credentials TO authenticated;
GRANT UPDATE (label) ON TABLE public.gmail_credentials TO authenticated;
GRANT DELETE ON TABLE public.gmail_credentials TO authenticated;
GRANT ALL ON TABLE public.gmail_credentials TO service_role;

-- ---------------------------------------------------------------------------
-- Processed messages: the idempotency ledger of the channel.
--
-- The row is claimed (INSERT, unique on user+message) BEFORE the capture is
-- created. A duplicate message therefore resolves to a primary-key conflict and
-- is skipped. `capture_id` is the first capture produced by the message and is
-- kept for audit; it is nullable because a message may legitimately carry no
-- usable attachment.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.gmail_processed_messages (
  user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  message_id   text NOT NULL CHECK (length(btrim(message_id)) BETWEEN 1 AND 200),
  capture_id   uuid REFERENCES public.capture_inbox(id) ON DELETE SET NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (user_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_gmail_processed_messages_user
  ON public.gmail_processed_messages (user_id, processed_at DESC);

CREATE INDEX IF NOT EXISTS idx_gmail_processed_messages_capture
  ON public.gmail_processed_messages (capture_id);

ALTER TABLE public.gmail_processed_messages ENABLE ROW LEVEL SECURITY;

-- No policy for anon/authenticated and no grant either: this ledger is written
-- and read exclusively by the cron through the service role, always with an
-- explicit `user_id`. Exposing it to a session would let a client forge claims
-- and silently suppress a user's future captures.
GRANT ALL ON TABLE public.gmail_processed_messages TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
