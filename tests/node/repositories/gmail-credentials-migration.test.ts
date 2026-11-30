import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const MIGRATION_PATH = join(
  process.cwd(),
  'supabase/migrations/20261205120000_gmail_credentials.sql'
);

const sql = readFileSync(MIGRATION_PATH, 'utf8');
const normalized = sql.replace(/\s+/g, ' ').trim();

describe('gmail credentials migration contract (T6, #151)', () => {
  it('creates one gmail connection per user, unique by user_id', () => {
    expect(normalized).toContain(
      'CREATE TABLE IF NOT EXISTS public.gmail_credentials'
    );
    expect(normalized).toMatch(
      /user_id uuid NOT NULL UNIQUE REFERENCES auth\.users\(id\) ON DELETE CASCADE/i
    );
  });

  it('stores the refresh token only as an AES-256-GCM envelope, never in clear', () => {
    expect(normalized).toMatch(/refresh_token_encrypted text NOT NULL/i);
    // The column is declared, so no plaintext token column may exist.
    expect(normalized).not.toMatch(/\brefresh_token\s+(text|varchar)/i);
    expect(normalized).not.toMatch(/\baccess_token\b/i);
    // The envelope is self-describing: `v1.<iv>.<tag>.<ciphertext>`.
    expect(normalized).toContain("CHECK (refresh_token_encrypted LIKE 'v1.%')");
    expect(normalized).toContain('AES-256-GCM');
    expect(normalized).toContain('GMAIL_TOKEN_ENCRYPTION_KEY');
  });

  it('carries the label, the identifier and the incremental sync cursor', () => {
    expect(normalized).toContain("label text NOT NULL DEFAULT 'FinTec'");
    expect(normalized).toMatch(/last_synced_at timestamptz/);
    expect(normalized).toMatch(/last_history_id text/);
    expect(normalized).toMatch(
      /created_at timestamptz NOT NULL DEFAULT now\(\)/
    );
    expect(normalized).toMatch(
      /updated_at timestamptz NOT NULL DEFAULT now\(\)/
    );
    expect(normalized).toMatch(/email text NOT NULL CHECK/);
  });

  it('enables row level security and scopes every policy to the owner', () => {
    expect(normalized).toContain(
      'ALTER TABLE public.gmail_credentials ENABLE ROW LEVEL SECURITY'
    );
    expect(normalized).toContain('Users can view own gmail connection');
    expect(normalized).toContain('Users can insert own gmail connection');
    expect(normalized).toContain('Users can update own gmail connection');
    expect(normalized).toContain('Users can delete own gmail connection');
    expect(normalized).toMatch(
      /WITH CHECK \(\(select auth\.uid\(\)\) = user_id\)/
    );
  });

  it('grants the browser role every owner column EXCEPT the ciphertext', () => {
    // Column-level grant: a session client can never read the token blob even
    // with the owner policy satisfied.
    const grant = normalized.match(
      /GRANT SELECT \(([^)]*)\) ON TABLE public\.gmail_credentials TO authenticated/i
    );
    expect(grant).not.toBeNull();
    expect(grant?.[1].toLowerCase()).toContain('user_id');
    expect(grant?.[1].toLowerCase()).toContain('last_history_id');
    expect(grant?.[1].toLowerCase()).not.toContain('refresh_token_encrypted');

    // Whatever the owner is granted, the ciphertext is never part of it.
    const authenticatedGrants = [
      ...normalized.matchAll(/GRANT ([^;]*?) TO authenticated/gi),
    ].map((match) => match[1].toLowerCase());
    expect(authenticatedGrants.length).toBeGreaterThan(0);
    for (const granted of authenticatedGrants) {
      expect(granted).not.toContain('refresh_token_encrypted');
    }

    expect(normalized).toMatch(
      /GRANT ALL ON TABLE public\.gmail_credentials TO service_role/
    );
  });

  it('records processed message ids so a message can never create two captures', () => {
    expect(normalized).toContain(
      'CREATE TABLE IF NOT EXISTS public.gmail_processed_messages'
    );
    expect(normalized).toMatch(/PRIMARY KEY \(user_id, message_id\)/i);
    expect(normalized).toMatch(
      /capture_id uuid REFERENCES public\.capture_inbox\(id\) ON DELETE SET NULL/i
    );
    expect(normalized).toContain(
      'ALTER TABLE public.gmail_processed_messages ENABLE ROW LEVEL SECURITY'
    );
    // Cron-only bookkeeping: no browser role may read or forge claims.
    expect(normalized).not.toMatch(
      /ON TABLE public\.gmail_processed_messages TO authenticated/i
    );
    expect(normalized).toMatch(
      /GRANT ALL ON TABLE public\.gmail_processed_messages TO service_role/
    );
  });

  it('indexes the reads the cron actually runs', () => {
    expect(normalized).toContain('idx_gmail_processed_messages_user');
    expect(normalized).toContain('idx_gmail_processed_messages_capture');
    expect(normalized).toContain('idx_gmail_credentials_last_synced');
  });

  it('asks PostgREST to reload the schema in the same transaction', () => {
    expect(normalized).toContain("NOTIFY pgrst, 'reload schema'");
    expect(normalized).toContain('BEGIN;');
    expect(normalized).toContain('COMMIT;');
  });
});
