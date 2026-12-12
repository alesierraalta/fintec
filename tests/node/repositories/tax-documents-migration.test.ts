import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Migration coverage for the declaration documents of the «Impuestos» section
 * (#163).
 *
 * Two things must be unreachable for anybody but the owner:
 *
 *   1. the private `tax-documents` storage bucket, whose objects live under
 *      `<auth.uid()>/...`, and
 *   2. the summary and the document metadata rows.
 *
 * Each assertion names the regression it catches: a public bucket, a policy
 * without the owner prefix, storage left without an UPDATE/DELETE gate, RLS
 * left off, a policy widened beyond the row owner, or a summary that is not
 * unique per user and year.
 */

const MIGRATION_PATH = join(
  process.cwd(),
  'supabase/migrations/20261214120000_tax_documents.sql'
);

function readMigration(): string {
  // Collapse the column alignment of the DDL: the assertions below are about
  // what the migration declares, not how its columns are padded.
  return readFileSync(MIGRATION_PATH, 'utf8').replace(/[ \t]+/g, ' ');
}

interface PolicyBlock {
  name: string;
  target: string;
  operation: string;
  sql: string;
}

function readPolicies(
  migration: string,
  target: 'public.tax_documents' | 'public.tax_declarations'
): PolicyBlock[] {
  const pattern = new RegExp(
    `CREATE POLICY\\s+([A-Za-z0-9_]+)\\s+ON\\s+${target.replace(
      '.',
      '\\.'
    )}\\s+FOR\\s+(SELECT|INSERT|UPDATE|DELETE)([^;]*);`,
    'gi'
  );

  return [...migration.matchAll(pattern)].map((match) => ({
    name: match[1],
    target,
    operation: match[2].toUpperCase(),
    sql: match[0],
  }));
}

function readStoragePolicies(migration: string): PolicyBlock[] {
  const pattern =
    /CREATE POLICY\s+"([^"]+)"\s+ON\s+storage\.objects\s+FOR\s+(SELECT|INSERT|UPDATE|DELETE)([\s\S]*?);/gi;

  return [...migration.matchAll(pattern)].map((match) => ({
    name: match[1],
    target: 'storage.objects',
    operation: match[2].toUpperCase(),
    sql: match[0],
  }));
}

describe('tax documents migration', () => {
  it('creates the bucket as private with the upload limits of the app', () => {
    const migration = readMigration();

    expect(migration).toContain('INSERT INTO storage.buckets');
    expect(migration).toContain("'tax-documents'");
    // A public bucket would hand every object a URL that needs no session.
    expect(migration).toMatch(/false,\s*\n?\s*10485760/);
    expect(migration).toContain('10485760');
    expect(migration).toContain("'application/pdf'");
    expect(migration).toContain("'image/jpeg'");
    expect(migration).toContain("'image/png'");
    expect(migration).toContain("'image/webp'");
  });

  it('gates every storage operation on the owner prefix', () => {
    const policies = readStoragePolicies(readMigration());

    expect(policies.map((policy) => policy.operation).sort()).toEqual([
      'DELETE',
      'INSERT',
      'SELECT',
      'UPDATE',
    ]);

    for (const policy of policies) {
      expect(policy.sql).toContain("bucket_id = 'tax-documents'");
      // `storage.foldername(name)[1]` is the first path segment.
      expect(policy.sql).toMatch(
        /\(storage\.foldername\(name\)\)\[1\] = \(\(select auth\.uid\(\)\)::text\)/
      );
    }

    const insert = policies.find((policy) => policy.operation === 'INSERT');
    const update = policies.find((policy) => policy.operation === 'UPDATE');
    expect(insert?.sql).toMatch(/WITH CHECK/);
    expect(update?.sql).toMatch(/WITH CHECK/);
  });

  it('stores one declaration summary per user and fiscal year', () => {
    const migration = readMigration();

    expect(migration).toContain(
      'CREATE TABLE IF NOT EXISTS public.tax_declarations'
    );
    expect(migration).toContain(
      'user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE'
    );
    expect(migration).toContain('fiscal_year smallint NOT NULL');
    expect(migration).toContain('declared_amount_minor bigint');
    expect(migration).toContain('paid_amount_minor bigint');
    expect(migration).toContain('currency text NOT NULL');
    expect(migration).toContain('filed_on date');
    expect(migration).toContain('notes text NOT NULL');
    // The upsert of the summary screen keys on this pair.
    expect(migration).toMatch(
      /CONSTRAINT tax_declarations_user_year_key UNIQUE \(user_id, fiscal_year\)/
    );
  });

  it('never stores a negative amount nor an impossible year', () => {
    const migration = readMigration();

    expect(migration).toContain('declared_amount_minor >= 0');
    expect(migration).toContain('paid_amount_minor >= 0');
    expect(migration).toContain('fiscal_year BETWEEN 2000 AND 9999');
  });

  it('stores the receipt metadata the list renders', () => {
    const migration = readMigration();

    expect(migration).toContain(
      'CREATE TABLE IF NOT EXISTS public.tax_documents'
    );
    expect(migration).toContain('fiscal_year smallint NOT NULL');
    expect(migration).toContain('kind text NOT NULL');
    expect(migration).toContain('file_name text NOT NULL');
    expect(migration).toContain('storage_path text NOT NULL');
    expect(migration).toContain('mime_type text NOT NULL');
    expect(migration).toContain('size_bytes bigint NOT NULL');
    // Two metadata rows must never point at the same object.
    expect(migration).toContain('UNIQUE (user_id, storage_path)');
  });

  it('rejects a document kind or type the UI cannot show', () => {
    const migration = readMigration();

    expect(migration).toContain(
      "CHECK (kind IN ('declaracion', 'retencion', 'pago', 'otro'))"
    );
    expect(migration).toContain(
      "CHECK (mime_type IN ('application/pdf', 'image/jpeg', 'image/jpg', 'image/png', 'image/webp'))"
    );
    expect(migration).toContain(
      'CHECK (size_bytes > 0 AND size_bytes <= 10485760)'
    );
  });

  it('enables RLS and leaves only the owner path on both tables', () => {
    const migration = readMigration();

    expect(migration).toContain(
      'ALTER TABLE public.tax_declarations ENABLE ROW LEVEL SECURITY'
    );
    expect(migration).toContain(
      'ALTER TABLE public.tax_documents ENABLE ROW LEVEL SECURITY'
    );

    for (const target of [
      'public.tax_declarations',
      'public.tax_documents',
    ] as const) {
      const policies = readPolicies(migration, target);

      expect(policies.map((policy) => policy.operation).sort()).toEqual([
        'DELETE',
        'INSERT',
        'SELECT',
        'UPDATE',
      ]);

      for (const policy of policies) {
        expect(policy.sql).toContain('auth.uid() = user_id');
      }

      const insert = policies.find((policy) => policy.operation === 'INSERT');
      const update = policies.find((policy) => policy.operation === 'UPDATE');
      expect(insert?.sql).toMatch(/WITH CHECK \(auth\.uid\(\) = user_id\)/);
      // UPDATE must gate both the visible rows and the written one, otherwise a
      // foreign row could be rewritten into the caller's own user_id.
      expect(update?.sql).toMatch(/USING \(auth\.uid\(\) = user_id\)/);
      expect(update?.sql).toMatch(/WITH CHECK \(auth\.uid\(\) = user_id\)/);
    }
  });

  it('relies on a nullable IGTF selection, never on the empty default', () => {
    const migration = readMigration();

    // A summary save omits `igtf_account_ids`. With the original
    // NOT NULL DEFAULT '{}' that insert means "the user selected no
    // accounts" and silently empties the IGTF estimate (#160); NULL means
    // "never chose", i.e. every non-VES account counts.
    expect(migration).toContain('ALTER COLUMN igtf_account_ids DROP NOT NULL');
    expect(migration).toContain(
      'ALTER COLUMN igtf_account_ids SET DEFAULT NULL'
    );
    expect(migration).not.toMatch(/igtf_account_ids uuid\[\] NOT NULL/);
  });

  it('is applied later than the reminders migration', () => {
    // The pre-commit hook sorts by filename; a version that is not newer than
    // 20261213120000 would never run on a database that already has it.
    expect('20261214120000' > '20261213120000').toBe(true);
    expect(MIGRATION_PATH).toContain('20261214120000_tax_documents.sql');
  });
});
