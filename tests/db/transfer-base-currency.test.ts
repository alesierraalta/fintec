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
    expect(num(from.exchange_rate)).toBe(0.00093);

    expect(to.currency_code).toBe('VES');
    expect(to.amount_minor).toBe(1_075_000);
    expect(to.amount_base_minor).toBe(1_075_000);
    expect(num(to.exchange_rate)).toBe(0.00093);

    expect(await readBalance(client, fixture.usdAccountId)).toBe(99_000);
    expect(await readBalance(client, fixture.vesAccountId)).toBe(11_075_000);
  });
});
