import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * `public.fixed_expenses` (#168) is private: only the service role behind
 * `/api/v1` reads it, so RLS must be on with no policy that opens it.
 */
const sql = readFileSync(
  join(process.cwd(), 'supabase/migrations/20261229120000_fixed_expenses.sql'),
  'utf8'
);

describe('20261229120000_fixed_expenses.sql', () => {
  it('keeps the table owner-keyed and closed to browser clients', () => {
    expect(sql).toMatch(
      /user_id uuid NOT NULL REFERENCES auth\.users \(id\) ON DELETE CASCADE/
    );
    expect(sql).toMatch(
      /ALTER TABLE public\.fixed_expenses ENABLE ROW LEVEL SECURITY/
    );
    expect(sql).not.toMatch(/CREATE POLICY/);
  });

  it('allows one entry per name and never touches the ledger', () => {
    expect(sql).toMatch(/UNIQUE INDEX[\s\S]*\(user_id, lower\(name\)\)/);
    expect(sql).not.toMatch(/public\.transactions/);
  });
});

describe('20261230120000_recurring_income.sql', () => {
  const income = readFileSync(
    join(
      process.cwd(),
      'supabase/migrations/20261230120000_recurring_income.sql'
    ),
    'utf8'
  );

  it('keeps existing entries as expenses and opens no access', () => {
    expect(income).toMatch(/direction text NOT NULL DEFAULT 'expense'/);
    expect(income).not.toMatch(/CREATE POLICY|DISABLE ROW LEVEL|UPDATE /);
  });
});
