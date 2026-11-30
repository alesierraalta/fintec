-- Personal access tokens for external (non-browser) clients.
--
-- Raw tokens are shown exactly once at creation; only the SHA-256 hex digest
-- is stored, so a database dump never yields a usable credential. Revocation
-- is a timestamp (never a row delete) so the audit trail survives.
BEGIN;

CREATE TABLE IF NOT EXISTS api_tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  label        text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 100),
  token_hash   text NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  scopes       text[] NOT NULL DEFAULT '{read}'::text[]
                 CHECK (scopes <@ ARRAY['read', 'write', 'capture']::text[]),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);

-- Listing a user's tokens is the only owner-facing read path.
-- The token_hash uniqueness constraint already indexes bearer lookups.
CREATE INDEX IF NOT EXISTS idx_api_tokens_user_created
  ON api_tokens (user_id, created_at DESC);

ALTER TABLE api_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own api tokens" ON api_tokens;
DROP POLICY IF EXISTS "Users can insert own api tokens" ON api_tokens;
DROP POLICY IF EXISTS "Users can update own api tokens" ON api_tokens;

CREATE POLICY "Users can view own api tokens"
  ON api_tokens FOR SELECT
  USING ((select auth.uid()) = user_id);

CREATE POLICY "Users can insert own api tokens"
  ON api_tokens FOR INSERT
  WITH CHECK ((select auth.uid()) = user_id);

CREATE POLICY "Users can update own api tokens"
  ON api_tokens FOR UPDATE
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id);

-- No DELETE policy on purpose: revocation is `revoked_at`, so tokens are never
-- removed and every issuance/revocation stays auditable.

COMMIT;
