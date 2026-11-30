-- Idempotency keys for external writes.
--
-- A client outside the app (MCP/CLI, Gmail, phone) retries on timeouts and
-- dropped connections; the same request must never create a second movement.
-- The guarantee is the UNIQUE (user_id, key) index below: the first insert
-- wins the claim, every retry loses the race and replays the stored response.
--
-- Lifecycle: `in_progress` while the handler runs, `completed` with the exact
-- status and body to replay. Rows are never deleted — a replayed key is part
-- of the audit trail, so there is deliberately no DELETE policy.
BEGIN;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  key              text NOT NULL,
  request_hash     text NOT NULL,
  status           text NOT NULL DEFAULT 'in_progress',
  response_status  int,
  response_body    jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz,

  -- Same bounds the API validates: 8-128 printable characters.
  CONSTRAINT idempotency_keys_key_format
    CHECK (char_length(key) BETWEEN 8 AND 128),
  -- SHA-256 hex digest of the canonical request body.
  CONSTRAINT idempotency_keys_request_hash_format
    CHECK (length(request_hash) = 64),
  CONSTRAINT idempotency_keys_status_check
    CHECK (status IN ('in_progress', 'completed')),
  -- A replayable row must carry a replayable response.
  CONSTRAINT idempotency_keys_completed_payload
    CHECK (status <> 'completed' OR (response_status IS NOT NULL AND response_body IS NOT NULL))
);

-- The single source of truth for dedupe: not an in-memory cache, not a
-- application-level lock. Two concurrent inserts of the same pair cannot both
-- commit; the loser reads the winner's row.
CREATE UNIQUE INDEX IF NOT EXISTS idx_idempotency_keys_user_key
  ON idempotency_keys (user_id, key);

ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own idempotency keys" ON idempotency_keys;
DROP POLICY IF EXISTS "Users can insert own idempotency keys" ON idempotency_keys;
DROP POLICY IF EXISTS "Users can update own idempotency keys" ON idempotency_keys;

CREATE POLICY "Users can view own idempotency keys"
  ON idempotency_keys FOR SELECT
  USING ((select auth.uid()) = user_id);

CREATE POLICY "Users can insert own idempotency keys"
  ON idempotency_keys FOR INSERT
  WITH CHECK ((select auth.uid()) = user_id);

CREATE POLICY "Users can update own idempotency keys"
  ON idempotency_keys FOR UPDATE
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id);

-- No DELETE policy on purpose: completion is the last write a key ever sees,
-- and the row must stay readable for any later retry.

COMMIT;
