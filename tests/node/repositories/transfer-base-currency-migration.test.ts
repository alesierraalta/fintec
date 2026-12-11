import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const MIGRATIONS_DIR = join(process.cwd(), 'supabase/migrations');
// Repo-relative literals on purpose: the pre-commit Supabase hook
// (scripts/testing/supabase-hook-checks.mjs) requires a
// tests/node/**/*migration*.test.ts file to contain the full migration path.
const BASE_CURRENCY_MIGRATION =
  'supabase/migrations/20261211120000_transfer_base_currency_value.sql';
const GUARD_MIGRATION =
  'supabase/migrations/20261110120000_guard_create_transfer_exchange_rate.sql';

function readMigration(path: string): string {
  return readFileSync(join(process.cwd(), path), 'utf8');
}

/**
 * Slices a verbatim block out of the guard migration so the base-currency
 * migration can be proven to keep the statements it must not change.
 */
function extractBlock(source: string, start: string, end: string): string {
  const startIndex = source.indexOf(start);
  const endIndex = source.indexOf(end, startIndex);
  if (startIndex === -1 || endIndex === -1) {
    throw new Error(`Block not found: ${start} .. ${end}`);
  }
  return source.slice(startIndex, endIndex + end.length);
}

function backfillBlock(migration: string): string {
  const marker =
    '-- Backfill (S3): correct existing cross-currency transfer pairs.';
  const index = migration.indexOf(marker);
  if (index === -1) {
    throw new Error('Backfill block not found');
  }
  return migration.slice(index);
}

describe('create_transfer base-currency value migration (#159 S1–S3)', () => {
  const migration = readMigration(BASE_CURRENCY_MIGRATION);

  it('is the newest migration in the folder', () => {
    const versions = readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith('.sql'))
      .map((name) => name.split('_')[0])
      .sort();
    expect(versions[versions.length - 1]).toBe('20261211120000');
  });

  it('redefines the same create_transfer signatures as SECURITY DEFINER with the same grants', () => {
    expect(migration).toContain(
      'CREATE OR REPLACE FUNCTION public.create_transfer(\n' +
        '  p_user_id uuid,\n' +
        '  p_from_account_id uuid,\n' +
        '  p_to_account_id uuid,\n' +
        '  p_amount_major numeric,\n' +
        "  p_description text DEFAULT 'Transferencia'::text,\n" +
        '  p_date date DEFAULT CURRENT_DATE,\n' +
        '  p_exchange_rate numeric DEFAULT NULL,\n' +
        '  p_rate_source text DEFAULT NULL::text,\n' +
        '  p_note text DEFAULT NULL::text,\n' +
        '  p_commission_minor bigint DEFAULT NULL\n' +
        ') RETURNS json\n' +
        'LANGUAGE plpgsql SECURITY DEFINER\n' +
        "SET search_path TO 'public'"
    );

    // The legacy 9-param signature keeps delegating to the 10-param one.
    expect(migration).toContain(
      'SELECT public.create_transfer(p_user_id, p_from_account_id, p_to_account_id, p_amount_major, p_description, p_date, p_exchange_rate, p_rate_source, p_note, NULL::bigint);'
    );

    for (const signature of [
      '(uuid, uuid, uuid, numeric, text, date, numeric, text, text, bigint)',
      '(uuid, uuid, uuid, numeric, text, date, numeric, text, text)',
    ]) {
      expect(migration).toContain(
        `REVOKE ALL ON FUNCTION public.create_transfer${signature} FROM PUBLIC;`
      );
      expect(migration).toContain(
        `REVOKE ALL ON FUNCTION public.create_transfer${signature} FROM anon;`
      );
      expect(migration).toContain(
        `GRANT ALL ON FUNCTION public.create_transfer${signature} TO authenticated;`
      );
      expect(migration).toContain(
        `GRANT ALL ON FUNCTION public.create_transfer${signature} TO service_role;`
      );
      expect(migration).toContain(
        `ALTER FUNCTION public.create_transfer${signature} OWNER TO postgres;`
      );
    }

    expect(migration).toContain("SELECT pg_notify('pgrst', 'reload schema');");
  });

  it('S1: reads the user base currency and stores each leg value in it', () => {
    // The base currency is the user profile's, never a hardcoded USD.
    expect(migration).toContain(
      '    v_base_currency := COALESCE(\n' +
        '      (SELECT u.base_currency FROM public.users u WHERE u.id = p_user_id),\n' +
        "      'USD'\n" +
        '    );'
    );

    // Same currency: base value is the amount itself.
    expect(migration).toContain(
      '    v_stored_rate := 1.0;\n' +
        '    v_from_base_minor := v_from_amount_minor;\n' +
        '    v_to_base_minor := v_to_amount_minor;'
    );

    // Source leg in base currency: the other leg stores the base leg's value.
    expect(migration).toContain(
      '      v_stored_rate := v_effective_rate;\n' +
        '      v_from_base_minor := v_from_amount_minor;\n' +
        '      v_to_base_minor := v_from_amount_minor;'
    );

    // Destination leg in base currency: the source leg stores the base value.
    expect(migration).toContain(
      '      v_stored_rate := ROUND(1 / v_effective_rate, 6);\n' +
        '      v_from_base_minor := v_to_amount_minor;\n' +
        '      v_to_base_minor := v_to_amount_minor;'
    );

    // Neither leg in base currency: source value copied to the destination leg.
    expect(migration).toContain(
      '      v_stored_rate := v_effective_rate;\n' +
        '      v_from_base_minor := v_from_amount_minor;\n' +
        '      v_to_base_minor := v_from_amount_minor;'
    );

    // Both legs are written with their own base value, never the amount twice.
    expect(migration).toContain(
      "'TRANSFER_OUT', v_from_amount_minor, v_from_base_minor,"
    );
    expect(migration).toContain(
      "'TRANSFER_IN', v_to_amount_minor, v_to_base_minor,"
    );
    expect(migration).not.toContain(
      "'TRANSFER_OUT', v_from_amount_minor, v_from_amount_minor,"
    );
    expect(migration).not.toContain(
      "'TRANSFER_IN', v_to_amount_minor, v_to_amount_minor,"
    );
  });

  it('S2: stores a base-currency rate on both legs while keeping the parameter meaning', () => {
    // p_exchange_rate keeps meaning "destination units per source unit".
    expect(migration).toContain(
      '    v_to_amount_minor := (p_amount_major * v_effective_rate * POWER(10, v_to_decimals))::BIGINT;'
    );
    // ... and both legs are written with the base-relative rate.
    expect(migration).toContain(
      '    v_from_account.currency_code, \n    v_stored_rate,'
    );
    expect(migration).toContain(
      '    v_to_account.currency_code,\n    v_stored_rate,'
    );
    // Rounded half-up to the column scale, never an unbounded numeric.
    expect(migration).toContain('ROUND(1 / v_effective_rate, 6)');
  });

  it('keeps the exchange-rate guard of 20261110120000 working', () => {
    expect(migration).toContain(
      '    IF p_exchange_rate IS NULL\n' +
        "       OR p_exchange_rate::text IN ('NaN', 'Infinity', '-Infinity')\n" +
        '       OR p_exchange_rate <= 0 THEN\n' +
        "      RAISE EXCEPTION 'An exchange rate is required between % and %',\n" +
        '        v_from_account.currency_code, v_to_account.currency_code;\n' +
        '    END IF;'
    );
    expect(migration).toContain('    v_effective_rate := 1.0;');
    expect(migration).not.toContain('COALESCE(p_exchange_rate, 1.0)');
  });

  it('keeps every returned JSON key unchanged', () => {
    const guard = readMigration(GUARD_MIGRATION);
    const returnBlock = extractBlock(
      guard,
      '  RETURN json_build_object(',
      '  );\nEXCEPTION'
    );
    expect(migration).toContain(returnBlock);
  });

  it('S2 capacity: widens transactions.exchange_rate before the function and the backfill write it', () => {
    const widenIndex = migration.indexOf(
      'ALTER TABLE public.transactions\n  ALTER COLUMN exchange_rate TYPE numeric(20,8);'
    );
    expect(widenIndex).toBeGreaterThan(-1);
    // Wide enough that a strong base-currency rate cannot overflow.
    expect(migration).toContain('numeric(20,8)');
    // Before anything that writes the rate.
    expect(widenIndex).toBeLessThan(
      migration.indexOf('CREATE OR REPLACE FUNCTION public.create_transfer(')
    );
    expect(widenIndex).toBeLessThan(
      migration.indexOf(
        'CREATE OR REPLACE FUNCTION public.backfill_transfer_base_currency()'
      )
    );
  });

  it('S3: exposes the backfill as a service-role-only function that returns the legs fixed', () => {
    expect(migration).toContain(
      'CREATE OR REPLACE FUNCTION public.backfill_transfer_base_currency()\n' +
        'RETURNS bigint\n' +
        'LANGUAGE plpgsql SECURITY DEFINER\n' +
        "SET search_path TO 'public'"
    );

    expect(migration).toContain(
      'ALTER FUNCTION public.backfill_transfer_base_currency() OWNER TO postgres;'
    );
    expect(migration).toContain(
      'REVOKE ALL ON FUNCTION public.backfill_transfer_base_currency() FROM PUBLIC;'
    );
    expect(migration).toContain(
      'REVOKE ALL ON FUNCTION public.backfill_transfer_base_currency() FROM anon;'
    );
    expect(migration).toContain(
      'REVOKE ALL ON FUNCTION public.backfill_transfer_base_currency() FROM authenticated;'
    );
    expect(migration).toContain(
      'GRANT EXECUTE ON FUNCTION public.backfill_transfer_base_currency() TO service_role;'
    );
    // Never granted to a user-facing role.
    expect(migration).not.toContain(
      'GRANT EXECUTE ON FUNCTION public.backfill_transfer_base_currency() TO authenticated;'
    );

    // Called exactly once, from the migration itself.
    expect(migration).toContain(
      'SELECT public.backfill_transfer_base_currency();'
    );
    const calls = migration.match(
      /SELECT public\.backfill_transfer_base_currency\(\);/g
    );
    expect(calls).toHaveLength(1);
  });

  it('S3: backfills only cross-currency transfer pairs, from their own legs', () => {
    const backfill = backfillBlock(migration);

    // Only real transfer legs of pairs whose currencies differ.
    expect(backfill).toContain('FROM public.transfers t');
    expect(backfill).toContain(
      "      ON f.id = t.from_transaction_id AND f.type = 'TRANSFER_OUT'"
    );
    expect(backfill).toContain(
      "      ON ti.id = t.to_transaction_id AND ti.type = 'TRANSFER_IN'"
    );
    expect(backfill).toContain('WHERE f.currency_code <> ti.currency_code');
    // Never divides by an empty leg amount.
    expect(backfill).toContain('AND f.amount_minor > 0');
    expect(backfill).toContain('AND ti.amount_minor > 0');
  });

  it('S3: corrects exactly amount_base_minor and exchange_rate, and no balance', () => {
    const backfill = backfillBlock(migration);

    expect(backfill).toContain(
      '    SET amount_base_minor = l.base_minor,\n' +
        '        exchange_rate = l.stored_rate'
    );
    // The whole backfill never writes accounts (balances stay untouched).
    expect(backfill).not.toMatch(/UPDATE\s+public\.accounts/i);
    expect(backfill).not.toMatch(/\bbalance\b/);
  });

  it('S3: is idempotent — a second run recomputes identical values and updates nothing', () => {
    const backfill = backfillBlock(migration);

    // Values derive only from the pair's own integer amounts and currencies.
    expect(backfill).toContain('ROUND(1 / v.pair_rate, 6)');
    expect(backfill).toContain('ROUND(v.pair_rate, 6)');
    expect(backfill).toContain('ELSE ROUND(v.current_rate, 6)');

    // ...and every already-correct row is skipped.
    expect(backfill).toContain(
      '    WHERE tx.id = l.txn_id\n' +
        '      AND (\n' +
        '        tx.amount_base_minor IS DISTINCT FROM l.base_minor\n' +
        '        OR tx.exchange_rate IS DISTINCT FROM l.stored_rate\n' +
        '      )\n' +
        '    RETURNING tx.id'
    );
    // The returned count comes from the rows the guarded UPDATE really changed.
    expect(backfill).toContain(
      'SELECT count(*) INTO v_updated FROM fixed;\n\n  RETURN v_updated;'
    );
  });
});
