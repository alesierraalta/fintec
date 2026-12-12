-- Store each transfer leg's real value in the user's base currency (#159)
--
-- create_transfer used to write `amount_base_minor = amount_minor` for both
-- legs and the same `exchange_rate` (destination units per source unit) on
-- both legs. For a USD -> VES transfer of 433.000 Bs the VES leg therefore
-- counted as 433.000 USD instead of its ~400 USD value, and a VES -> USD
-- transfer stored 1 USD = 0.00093 Bs.
--
-- This migration redefines create_transfer with the same signatures, SECURITY
-- DEFINER, search_path, owner, grants and JSON keys, and changes only the two
-- per-leg columns the transfer row describes:
--
--   S1  `amount_base_minor`
--       * same currency        -> amount_minor on both legs (unchanged)
--       * one leg is base      -> the base-currency leg keeps
--                                 amount_base_minor = amount_minor, the other
--                                 leg stores that same base value
--       * neither leg is base  -> the source leg keeps amount_base_minor =
--                                 amount_minor (current behaviour) and the
--                                 destination leg stores the same base value
--
--   S2  `exchange_rate`
--       * same currency        -> 1 (unchanged)
--       * one leg is base      -> units of the non-base currency per 1 unit of
--                                 the base currency, whichever direction the
--                                 transfer goes, rounded half-up to the
--                                 column scale (8 decimals)
--       * neither leg is base  -> the requested rate is kept on both legs,
--                                 because the base-currency value of neither
--                                 leg is knowable from this call
--
-- The parameter `p_exchange_rate` keeps its meaning (destination units per
-- source unit) and the returned JSON keeps every key, so every existing caller
-- keeps working unchanged.
--
-- The backfill at the end corrects existing cross-currency transfer pairs to
-- the same rules. It is idempotent (a second run updates no row), it only
-- reads the legs' own amounts/currencies to derive the values, and it touches
-- neither account balances, same-currency transfers, nor non-transfer rows.

-- ---------------------------------------------------------------------------
-- S2 capacity: the stored rate is now computed in the base currency's
-- direction, where a weak base currency produces rates far above the old
-- numeric(10,6) ceiling (VES/USD is ~1075 today; 20,000 VES/USD already failed
-- with "numeric field overflow"). Widen the column before the function and the
-- backfill write into it. Verified with pg_depend: no view, rule, index,
-- constraint or composite type depends on this column, and the RPCs that
-- return `public.transactions` use the table's own row type, which follows the
-- table. Nothing widens or narrows a caller's value except the scale itself.
-- ---------------------------------------------------------------------------
ALTER TABLE public.transactions
  ALTER COLUMN exchange_rate TYPE numeric(20,8);

CREATE OR REPLACE FUNCTION public.create_transfer(
  p_user_id uuid,
  p_from_account_id uuid,
  p_to_account_id uuid,
  p_amount_major numeric,
  p_description text DEFAULT 'Transferencia'::text,
  p_date date DEFAULT CURRENT_DATE,
  p_exchange_rate numeric DEFAULT NULL,
  p_rate_source text DEFAULT NULL::text,
  p_note text DEFAULT NULL::text,
  p_commission_minor bigint DEFAULT NULL
) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_transfer_id UUID;
  v_from_account RECORD;
  v_to_account RECORD;
  v_from_amount_minor BIGINT;
  v_to_amount_minor BIGINT;
  v_commission_minor BIGINT;
  v_total_debit_minor BIGINT;
  v_from_txn_id UUID;
  v_to_txn_id UUID;
  v_from_decimals INTEGER;
  v_to_decimals INTEGER;
  v_effective_rate NUMERIC;
  v_base_currency TEXT;
  v_stored_rate NUMERIC;
  v_from_base_minor BIGINT;
  v_to_base_minor BIGINT;
  v_combined_note TEXT;
BEGIN
  IF auth.uid() IS NOT NULL AND p_user_id <> auth.uid() THEN
    RAISE EXCEPTION 'Unauthorized: cannot transfer funds for another user';
  END IF;

  SELECT * INTO v_from_account FROM public.accounts 
  WHERE id = p_from_account_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Source account not found or does not belong to user';
  END IF;

  SELECT * INTO v_to_account FROM public.accounts 
  WHERE id = p_to_account_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Destination account not found or does not belong to user';
  END IF;

  IF p_from_account_id = p_to_account_id THEN
    RAISE EXCEPTION 'Cannot transfer to the same account';
  END IF;

  -- Validate commission (NULL = no commission, 0 allowed)
  IF p_commission_minor IS NOT NULL THEN
    IF p_commission_minor < 0 THEN
      RAISE EXCEPTION 'commission must be non-negative';
    END IF;
    IF p_commission_minor > 9007199254740991 THEN
      RAISE EXCEPTION 'commission overflows safe integer';
    END IF;
  END IF;
  v_commission_minor := COALESCE(p_commission_minor, 0);

  v_from_decimals := CASE 
    WHEN v_from_account.currency_code = 'JPY' THEN 0
    WHEN v_from_account.currency_code IN ('CLP', 'COP') THEN 0
    ELSE 2
  END;

  v_to_decimals := CASE 
    WHEN v_to_account.currency_code = 'JPY' THEN 0
    WHEN v_to_account.currency_code IN ('CLP', 'COP') THEN 0
    ELSE 2
  END;

  v_from_amount_minor := (p_amount_major * POWER(10, v_from_decimals))::BIGINT;
  IF v_from_amount_minor <= 0 THEN
    RAISE EXCEPTION 'amount must be positive';
  END IF;

  -- Effective rate: force 1 for same-currency identity transfers.
  IF v_from_account.currency_code = v_to_account.currency_code THEN
    v_effective_rate := 1.0;
  ELSE
    -- A cross-currency transfer can never fall back to 1: that would record the
    -- source amount as the destination amount. Only a positive finite rate is
    -- accepted, and the refusal names both currencies.
    IF p_exchange_rate IS NULL
       OR p_exchange_rate::text IN ('NaN', 'Infinity', '-Infinity')
       OR p_exchange_rate <= 0 THEN
      RAISE EXCEPTION 'An exchange rate is required between % and %',
        v_from_account.currency_code, v_to_account.currency_code;
    END IF;
    v_effective_rate := p_exchange_rate;
  END IF;

  -- Destination amount: identity for same currency, otherwise rate conversion
  IF v_from_account.currency_code = v_to_account.currency_code THEN
    v_to_amount_minor := v_from_amount_minor;
  ELSE
    v_to_amount_minor := (p_amount_major * v_effective_rate * POWER(10, v_to_decimals))::BIGINT;
  END IF;

  IF v_to_amount_minor <= 0 THEN
    RAISE EXCEPTION 'calculated destination amount must be positive';
  END IF;

  v_total_debit_minor := v_from_amount_minor + v_commission_minor;
  IF v_total_debit_minor > 9007199254740991 THEN
    RAISE EXCEPTION 'total debit overflows';
  END IF;

  IF v_from_account.balance < v_total_debit_minor THEN
    RAISE EXCEPTION 'Insufficient balance. Available: %, Requested (amount + commission): %', 
      v_from_account.balance, v_total_debit_minor;
  END IF;

  v_transfer_id := gen_random_uuid();

  -- Per-leg base value and stored rate (#159). The base amounts are copies of
  -- an existing leg amount in minor units, never a new conversion, so no
  -- rounding is involved and an account balance is never involved either.
  IF v_from_account.currency_code = v_to_account.currency_code THEN
    -- Same-currency identity transfer: base value is the amount itself.
    v_stored_rate := 1.0;
    v_from_base_minor := v_from_amount_minor;
    v_to_base_minor := v_to_amount_minor;
  ELSE
    v_base_currency := COALESCE(
      (SELECT u.base_currency FROM public.users u WHERE u.id = p_user_id),
      'USD'
    );

    IF v_from_account.currency_code = v_base_currency THEN
      -- Source leg is already in the base currency: rate is already
      -- non-base units per 1 base unit.
      v_stored_rate := v_effective_rate;
      v_from_base_minor := v_from_amount_minor;
      v_to_base_minor := v_from_amount_minor;
    ELSIF v_to_account.currency_code = v_base_currency THEN
      -- Destination leg is the base currency: the requested rate is base
      -- units per source unit, so the stored rate is its inverse.
      v_stored_rate := ROUND(1 / v_effective_rate, 8);
      v_from_base_minor := v_to_amount_minor;
      v_to_base_minor := v_to_amount_minor;
    ELSE
      -- Neither leg is the base currency: there is no base-currency rate to
      -- derive here, so the requested rate and the source leg's value are
      -- kept on both legs (the behaviour before #159).
      v_stored_rate := v_effective_rate;
      v_from_base_minor := v_from_amount_minor;
      v_to_base_minor := v_from_amount_minor;
    END IF;
  END IF;

  v_combined_note := CASE
    WHEN p_note IS NOT NULL AND p_rate_source IS NOT NULL THEN p_note || ' | Tasa: ' || p_rate_source
    WHEN p_note IS NOT NULL THEN p_note
    WHEN p_rate_source IS NOT NULL THEN 'Tasa: ' || p_rate_source
    ELSE NULL
  END;

  INSERT INTO public.transactions (
    transfer_id, account_id, type, amount_minor, amount_base_minor,
    currency_code, exchange_rate, description, date, note
  ) VALUES (
    v_transfer_id, p_from_account_id, 'TRANSFER_OUT', v_from_amount_minor, v_from_base_minor,
    v_from_account.currency_code, 
    v_stored_rate,
    COALESCE(p_description, 'Transferencia'), p_date,
    v_combined_note
  ) RETURNING id INTO v_from_txn_id;

  UPDATE public.accounts 
  SET balance = balance - v_total_debit_minor, updated_at = NOW()
  WHERE id = p_from_account_id;

  INSERT INTO public.transactions (
    transfer_id, account_id, type, amount_minor, amount_base_minor,
    currency_code, exchange_rate, description, date, note
  ) VALUES (
    v_transfer_id, p_to_account_id, 'TRANSFER_IN', v_to_amount_minor, v_to_base_minor,
    v_to_account.currency_code,
    v_stored_rate,
    COALESCE(p_description, 'Transferencia'), p_date,
    v_combined_note
  ) RETURNING id INTO v_to_txn_id;

  UPDATE public.accounts 
  SET balance = balance + v_to_amount_minor, updated_at = NOW()
  WHERE id = p_to_account_id;

  INSERT INTO public.transfers (id, from_transaction_id, to_transaction_id, fee_minor, created_at)
  VALUES (v_transfer_id, v_from_txn_id, v_to_txn_id, p_commission_minor, NOW());

  RETURN json_build_object(
    'success', true, 'transferId', v_transfer_id,
    'fromTransactionId', v_from_txn_id, 'toTransactionId', v_to_txn_id,
    'fromAmount', v_from_amount_minor, 'toAmount', v_to_amount_minor,
    'fromCurrency', v_from_account.currency_code,
    'toCurrency', v_to_account.currency_code,
    'exchangeRate', v_effective_rate,
    'commissionMinor', p_commission_minor,
    'totalDebitMinor', v_total_debit_minor
  );
EXCEPTION
  WHEN OTHERS THEN
    RAISE EXCEPTION 'Transfer failed: %', SQLERRM;
END;
$$;

ALTER FUNCTION public.create_transfer(uuid, uuid, uuid, numeric, text, date, numeric, text, text, bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.create_transfer(uuid, uuid, uuid, numeric, text, date, numeric, text, text, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_transfer(uuid, uuid, uuid, numeric, text, date, numeric, text, text, bigint) FROM anon;
GRANT ALL ON FUNCTION public.create_transfer(uuid, uuid, uuid, numeric, text, date, numeric, text, text, bigint) TO authenticated;
GRANT ALL ON FUNCTION public.create_transfer(uuid, uuid, uuid, numeric, text, date, numeric, text, text, bigint) TO service_role;

-- Keep legacy signature without commission for backward compat (wraps new)
DROP FUNCTION IF EXISTS public.create_transfer(uuid, uuid, uuid, numeric, text, date, numeric, text, text);
CREATE OR REPLACE FUNCTION public.create_transfer(
  p_user_id uuid,
  p_from_account_id uuid,
  p_to_account_id uuid,
  p_amount_major numeric,
  p_description text DEFAULT 'Transferencia'::text,
  p_date date DEFAULT CURRENT_DATE,
  p_exchange_rate numeric DEFAULT NULL,
  p_rate_source text DEFAULT NULL::text,
  p_note text DEFAULT NULL::text
) RETURNS json
LANGUAGE sql SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT public.create_transfer(p_user_id, p_from_account_id, p_to_account_id, p_amount_major, p_description, p_date, p_exchange_rate, p_rate_source, p_note, NULL::bigint);
$$;
ALTER FUNCTION public.create_transfer(uuid, uuid, uuid, numeric, text, date, numeric, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.create_transfer(uuid, uuid, uuid, numeric, text, date, numeric, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_transfer(uuid, uuid, uuid, numeric, text, date, numeric, text, text) FROM anon;
GRANT ALL ON FUNCTION public.create_transfer(uuid, uuid, uuid, numeric, text, date, numeric, text, text) TO authenticated;
GRANT ALL ON FUNCTION public.create_transfer(uuid, uuid, uuid, numeric, text, date, numeric, text, text) TO service_role;

-- ---------------------------------------------------------------------------
-- Backfill (S3): correct existing cross-currency transfer pairs.
--
-- Exposed as a function so the correction is executable and testable (the db
-- suite calls it twice through the service-role client), and so the migration
-- and any later maintenance run use exactly the same statement.
--
-- Derived only from each pair's own legs (currencies + integer minor amounts),
-- so a second run recomputes the same values and the guard in the UPDATE's
-- WHERE clause leaves every already-correct row untouched. Same-currency pairs,
-- non-transfer rows and account balances are never part of it. The table's
-- `transactions_updated_at` trigger still fires only on rows that really change.
-- Returns the number of legs it corrected.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.backfill_transfer_base_currency()
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_updated bigint;
BEGIN
  WITH transfer_pairs AS (
    SELECT
      f.id AS from_txn_id,
      ti.id AS to_txn_id,
      f.amount_minor AS from_amount_minor,
      ti.amount_minor AS to_amount_minor,
      f.currency_code AS from_currency,
      ti.currency_code AS to_currency,
      f.exchange_rate AS current_rate,
      COALESCE(u.base_currency, 'USD') AS base_currency,
      CASE
        WHEN f.currency_code IN ('JPY', 'CLP', 'COP') THEN 0
        ELSE 2
      END AS from_decimals,
      CASE
        WHEN ti.currency_code IN ('JPY', 'CLP', 'COP') THEN 0
        ELSE 2
      END AS to_decimals
    FROM public.transfers t
    JOIN public.transactions f
      ON f.id = t.from_transaction_id AND f.type = 'TRANSFER_OUT'
    JOIN public.transactions ti
      ON ti.id = t.to_transaction_id AND ti.type = 'TRANSFER_IN'
    LEFT JOIN public.accounts fa ON fa.id = f.account_id
    LEFT JOIN public.users u ON u.id = fa.user_id
    WHERE f.currency_code <> ti.currency_code
      AND f.amount_minor > 0
      AND ti.amount_minor > 0
  ),
  valuated AS (
    SELECT
      p.*,
      p.from_currency = p.base_currency AS from_is_base,
      p.to_currency = p.base_currency AS to_is_base,
      -- Destination units per source unit, in major units of each currency.
      ((p.to_amount_minor::numeric / (10::numeric ^ p.to_decimals))
        / (p.from_amount_minor::numeric / (10::numeric ^ p.from_decimals)))::numeric
        AS pair_rate
    FROM transfer_pairs p
  ),
  legs AS (
    SELECT
      v.from_txn_id AS txn_id,
      CASE
        WHEN v.to_is_base THEN v.to_amount_minor
        ELSE v.from_amount_minor
      END AS base_minor,
      CASE
        WHEN v.from_is_base THEN ROUND(v.pair_rate, 8)
        WHEN v.to_is_base THEN ROUND(1 / v.pair_rate, 8)
        ELSE ROUND(v.current_rate, 8)
      END AS stored_rate
    FROM valuated v
    UNION ALL
    SELECT
      v.to_txn_id AS txn_id,
      CASE
        WHEN v.to_is_base THEN v.to_amount_minor
        ELSE v.from_amount_minor
      END AS base_minor,
      CASE
        WHEN v.from_is_base THEN ROUND(v.pair_rate, 8)
        WHEN v.to_is_base THEN ROUND(1 / v.pair_rate, 8)
        ELSE ROUND(v.current_rate, 8)
      END AS stored_rate
    FROM valuated v
  ),
  fixed AS (
    UPDATE public.transactions tx
    SET amount_base_minor = l.base_minor,
        exchange_rate = l.stored_rate
    FROM legs l
    WHERE tx.id = l.txn_id
      AND (
        tx.amount_base_minor IS DISTINCT FROM l.base_minor
        OR tx.exchange_rate IS DISTINCT FROM l.stored_rate
      )
    RETURNING tx.id
  )
  SELECT count(*) INTO v_updated FROM fixed;

  RETURN v_updated;
END;
$$;

ALTER FUNCTION public.backfill_transfer_base_currency() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.backfill_transfer_base_currency() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backfill_transfer_base_currency() FROM anon;
REVOKE ALL ON FUNCTION public.backfill_transfer_base_currency() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.backfill_transfer_base_currency() TO service_role;

-- Run the correction once as part of this migration; a re-run updates nothing.
SELECT public.backfill_transfer_base_currency();

SELECT pg_notify('pgrst', 'reload schema');
