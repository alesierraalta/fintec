import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceRoleClient } from './support/auth-client';

/**
 * Issue #159 — a cross-currency transfer leg must store its real value in the
 * user's base currency, and the stored rate must stay a base-currency rate.
 *
 * These suites exercise the public interface only: the `create_transfer` RPC
 * and the `transfers` / `transactions` / `accounts` rows it writes. They run
 * against the real local Supabase stack (`npm run test:db`).
 *
 * Migration under test:
 * supabase/migrations/20261211120000_transfer_base_currency_value.sql
 */

const BASE_USD_FIXTURE_EMAIL = 'transfer-base-currency-usd@fintec.local';
const BASE_VES_FIXTURE_EMAIL = 'transfer-base-currency-ves@fintec.local';
const FIXTURE_PASSWORD = 'TransferBaseCurrency123!';

const USD_START_BALANCE_MINOR = 100_000; // 1,000.00 USD
const VES_START_BALANCE_MINOR = 1_000_000; // 10,000.00 VES

interface Fixture {
  userId: string;
  usdAccountId: string;
  secondUsdAccountId: string;
  vesAccountId: string;
}

interface Leg {
  id: string;
  type: string;
  amount_minor: number;
  amount_base_minor: number;
  exchange_rate: string | number;
  currency_code: string;
}

interface TransferLegs {
  from: Leg;
  to: Leg;
}

async function getOrCreateFixtureUser(
  client: SupabaseClient,
  email: string,
  baseCurrency: string
): Promise<string> {
  const { data: listData, error: listError } =
    await client.auth.admin.listUsers();
  if (listError) {
    throw new Error(`listUsers failed: ${listError.message}`);
  }

  const existing = listData.users.find((user) => user.email === email);
  let userId: string;
  if (existing) {
    userId = existing.id;
  } else {
    const { data, error } = await client.auth.admin.createUser({
      email,
      password: FIXTURE_PASSWORD,
      email_confirm: true,
    });
    if (error || !data.user) {
      throw new Error(`createUser failed for ${email}: ${error?.message}`);
    }
    userId = data.user.id;
  }

  // No auth.users trigger creates the profile row in this schema, and the base
  // currency under test lives on it — always upsert, never rely on the trigger.
  const { error: profileError } = await client.from('users').upsert(
    {
      id: userId,
      email,
      name: email.split('@')[0],
      base_currency: baseCurrency,
    },
    { onConflict: 'id' }
  );
  if (profileError) {
    throw new Error(`users profile upsert failed: ${profileError.message}`);
  }

  return userId;
}

async function createAccount(
  client: SupabaseClient,
  userId: string,
  name: string,
  currencyCode: string,
  balanceMinor: number
): Promise<string> {
  const { data, error } = await client
    .from('accounts')
    .insert({
      user_id: userId,
      name,
      type: 'BANK',
      currency_code: currencyCode,
      balance: balanceMinor,
    })
    .select('id')
    .single();
  if (error || !data) {
    throw new Error(`account insert failed: ${error?.message}`);
  }
  return data.id as string;
}

async function seedFixture(
  client: SupabaseClient,
  email: string,
  baseCurrency: string,
  usdBalanceMinor: number,
  vesBalanceMinor: number
): Promise<Fixture> {
  const userId = await getOrCreateFixtureUser(client, email, baseCurrency);
  const usdAccountId = await createAccount(
    client,
    userId,
    'Base Currency Fixture USD',
    'USD',
    usdBalanceMinor
  );
  const secondUsdAccountId = await createAccount(
    client,
    userId,
    'Base Currency Fixture USD 2',
    'USD',
    0
  );
  const vesAccountId = await createAccount(
    client,
    userId,
    'Base Currency Fixture VES',
    'VES',
    vesBalanceMinor
  );
  return { userId, usdAccountId, secondUsdAccountId, vesAccountId };
}

async function teardownFixture(
  client: SupabaseClient,
  fixture: Fixture
): Promise<void> {
  const accountIds = [
    fixture.usdAccountId,
    fixture.secondUsdAccountId,
    fixture.vesAccountId,
  ];

  const { data: legs } = await client
    .from('transactions')
    .select('transfer_id')
    .in('account_id', accountIds)
    .not('transfer_id', 'is', null);
  const transferIds = Array.from(
    new Set((legs ?? []).map((row: any) => row.transfer_id as string))
  );

  // Only this fixture's own rows: its legs, its transfer rows, its accounts.
  await client.from('transactions').delete().in('account_id', accountIds);
  if (transferIds.length > 0) {
    await client.from('transfers').delete().in('id', transferIds);
  }
  await client.from('accounts').delete().in('id', accountIds);
  await client.from('users').delete().eq('id', fixture.userId);
  await client.auth.admin.deleteUser(fixture.userId);
}

async function readBalance(
  client: SupabaseClient,
  accountId: string
): Promise<number> {
  const { data, error } = await client
    .from('accounts')
    .select('balance')
    .eq('id', accountId)
    .single();
  if (error || !data) {
    throw new Error(`balance read failed: ${error?.message}`);
  }
  return Number(data.balance);
}

async function readLegs(
  client: SupabaseClient,
  transferId: string
): Promise<TransferLegs> {
  const { data, error } = await client
    .from('transactions')
    .select(
      'id, type, amount_minor, amount_base_minor, exchange_rate, currency_code'
    )
    .eq('transfer_id', transferId);
  if (error) {
    throw new Error(`leg read failed: ${error.message}`);
  }
  const legs = (data ?? []) as Leg[];
  const from = legs.find((leg) => leg.type === 'TRANSFER_OUT');
  const to = legs.find((leg) => leg.type === 'TRANSFER_IN');
  if (!from || !to) {
    throw new Error(`transfer ${transferId} does not have both legs`);
  }
  return { from, to };
}

async function createTransfer(
  client: SupabaseClient,
  args: {
    userId: string;
    fromAccountId: string;
    toAccountId: string;
    amountMajor: number;
    exchangeRate: number;
  }
): Promise<string> {
  const { data, error } = await client.rpc('create_transfer', {
    p_user_id: args.userId,
    p_from_account_id: args.fromAccountId,
    p_to_account_id: args.toAccountId,
    p_amount_major: args.amountMajor,
    p_description: 'Base currency fixture transfer',
    p_exchange_rate: args.exchangeRate,
    // Named arguments resolve to the 10-arg overload only when the commission
    // argument is present; omitting it is ambiguous with the 9-arg wrapper.
    p_commission_minor: null,
  });
  if (error) {
    throw new Error(`create_transfer failed: ${error.message}`);
  }
  const transferId = (data as any)?.transferId;
  if (!transferId) {
    throw new Error('create_transfer did not return a transferId');
  }
  return transferId as string;
}

async function runBackfill(client: SupabaseClient): Promise<number> {
  const { data, error } = await client.rpc('backfill_transfer_base_currency');
  if (error) {
    throw new Error(`backfill_transfer_base_currency failed: ${error.message}`);
  }
  return Number(data);
}

interface CorruptLeg {
  accountId: string;
  type: 'TRANSFER_OUT' | 'TRANSFER_IN';
  currencyCode: string;
  amountMinor: number;
  amountBaseMinor: number;
  exchangeRate: number;
}

/**
 * Writes one transfer pair exactly as pre-#159 code left it in production: the
 * legs carry their own amount as base value and the pair rate as exchange rate.
 */
async function insertTransferPair(
  client: SupabaseClient,
  legs: [CorruptLeg, CorruptLeg],
  description: string
): Promise<string> {
  const transferId = randomUUID();
  const legIds = [randomUUID(), randomUUID()];

  const { error: insertError } = await client.from('transactions').insert(
    legs.map((leg, index) => ({
      id: legIds[index],
      transfer_id: transferId,
      account_id: leg.accountId,
      type: leg.type,
      currency_code: leg.currencyCode,
      amount_minor: leg.amountMinor,
      amount_base_minor: leg.amountBaseMinor,
      exchange_rate: leg.exchangeRate,
      date: '2026-11-01',
      description,
    }))
  );
  if (insertError) {
    throw new Error(`legacy leg insert failed: ${insertError.message}`);
  }

  const { error: transferError } = await client.from('transfers').insert({
    id: transferId,
    from_transaction_id: legIds[0],
    to_transaction_id: legIds[1],
  });
  if (transferError) {
    throw new Error(`legacy transfer insert failed: ${transferError.message}`);
  }

  return transferId;
}

async function readSingleLeg(
  client: SupabaseClient,
  legId: string
): Promise<Leg> {
  const { data, error } = await client
    .from('transactions')
    .select(
      'id, type, amount_minor, amount_base_minor, exchange_rate, currency_code'
    )
    .eq('id', legId)
    .single();
  if (error || !data) {
    throw new Error(`leg read failed: ${error?.message}`);
  }
  return data as Leg;
}

const num = (value: string | number): number => Number(value);

describe('create_transfer stores each leg value in the base currency (#159)', () => {
  const client = createServiceRoleClient();
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await seedFixture(
      client,
      BASE_USD_FIXTURE_EMAIL,
      'USD',
      USD_START_BALANCE_MINOR,
      VES_START_BALANCE_MINOR
    );
  });

  afterEach(async () => {
    await teardownFixture(client, fixture);
  });

  it('S1/S2: USD -> VES keeps the base value equal on both legs and stores VES per USD', async () => {
    const transferId = await createTransfer(client, {
      userId: fixture.userId,
      fromAccountId: fixture.usdAccountId,
      toAccountId: fixture.vesAccountId,
      amountMajor: 10,
      exchangeRate: 1075,
    });

    const { from, to } = await readLegs(client, transferId);

    expect(from.currency_code).toBe('USD');
    expect(from.amount_minor).toBe(1000);
    expect(from.amount_base_minor).toBe(1000);
    expect(num(from.exchange_rate)).toBe(1075);

    expect(to.currency_code).toBe('VES');
    expect(to.amount_minor).toBe(1_075_000);
    // The VES leg is worth the base leg's value, never its own figure.
    expect(to.amount_base_minor).toBe(1000);
    expect(num(to.exchange_rate)).toBe(1075);

    expect(await readBalance(client, fixture.usdAccountId)).toBe(99_000);
    expect(await readBalance(client, fixture.vesAccountId)).toBe(
      VES_START_BALANCE_MINOR + 1_075_000
    );
  });

  it('S1/S2: VES -> USD stores the base value on the VES leg and VES per USD, not 0.00093', async () => {
    const transferId = await createTransfer(client, {
      userId: fixture.userId,
      fromAccountId: fixture.vesAccountId,
      toAccountId: fixture.usdAccountId,
      // 500.00 VES at 1 USD = 1000 VES -> 0.50 USD
      amountMajor: 500,
      exchangeRate: 0.001,
    });

    const { from, to } = await readLegs(client, transferId);

    expect(from.currency_code).toBe('VES');
    expect(from.amount_minor).toBe(50_000);
    // 500 Bs are worth 0.50 USD (50 minor units), not 50,000 USD.
    expect(from.amount_base_minor).toBe(50);
    expect(num(from.exchange_rate)).toBe(1000);

    expect(to.currency_code).toBe('USD');
    expect(to.amount_minor).toBe(50);
    expect(to.amount_base_minor).toBe(50);
    expect(num(to.exchange_rate)).toBe(1000);

    expect(await readBalance(client, fixture.vesAccountId)).toBe(
      VES_START_BALANCE_MINOR - 50_000
    );
    expect(await readBalance(client, fixture.usdAccountId)).toBe(100_050);
  });

  it('S1/S2: a same-currency transfer keeps amount_base_minor = amount_minor and rate 1', async () => {
    const transferId = await createTransfer(client, {
      userId: fixture.userId,
      fromAccountId: fixture.usdAccountId,
      toAccountId: fixture.secondUsdAccountId,
      amountMajor: 25,
      exchangeRate: 1,
    });

    const { from, to } = await readLegs(client, transferId);

    expect(from.amount_minor).toBe(2500);
    expect(from.amount_base_minor).toBe(2500);
    expect(num(from.exchange_rate)).toBe(1);

    expect(to.amount_minor).toBe(2500);
    expect(to.amount_base_minor).toBe(2500);
    expect(num(to.exchange_rate)).toBe(1);

    expect(await readBalance(client, fixture.usdAccountId)).toBe(97_500);
    expect(await readBalance(client, fixture.secondUsdAccountId)).toBe(2500);
  });
});

describe('the base currency is the user profile base_currency, not a hardcoded USD (#159)', () => {
  const client = createServiceRoleClient();
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await seedFixture(
      client,
      BASE_VES_FIXTURE_EMAIL,
      'VES',
      USD_START_BALANCE_MINOR,
      10_000_000 // 100,000.00 VES
    );
  });

  afterEach(async () => {
    await teardownFixture(client, fixture);
  });

  it('S1/S2: for a VES-base user, USD -> VES stores the VES leg value and USD per VES', async () => {
    const transferId = await createTransfer(client, {
      userId: fixture.userId,
      fromAccountId: fixture.usdAccountId,
      toAccountId: fixture.vesAccountId,
      amountMajor: 10,
      exchangeRate: 1075,
    });

    const { from, to } = await readLegs(client, transferId);

    expect(from.currency_code).toBe('USD');
    expect(from.amount_minor).toBe(1000);
    // USD is not this user's base currency: its base value is the VES leg.
    expect(from.amount_base_minor).toBe(1_075_000);
    // Units of the non-base currency (USD) per 1 unit of the base (VES).
    expect(num(from.exchange_rate)).toBe(0.00093023);

    expect(to.currency_code).toBe('VES');
    expect(to.amount_minor).toBe(1_075_000);
    expect(to.amount_base_minor).toBe(1_075_000);
    expect(num(to.exchange_rate)).toBe(0.00093023);

    expect(await readBalance(client, fixture.usdAccountId)).toBe(99_000);
    expect(await readBalance(client, fixture.vesAccountId)).toBe(11_075_000);
  });
});

describe('a realistic VES rate fits the stored exchange_rate (#159 S2 capacity)', () => {
  const client = createServiceRoleClient();
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await seedFixture(
      client,
      BASE_USD_FIXTURE_EMAIL,
      'USD',
      USD_START_BALANCE_MINOR,
      VES_START_BALANCE_MINOR
    );
  });

  afterEach(async () => {
    await teardownFixture(client, fixture);
  });

  it('S2: USD -> VES at 50000 VES per USD stores the base-relative rate on both legs', async () => {
    const transferId = await createTransfer(client, {
      userId: fixture.userId,
      fromAccountId: fixture.usdAccountId,
      toAccountId: fixture.vesAccountId,
      amountMajor: 1,
      exchangeRate: 50_000,
    });

    const { from, to } = await readLegs(client, transferId);

    // 1.00 USD -> 50,000.00 VES, base value 1.00 USD on both legs.
    expect(from.amount_minor).toBe(100);
    expect(from.amount_base_minor).toBe(100);
    expect(num(from.exchange_rate)).toBe(50_000);

    expect(to.amount_minor).toBe(5_000_000);
    expect(to.amount_base_minor).toBe(100);
    expect(num(to.exchange_rate)).toBe(50_000);

    expect(await readBalance(client, fixture.usdAccountId)).toBe(99_900);
    expect(await readBalance(client, fixture.vesAccountId)).toBe(
      VES_START_BALANCE_MINOR + 5_000_000
    );
  });

  it('S2: VES -> USD at 50000 VES per USD stores 50000 on both legs, not 0.00002', async () => {
    const transferId = await createTransfer(client, {
      userId: fixture.userId,
      fromAccountId: fixture.vesAccountId,
      toAccountId: fixture.usdAccountId,
      // 10,000.00 VES at 50,000 VES per USD -> 0.20 USD
      amountMajor: 10_000,
      exchangeRate: 0.00002,
    });

    const { from, to } = await readLegs(client, transferId);

    expect(from.amount_minor).toBe(VES_START_BALANCE_MINOR);
    expect(from.amount_base_minor).toBe(20);
    expect(num(from.exchange_rate)).toBe(50_000);

    expect(to.amount_minor).toBe(20);
    expect(to.amount_base_minor).toBe(20);
    expect(num(to.exchange_rate)).toBe(50_000);

    expect(await readBalance(client, fixture.vesAccountId)).toBe(0);
    expect(await readBalance(client, fixture.usdAccountId)).toBe(100_020);
  });
});

describe('backfill_transfer_base_currency corrects stored history (#159 S3)', () => {
  const client = createServiceRoleClient();
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await seedFixture(
      client,
      BASE_USD_FIXTURE_EMAIL,
      'USD',
      USD_START_BALANCE_MINOR,
      VES_START_BALANCE_MINOR
    );
  });

  afterEach(async () => {
    await teardownFixture(client, fixture);
  });

  it('S3: fixes both rate directions, leaves a hand-corrected rate fixed, is idempotent and never moves balances', async () => {
    const balancesBefore = {
      usd: await readBalance(client, fixture.usdAccountId),
      secondUsd: await readBalance(client, fixture.secondUsdAccountId),
      ves: await readBalance(client, fixture.vesAccountId),
    };

    // A) USD -> VES as the old RPC wrote it: the VES leg counts its own figure.
    const usdToVes = await insertTransferPair(
      client,
      [
        {
          accountId: fixture.usdAccountId,
          type: 'TRANSFER_OUT',
          currencyCode: 'USD',
          amountMinor: 1000,
          amountBaseMinor: 1000,
          exchangeRate: 1075,
        },
        {
          accountId: fixture.vesAccountId,
          type: 'TRANSFER_IN',
          currencyCode: 'VES',
          amountMinor: 1_075_000,
          amountBaseMinor: 1_075_000,
          exchangeRate: 1075,
        },
      ],
      'legacy USD->VES pair'
    );

    // B) VES -> USD as the old RPC wrote it: own figure as base, pair rate.
    const vesToUsd = await insertTransferPair(
      client,
      [
        {
          accountId: fixture.vesAccountId,
          type: 'TRANSFER_OUT',
          currencyCode: 'VES',
          amountMinor: 50_000,
          amountBaseMinor: 50_000,
          exchangeRate: 0.001,
        },
        {
          accountId: fixture.usdAccountId,
          type: 'TRANSFER_IN',
          currencyCode: 'USD',
          amountMinor: 50,
          amountBaseMinor: 50,
          exchangeRate: 0.001,
        },
      ],
      'legacy VES->USD pair'
    );

    // C) A hand-corrected VES leg: base value already right, rate still 0.00093.
    const handCorrected = await insertTransferPair(
      client,
      [
        {
          accountId: fixture.vesAccountId,
          type: 'TRANSFER_OUT',
          currencyCode: 'VES',
          amountMinor: 1_075_000,
          amountBaseMinor: 1000,
          exchangeRate: 0.00093,
        },
        {
          accountId: fixture.usdAccountId,
          type: 'TRANSFER_IN',
          currencyCode: 'USD',
          amountMinor: 1000,
          amountBaseMinor: 1000,
          exchangeRate: 0.00093,
        },
      ],
      'hand-corrected VES->USD pair'
    );

    // D) Same-currency pair and a non-transfer row must never be touched.
    const sameCurrency = await insertTransferPair(
      client,
      [
        {
          accountId: fixture.usdAccountId,
          type: 'TRANSFER_OUT',
          currencyCode: 'USD',
          amountMinor: 2500,
          amountBaseMinor: 2500,
          exchangeRate: 1,
        },
        {
          accountId: fixture.secondUsdAccountId,
          type: 'TRANSFER_IN',
          currencyCode: 'USD',
          amountMinor: 2500,
          amountBaseMinor: 2500,
          exchangeRate: 1,
        },
      ],
      'legacy same-currency pair'
    );

    const expenseId = randomUUID();
    const { error: expenseError } = await client.from('transactions').insert({
      id: expenseId,
      account_id: fixture.vesAccountId,
      type: 'EXPENSE',
      currency_code: 'VES',
      amount_minor: 12_345,
      amount_base_minor: 12_345,
      exchange_rate: 0.001,
      date: '2026-11-04',
      description: 'non-transfer expense',
    });
    if (expenseError) {
      throw new Error(`expense insert failed: ${expenseError.message}`);
    }

    const firstRunUpdates = await runBackfill(client);
    expect(firstRunUpdates).toBeGreaterThanOrEqual(5);

    // A) the VES leg now carries the base value, rate unchanged at 1075.
    const usdToVesLegs = await readLegs(client, usdToVes);
    expect(usdToVesLegs.from.amount_base_minor).toBe(1000);
    expect(usdToVesLegs.to.amount_base_minor).toBe(1000);
    expect(num(usdToVesLegs.to.exchange_rate)).toBe(1075);

    // B) both legs now carry the USD value and VES per USD.
    const vesToUsdLegs = await readLegs(client, vesToUsd);
    expect(vesToUsdLegs.from.amount_base_minor).toBe(50);
    expect(num(vesToUsdLegs.from.exchange_rate)).toBe(1000);
    expect(vesToUsdLegs.to.amount_base_minor).toBe(50);
    expect(num(vesToUsdLegs.to.exchange_rate)).toBe(1000);

    // C) the hand-corrected base value survives; only the rate is fixed.
    const handCorrectedLegs = await readLegs(client, handCorrected);
    expect(handCorrectedLegs.from.amount_base_minor).toBe(1000);
    expect(num(handCorrectedLegs.from.exchange_rate)).toBe(1075);
    expect(handCorrectedLegs.to.amount_base_minor).toBe(1000);
    expect(num(handCorrectedLegs.to.exchange_rate)).toBe(1075);

    // D) untouched rows stay exactly as they were.
    const sameCurrencyLegs = await readLegs(client, sameCurrency);
    expect(sameCurrencyLegs.from.amount_base_minor).toBe(2500);
    expect(num(sameCurrencyLegs.from.exchange_rate)).toBe(1);
    expect(sameCurrencyLegs.to.amount_base_minor).toBe(2500);
    expect(num(sameCurrencyLegs.to.exchange_rate)).toBe(1);

    const expense = await readSingleLeg(client, expenseId);
    expect(expense.amount_base_minor).toBe(12_345);
    expect(num(expense.exchange_rate)).toBe(0.001);

    // Balances never move: this is a column repair, not a posting.
    expect(await readBalance(client, fixture.usdAccountId)).toBe(
      balancesBefore.usd
    );
    expect(await readBalance(client, fixture.secondUsdAccountId)).toBe(
      balancesBefore.secondUsd
    );
    expect(await readBalance(client, fixture.vesAccountId)).toBe(
      balancesBefore.ves
    );

    // Second run: everything already holds the derived values, so nothing moves.
    expect(await runBackfill(client)).toBe(0);
  });
});
