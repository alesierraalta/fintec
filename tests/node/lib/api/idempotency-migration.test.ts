import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Static contract check for `public.idempotency_keys` (spec T2 / S2b).
 *
 * The repo has no local Supabase in this lane, so the migration shape is
 * asserted from source (same approach as
 * tests/node/lib/api/api-tokens-migration.test.ts).
 */
const MIGRATION_PATH = join(
  process.cwd(),
  'supabase/migrations/20261202120000_idempotency_keys.sql'
);

describe('idempotency keys migration', () => {
  const migration = readFileSync(MIGRATION_PATH, 'utf8');

  it('creates idempotency_keys owned by a user', () => {
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS idempotency_keys');
    expect(migration).toContain(
      'user_id          uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE'
    );
    expect(migration).toContain('key              text NOT NULL');
    expect(migration).toContain('request_hash     text NOT NULL');
  });

  it('constrains the key format and the request digest', () => {
    expect(migration).toContain('CHECK (char_length(key) BETWEEN 8 AND 128)');
    expect(migration).toContain('CHECK (length(request_hash) = 64)');
  });

  it('carries the in_progress/completed lifecycle and the replay payload', () => {
    expect(migration).toContain('status           text NOT NULL');
    expect(migration).toContain(
      "CHECK (status IN ('in_progress', 'completed'))"
    );
    expect(migration).toContain('response_status  int');
    expect(migration).toContain('response_body    jsonb');
    expect(migration).toContain('completed_at     timestamptz');
  });

  it('only lets a completed row carry a response', () => {
    expect(migration).toContain(
      "CHECK (status <> 'completed' OR (response_status IS NOT NULL AND response_body IS NOT NULL))"
    );
  });

  it('guarantees one row per (user_id, key) with a unique index', () => {
    expect(migration).toContain('CREATE UNIQUE INDEX IF NOT EXISTS');
    expect(migration).toContain('idx_idempotency_keys_user_key');
    expect(migration).toContain('ON idempotency_keys (user_id, key)');
  });

  it('enables owner-only RLS for select, insert and update', () => {
    expect(migration).toContain(
      'ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY'
    );
    expect(migration).toContain('FOR SELECT');
    expect(migration).toContain('FOR INSERT');
    expect(migration).toContain('FOR UPDATE');
    expect(migration).toContain('(select auth.uid()) = user_id');
  });

  it('has no delete policy: a replayable key is never removed', () => {
    expect(migration).not.toContain('FOR DELETE');
  });
});
