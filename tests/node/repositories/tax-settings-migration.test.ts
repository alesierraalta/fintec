import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Migration coverage for the «Impuestos» section (#160).
 *
 * The IGTF estimate counts only the non-VES accounts the user chooses, so that
 * choice is a user setting. `public.tax_settings` is the only place it is
 * stored, and it must be unreachable for any other user: one row per owner,
 * RLS enabled, and every policy gated by `auth.uid() = user_id`. Each assertion
 * below names the regression it catches — a missing owner key, RLS left off, a
 * policy widened beyond the row owner, or a DELETE path for account owners.
 */

const MIGRATION_PATH = join(
  process.cwd(),
  'supabase/migrations/20261211130000_tax_settings.sql'
);

/**
 * The ISLR calculator (#161) extends the same owner-scoped row with its own
 * settings: the UT value, the desgravamen mode and items, the family loads and
 * the excluded incomes. It must add columns only — the owner-only policies of
 * the sibling migration are what keep those columns private.
 */
const ISLR_MIGRATION_PATH = join(
  process.cwd(),
  'supabase/migrations/20261212120000_tax_settings_islr.sql'
);

/**
 * The deadline reminders (#162) add the reminder settings to the same row and
 * need one durable claim per sent reminder. The claim's primary key is the
 * dedupe rule: without it the daily cron could notify the same deadline twice.
 */
const REMINDERS_MIGRATION_PATH = join(
  process.cwd(),
  'supabase/migrations/20261213120000_tax_reminders.sql'
);

function readMigration(): string {
  return readFileSync(MIGRATION_PATH, 'utf8');
}

function readIslrMigration(): string {
  return readFileSync(ISLR_MIGRATION_PATH, 'utf8');
}

function readRemindersMigration(): string {
  return readFileSync(REMINDERS_MIGRATION_PATH, 'utf8');
}

interface PolicyBlock {
  name: string;
  operation: string;
  sql: string;
}

function readPolicies(migration: string): PolicyBlock[] {
  const pattern =
    /CREATE POLICY\s+([A-Za-z0-9_]+)\s+ON\s+public\.tax_settings\s+FOR\s+(SELECT|INSERT|UPDATE|DELETE)([^;]*);/gi;

  return [...migration.matchAll(pattern)].map((match) => ({
    name: match[1],
    operation: match[2].toUpperCase(),
    sql: match[0],
  }));
}

describe('tax settings migration', () => {
  it('creates one owner-scoped settings row per user', () => {
    const migration = readMigration();

    expect(migration).toContain(
      'CREATE TABLE IF NOT EXISTS public.tax_settings'
    );
    // One row per user, tied to the auth identity and removed with it.
    expect(migration).toContain(
      'user_id uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE'
    );
    // The persisted choice: the non-VES accounts that count for IGTF.
    expect(migration).toContain(
      "igtf_account_ids uuid[] NOT NULL DEFAULT '{}'::uuid[]"
    );
  });

  it('enables row level security on the table', () => {
    const migration = readMigration();

    expect(migration).toContain(
      'ALTER TABLE public.tax_settings ENABLE ROW LEVEL SECURITY'
    );
  });

  it('restricts select, insert and update to the row owner', () => {
    const policies = readPolicies(readMigration());

    expect(policies.map((policy) => policy.operation).sort()).toEqual([
      'INSERT',
      'SELECT',
      'UPDATE',
    ]);

    for (const policy of policies) {
      expect(policy.sql).toContain('auth.uid() = user_id');
    }

    const select = policies.find((policy) => policy.operation === 'SELECT');
    const insert = policies.find((policy) => policy.operation === 'INSERT');
    const update = policies.find((policy) => policy.operation === 'UPDATE');

    expect(select?.sql).toMatch(/USING \(auth\.uid\(\) = user_id\)/);
    expect(insert?.sql).toMatch(/WITH CHECK \(auth\.uid\(\) = user_id\)/);
    // UPDATE must gate both the visible rows and the written row, otherwise a
    // foreign row could be overwritten into the caller's own user_id.
    expect(update?.sql).toMatch(/USING \(auth\.uid\(\) = user_id\)/);
    expect(update?.sql).toMatch(/WITH CHECK \(auth\.uid\(\) = user_id\)/);
  });

  it('grants no delete path on the settings row', () => {
    const migration = readMigration();

    expect(
      readPolicies(migration).map((policy) => policy.operation)
    ).not.toContain('DELETE');
    expect(migration).not.toMatch(/FOR\s+DELETE/i);
  });

  it('keeps the owner check identical on every policy predicate', () => {
    const migration = readMigration();
    const predicates = [
      ...migration.matchAll(
        /(?:USING|WITH CHECK)\s*\(((?:[^()]|\([^()]*\))*)\)/g
      ),
    ].map((match) => match[1].trim());

    expect(predicates.length).toBeGreaterThanOrEqual(4);
    expect([...new Set(predicates)]).toEqual(['auth.uid() = user_id']);
  });
});

describe('tax settings ISLR migration', () => {
  it('adds the ISLR calculator settings to the owner-scoped row', () => {
    const migration = readIslrMigration();

    expect(migration).toContain('ALTER TABLE public.tax_settings');
    expect(migration).toMatch(
      /ADD COLUMN IF NOT EXISTS islr_ut_value_minor bigint NOT NULL DEFAULT 4300/
    );
    expect(migration).toMatch(
      /ADD COLUMN IF NOT EXISTS islr_deduction_mode text NOT NULL DEFAULT 'unico'/
    );
    expect(migration).toMatch(
      /ADD COLUMN IF NOT EXISTS islr_detailed_deductions jsonb NOT NULL DEFAULT '\{\}'::jsonb/
    );
    expect(migration).toMatch(
      /ADD COLUMN IF NOT EXISTS islr_family_loads smallint NOT NULL DEFAULT 0/
    );
    expect(migration).toMatch(
      /ADD COLUMN IF NOT EXISTS islr_excluded_income_ids uuid\[\] NOT NULL DEFAULT '\{\}'::uuid\[\]/
    );
    expect(migration).toMatch(
      /ADD COLUMN IF NOT EXISTS islr_excluded_income_category_ids uuid\[\] NOT NULL DEFAULT '\{\}'::uuid\[\]/
    );
  });

  it('rejects a deduction mode the calculator cannot read', () => {
    expect(readIslrMigration()).toContain(
      "CHECK (islr_deduction_mode IN ('unico', 'detallado'))"
    );
  });

  it('rejects invalid family loads and a non-positive UT value', () => {
    const migration = readIslrMigration();

    expect(migration).toContain('CHECK (islr_family_loads >= 0)');
    expect(migration).toContain('CHECK (islr_ut_value_minor > 0)');
  });

  it('leaves the IGTF choice NULL until the user makes one', () => {
    const migration = readIslrMigration();

    // NULL is the implicit default; an ISLR-only save must not insert '{}'.
    expect(migration).toContain('ALTER COLUMN igtf_account_ids DROP NOT NULL');
    expect(migration).toContain(
      'ALTER COLUMN igtf_account_ids SET DEFAULT NULL'
    );
  });

  it('creates no policy: the columns inherit owner-only access', () => {
    const islrMigration = readIslrMigration();

    // A new policy here could widen access beyond the row owner; the sibling
    // migration already grants exactly the owner SELECT/INSERT/UPDATE.
    expect(islrMigration).not.toMatch(/CREATE POLICY/i);
    expect(islrMigration).not.toMatch(/FOR\s+(SELECT|INSERT|UPDATE|DELETE)/i);
    expect(readMigration()).toMatch(
      /ALTER TABLE public\.tax_settings ENABLE ROW LEVEL SECURITY/
    );
  });
});

describe('tax reminders migration', () => {
  it('adds the reminder settings to the owner-scoped row', () => {
    const migration = readRemindersMigration();

    expect(migration).toMatch(
      /ADD COLUMN IF NOT EXISTS reminder_lead_days smallint NOT NULL DEFAULT 15/
    );
    expect(migration).toMatch(
      /ADD COLUMN IF NOT EXISTS custom_deadlines jsonb NOT NULL DEFAULT '\[\]'::jsonb/
    );
    expect(migration).toMatch(
      /ADD COLUMN IF NOT EXISTS declared_years integer\[\] NOT NULL DEFAULT '\{\}'::integer\[\]/
    );
  });

  it('rejects a lead window and a deadline list the UI cannot render', () => {
    const migration = readRemindersMigration();

    expect(migration).toContain('CHECK (reminder_lead_days BETWEEN 1 AND 90)');
    expect(migration).toContain(
      "CHECK (jsonb_typeof(custom_deadlines) = 'array')"
    );
  });

  it('caps the deadline list a user can store', () => {
    expect(readRemindersMigration()).toContain(
      'CHECK (jsonb_array_length(custom_deadlines) <= 20)'
    );
  });

  it('sends the claim and the notification in one service-role transaction', () => {
    const migration = readRemindersMigration();

    expect(migration).toContain(
      'CREATE OR REPLACE FUNCTION public.send_tax_reminder('
    );
    expect(migration).toMatch(
      /LANGUAGE plpgsql\s+SECURITY DEFINER\s+SET search_path = ''/
    );
    // Claim and notification share one transaction: a reminder already sent
    // returns false and writes nothing.
    expect(migration).toContain('ON CONFLICT');
    expect(migration).toContain('RETURN false');
    expect(migration).toMatch(
      /REVOKE ALL ON FUNCTION public\.send_tax_reminder\([^)]*\) FROM PUBLIC, anon, authenticated;/
    );
    expect(migration).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.send_tax_reminder\([^)]*\) TO service_role;/
    );
  });

  it('never writes the IGTF selection from the reminder save', () => {
    const source = readFileSync(
      join(process.cwd(), 'lib/taxes/reminders/persistence.ts'),
      'utf8'
    );

    expect(source).not.toContain('igtf_account_ids');
  });

  it('enforces one reminder claim per user and deadline', () => {
    const migration = readRemindersMigration();

    expect(migration).toContain(
      'CREATE TABLE IF NOT EXISTS public.tax_reminder_log'
    );
    expect(migration).toContain(
      'CONSTRAINT tax_reminder_log_pkey PRIMARY KEY (user_id, deadline_key)'
    );
    // A key without its owner would collide across users.
    expect(migration).toContain('deadline_key text NOT NULL');
    expect(migration).toContain(
      'user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE'
    );
  });

  it('lets no session read the reminder log', () => {
    const migration = readRemindersMigration();

    expect(migration).toContain(
      'ALTER TABLE public.tax_reminder_log ENABLE ROW LEVEL SECURITY'
    );
    // Service-role only: any policy here would expose the log to the caller it
    // names, and nothing outside the cron reads it.
    expect(migration).not.toMatch(/CREATE POLICY/i);
  });

  it('widens no policy on the settings row', () => {
    expect(readRemindersMigration()).not.toMatch(/CREATE POLICY/i);
    expect(readMigration()).toMatch(
      /ALTER TABLE public\.tax_settings ENABLE ROW LEVEL SECURITY/
    );
  });
});
