import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const GUARD_MIGRATION = join(
  process.cwd(),
  'supabase/migrations/20261110120000_guard_create_transfer_exchange_rate.sql'
);

const APPLIED_MIGRATION = join(
  process.cwd(),
  'supabase/migrations/20260828120000_add_transfer_commission_and_identity.sql'
);

function readMigration(path: string): string {
  return readFileSync(path, 'utf8');
}

/**
 * Slices a verbatim block out of the applied migration so the guard migration
 * can be proven byte-compatible with the statements it must not change.
 */
function extractBlock(source: string, start: string, end: string): string {
  const startIndex = source.indexOf(start);
  const endIndex = source.indexOf(end, startIndex);
  if (startIndex === -1 || endIndex === -1) {
    throw new Error(`Block not found: ${start} .. ${end}`);
  }
  return source.slice(startIndex, endIndex + end.length);
}

describe('create_transfer exchange rate guard migration (S1a, T2)', () => {
  it('redefines the same create_transfer signatures as SECURITY DEFINER with the same grants', () => {
    const migration = readMigration(GUARD_MIGRATION);

    // Both live signatures are redefined without inventing new arities.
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
    }

    // Same PostgREST reload statement as the applied migration.
    expect(migration).toContain("SELECT pg_notify('pgrst', 'reload schema');");
  });

  it('keeps forcing rate 1 for a same-currency transfer without requiring a rate', () => {
    const migration = readMigration(GUARD_MIGRATION);

    // Identity branch comes first and needs no input rate.
    expect(migration).toContain(
      '  -- Effective rate: force 1 for same-currency identity transfers.\n' +
        '  IF v_from_account.currency_code = v_to_account.currency_code THEN\n' +
        '    v_effective_rate := 1.0;'
    );

    const identityIndex = migration.indexOf('v_effective_rate := 1.0;');
    const guardIndex = migration.indexOf(
      'An exchange rate is required between'
    );
    expect(identityIndex).toBeGreaterThan(-1);
    expect(guardIndex).toBeGreaterThan(identityIndex);
  });

  it('refuses a cross-currency transfer whose rate is NULL, naming both currencies', () => {
    const migration = readMigration(GUARD_MIGRATION);

    expect(migration).toContain(
      '    IF p_exchange_rate IS NULL\n' +
        "       OR p_exchange_rate::text IN ('NaN', 'Infinity', '-Infinity')\n" +
        '       OR p_exchange_rate <= 0 THEN\n' +
        "      RAISE EXCEPTION 'An exchange rate is required between % and %',\n" +
        '        v_from_account.currency_code, v_to_account.currency_code;\n' +
        '    END IF;'
    );
  });

  it('refuses a cross-currency transfer whose rate is not finite', () => {
    const migration = readMigration(GUARD_MIGRATION);

    expect(migration).toContain(
      "OR p_exchange_rate::text IN ('NaN', 'Infinity', '-Infinity')"
    );
  });

  it('refuses a cross-currency transfer whose rate is zero or negative', () => {
    const migration = readMigration(GUARD_MIGRATION);

    expect(migration).toContain('OR p_exchange_rate <= 0 THEN');
    // The old silent 1:1 fallback is gone.
    expect(migration).not.toContain('COALESCE(p_exchange_rate, 1.0)');
  });

  it('records a cross-currency transfer with the requested rate when it is positive', () => {
    const migration = readMigration(GUARD_MIGRATION);

    expect(migration).toContain('    v_effective_rate := p_exchange_rate;');
    expect(migration).toContain(
      '    v_to_amount_minor := (p_amount_major * v_effective_rate * POWER(10, v_to_decimals))::BIGINT;'
    );
  });

  it('otherwise copies the applied migration statements byte for byte', () => {
    const applied = readMigration(APPLIED_MIGRATION);
    const migration = readMigration(GUARD_MIGRATION);

    const unchangedBlocks = [
      extractBlock(
        applied,
        '  v_from_decimals := CASE',
        '  END;\n\n  v_to_decimals'
      ),
      extractBlock(
        applied,
        '  v_from_amount_minor := (p_amount_major * POWER(10, v_from_decimals))::BIGINT;',
        "    RAISE EXCEPTION 'amount must be positive';"
      ),
      extractBlock(
        applied,
        '  -- Destination amount: identity for same currency, otherwise rate conversion',
        '  END IF;'
      ),
      extractBlock(
        applied,
        '  v_total_debit_minor := v_from_amount_minor + v_commission_minor;',
        "    RAISE EXCEPTION 'total debit overflows';"
      ),
      extractBlock(
        applied,
        '  INSERT INTO public.transactions (',
        '  ) RETURNING id INTO v_to_txn_id;'
      ),
      extractBlock(
        applied,
        '  INSERT INTO public.transfers (id, from_transaction_id, to_transaction_id, fee_minor, created_at)',
        '  VALUES (v_transfer_id, v_from_txn_id, v_to_txn_id, p_commission_minor, NOW());'
      ),
      extractBlock(applied, '  RETURN json_build_object(', '  );\nEXCEPTION'),
    ];

    for (const block of unchangedBlocks) {
      expect(migration).toContain(block);
    }
  });
});
