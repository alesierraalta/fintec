import { SupabaseTransactionsRepository } from '@/repositories/supabase/transactions-repository-impl';

// SupabaseTransactionsRepository.createTransfer is the second writer of a
// transfer. Both legs are persisted by the atomic create_transfer RPC, so the
// rate that reaches p_exchange_rate decides the destination amount. These tests
// pin that a cross-currency transfer can never be recorded without a real rate
// (the 1:1 default this repository used before #145). Ledger: ev-34, ev-35.

type AccountRow = { id: string; currency_code: string };

const USD_VES: AccountRow[] = [
  { id: 'acc-usd', currency_code: 'USD' },
  { id: 'acc-ves', currency_code: 'VES' },
];

function transactionRow(
  id: string,
  accountId: string,
  type: string,
  currencyCode: string,
  amountMinor: number,
  exchangeRate: number
) {
  return {
    id,
    type,
    account_id: accountId,
    category_id: null,
    currency_code: currencyCode,
    amount_minor: amountMinor,
    amount_base_minor: amountMinor,
    exchange_rate: exchangeRate,
    date: '2026-11-10',
    description: 'Transferencia',
    note: null,
    tags: [],
    transfer_id: 'tr-1',
    is_debt: false,
    debt_direction: null,
    debt_status: null,
    counterparty_name: null,
    settled_at: null,
    created_at: '2026-11-10T00:00:00.000Z',
    updated_at: '2026-11-10T00:00:00.000Z',
  };
}

function buildClient(accounts: AccountRow[]) {
  const rpc = jest.fn().mockResolvedValue({
    data: {
      fromTransactionId: 'tx-out',
      toTransactionId: 'tx-in',
      transferId: 'tr-1',
    },
    error: null,
  });

  const from = jest.fn((table: string) => {
    if (table === 'accounts') {
      // Two shapes: the ownership scope (`select('id')` then two `.eq()`), and
      // the currency lookup (`select('id, currency_code')` then `.in()`).
      const scopeQuery: any = {
        eq: jest.fn(() => scopeQuery),
        then: (resolve: (value: unknown) => void) =>
          resolve({
            data: accounts.map((account) => ({ id: account.id })),
            error: null,
          }),
      };
      const currencyQuery: any = {
        in: jest.fn(() => currencyQuery),
        eq: jest.fn(() => Promise.resolve({ data: accounts, error: null })),
      };

      return {
        select: jest.fn((columns: string) =>
          columns === 'id' ? scopeQuery : currencyQuery
        ),
      };
    }

    if (table === 'transactions') {
      let accountId = accounts[0].id;
      let currencyCode = accounts[0].currency_code;
      const query: any = {
        select: jest.fn(() => query),
        eq: jest.fn((column: string, value: string) => {
          if (column === 'id' && value === 'tx-in') {
            accountId = accounts[1].id;
            currencyCode = accounts[1].currency_code;
          }
          return query;
        }),
        in: jest.fn(() => query),
        single: jest.fn(() =>
          Promise.resolve({
            data: transactionRow(
              'tx',
              accountId,
              accountId === accounts[0].id ? 'TRANSFER_OUT' : 'TRANSFER_IN',
              currencyCode,
              1000,
              1
            ),
            error: null,
          })
        ),
      };
      return query;
    }

    throw new Error(`Unexpected table ${table}`);
  });

  return {
    from,
    rpc,
    auth: {
      getUser: jest
        .fn()
        .mockResolvedValue({ data: { user: { id: 'user-1' } } }),
    },
  };
}

const embeddingService = {
  embed: jest.fn(async (text: string) => text),
} as any;

function buildRepository(accounts: AccountRow[]) {
  const client = buildClient(accounts);
  const repository = new SupabaseTransactionsRepository(
    client as any,
    undefined,
    embeddingService
  );
  return { repository, rpc: client.rpc };
}

describe('SupabaseTransactionsRepository createTransfer() exchange rate requirement', () => {
  it('refuses a cross-currency transfer with no rate instead of assuming 1:1', async () => {
    const { repository, rpc } = buildRepository(USD_VES);

    await expect(
      repository.createTransfer(
        {
          accountId: 'acc-usd',
          amountMinor: 999,
          currencyCode: 'USD',
          type: 'TRANSFER_OUT',
          date: '2026-11-10',
        } as any,
        {
          accountId: 'acc-ves',
          amountMinor: 999,
          currencyCode: 'VES',
          type: 'TRANSFER_IN',
          date: '2026-11-10',
        } as any
      )
    ).rejects.toThrow('An exchange rate is required between USD and VES');

    expect(rpc).not.toHaveBeenCalled();
  });

  it('records the requested rate for a cross-currency transfer', async () => {
    const { repository, rpc } = buildRepository(USD_VES);

    // 9.99 USD at 36.5 = 364.635 VES, which the RPC rounds to 36464 minor units.
    await repository.createTransfer(
      {
        accountId: 'acc-usd',
        amountMinor: 999,
        currencyCode: 'USD',
        type: 'TRANSFER_OUT',
        date: '2026-11-10',
        exchangeRate: 36.5,
      } as any,
      {
        accountId: 'acc-ves',
        amountMinor: 36464,
        currencyCode: 'VES',
        type: 'TRANSFER_IN',
        date: '2026-11-10',
        exchangeRate: 36.5,
      } as any
    );

    expect(rpc).toHaveBeenCalledWith(
      'create_transfer',
      expect.objectContaining({ p_exchange_rate: 36.5 })
    );
  });

  it('forces rate 1 for a same-currency transfer even when a rate is supplied', async () => {
    const sameCurrency: AccountRow[] = [
      { id: 'acc-usd', currency_code: 'USD' },
      { id: 'acc-usd-2', currency_code: 'USD' },
    ];
    const { repository, rpc } = buildRepository(sameCurrency);

    await repository.createTransfer(
      {
        accountId: 'acc-usd',
        amountMinor: 1000,
        currencyCode: 'USD',
        type: 'TRANSFER_OUT',
        date: '2026-11-10',
        exchangeRate: 36.5,
      } as any,
      {
        accountId: 'acc-usd-2',
        amountMinor: 1000,
        currencyCode: 'USD',
        type: 'TRANSFER_IN',
        date: '2026-11-10',
        exchangeRate: 36.5,
      } as any
    );

    expect(rpc).toHaveBeenCalledWith(
      'create_transfer',
      expect.objectContaining({ p_exchange_rate: 1 })
    );
  });
});
