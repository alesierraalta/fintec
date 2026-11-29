import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Static contract check for the personal access token table. The repo has no
 * local Supabase in this lane, so the migration shape is asserted from source
 * (same approach as tests/node/repositories/pending-items-migration.test.ts).
 */
const MIGRATION_PATH = join(
  process.cwd(),
  'supabase/migrations/20261201120000_api_tokens.sql'
);

describe('api tokens migration', () => {
  const migration = readFileSync(MIGRATION_PATH, 'utf8');

  it('creates api_tokens with hashed tokens, scopes and revocation', () => {
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS api_tokens');
    expect(migration).toContain(
      'user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE'
    );
    expect(migration).toContain('label        text NOT NULL');
    expect(migration).toContain('token_hash   text NOT NULL UNIQUE');
    expect(migration).toContain('last_used_at timestamptz');
    expect(migration).toContain('revoked_at   timestamptz');
  });

  it('stores only the SHA-256 digest, never a raw token', () => {
    expect(migration).toContain('CHECK (length(token_hash) = 64)');
    expect(migration).not.toContain('token        text');
    expect(migration).not.toContain('raw_token');
  });

  it('defaults to read and constrains scopes to the supported subset', () => {
    expect(migration).toContain("DEFAULT '{read}'::text[]");
    expect(migration).toContain(
      "CHECK (scopes <@ ARRAY['read', 'write', 'capture']::text[])"
    );
  });

  it('indexes the owner listing path', () => {
    expect(migration).toContain('idx_api_tokens_user_created');
    expect(migration).toContain('ON api_tokens (user_id, created_at DESC)');
  });

  it('enables owner-only RLS outside the service role', () => {
    expect(migration).toContain(
      'ALTER TABLE api_tokens ENABLE ROW LEVEL SECURITY'
    );
    expect(migration).toContain('FOR SELECT');
    expect(migration).toContain('FOR INSERT');
    expect(migration).toContain('FOR UPDATE');
    expect(migration).toContain('(select auth.uid()) = user_id');
  });

  it('has no delete policy: revocation is a timestamp', () => {
    expect(migration).not.toContain('FOR DELETE');
  });
});
