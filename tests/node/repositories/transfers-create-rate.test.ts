import { SupabaseTransfersRepository } from '@/repositories/supabase/transfers-repository-impl';

function buildClient(currencies: Array<{ id: string; currency_code: string }>) {
  const rpc = jest.fn().mockResolvedValue({
    data: {
      fromTransactionId: 'tx-out',
      toTransactionId: 'tx-in',
      transferId: 'tr-1',
      amountMinor: 1000,
      commissionMinor: 0,
      totalDebitMinor: 1000,
      exchangeRate: 36.5,
      rateSource: 'Custom',
    },
    error: null,
  });

  const from = jest.fn((table: string) => {
    if (table !== 'accounts') {
      throw new Error(`Unexpected table ${table}`);
    }

    return {
      select: jest.fn((columns: string) => {
        if (columns === 'id') {
          // getOwnedAccountScope awaits the chain after TWO `.eq()` calls, so the
          // query must stay chainable and only resolve when it is awaited.
          const query: any = {
            eq: jest.fn(() => query),
            then: (resolve: (value: unknown) => void) =>
              resolve({
                data: currencies.map((c) => ({ id: c.id })),
                error: null,
              }),
          };

          return query;
        }

        return {
          in: jest.fn(() => Promise.resolve({ data: currencies, error: null })),
        };
      }),
    };
  });

  return { from, rpc };
}

const CROSS_CURRENCY = [
  { id: 'acc-usd', currency_code: 'USD' },
  { id: 'acc-ves', currency_code: 'VES' },
];

describe('SupabaseTransfersRepository create() exchange rate requirement', () => {
  it('refuses a cross-currency transfer with no rate instead of recording it 1:1', async () => {
    const { from, rpc } = buildClient(CROSS_CURRENCY);
    const repository = new SupabaseTransfersRepository({ from, rpc } as any);

    await expect(
      repository.create('user-1', {
        fromAccountId: 'acc-usd',
        toAccountId: 'acc-ves',
        amountMajor: 9.99,
      })
    ).rejects.toThrow('An exchange rate is required between USD and VES');

    expect(rpc).not.toHaveBeenCalled();
  });

  it('sends the requested rate to the RPC for a cross-currency transfer', async () => {
    const { from, rpc } = buildClient(CROSS_CURRENCY);
    const repository = new SupabaseTransfersRepository({ from, rpc } as any);

    await repository.create('user-1', {
      fromAccountId: 'acc-usd',
      toAccountId: 'acc-ves',
      amountMajor: 9.99,
      exchangeRate: 36.5,
    });

    expect(rpc).toHaveBeenCalledWith(
      'create_transfer',
      expect.objectContaining({ p_exchange_rate: 36.5 })
    );
  });

  it('forces rate 1 for a same-currency transfer', async () => {
    const { from, rpc } = buildClient([
      { id: 'acc-usd', currency_code: 'USD' },
      { id: 'acc-usd-2', currency_code: 'USD' },
    ]);
    const repository = new SupabaseTransfersRepository({ from, rpc } as any);

    await repository.create('user-1', {
      fromAccountId: 'acc-usd',
      toAccountId: 'acc-usd-2',
      amountMajor: 10,
    });

    expect(rpc).toHaveBeenCalledWith(
      'create_transfer',
      expect.objectContaining({ p_exchange_rate: 1 })
    );
  });
});
