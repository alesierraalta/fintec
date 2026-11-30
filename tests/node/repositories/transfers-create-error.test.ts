import { SupabaseTransfersRepository } from '@/repositories/supabase/transfers-repository-impl';

interface AccountsRead {
  data: Array<{ id: string; currency_code: string }> | null;
  error: { message: string } | null;
}

interface ClientOptions {
  scope?: AccountsRead;
  rates?: AccountsRead;
}

const USD_ACCOUNT = { id: 'acc-usd', currency_code: 'USD' };
const VES_ACCOUNT = { id: 'acc-ves', currency_code: 'VES' };

/**
 * Builds a client whose account reads can be made to succeed, omit an account,
 * or fail, so the error ordering of create() can be pinned.
 */
function buildClient({ scope, rates }: ClientOptions) {
  const rpc = jest.fn().mockResolvedValue({
    data: { transferId: 'tr-1' },
    error: null,
  });

  const from = jest.fn((table: string) => {
    if (table !== 'accounts') {
      throw new Error(`Unexpected table ${table}`);
    }

    return {
      select: jest.fn((columns: string) => {
        if (columns === 'id') {
          const result = scope ?? { data: [], error: null };
          // getOwnedAccountScope awaits the chain after TWO `.eq()` calls.
          const query: any = {
            eq: jest.fn(() => query),
            then: (resolve: (value: unknown) => void) => resolve(result),
          };
          return query;
        }

        return {
          in: jest.fn(() => Promise.resolve(rates)),
        };
      }),
    };
  });

  return { from, rpc };
}

describe('SupabaseTransfersRepository create() error ordering', () => {
  it('reports the account error, not a rate error, when the destination account cannot be read', async () => {
    const { from, rpc } = buildClient({
      rates: { data: [USD_ACCOUNT], error: null },
    });
    const repository = new SupabaseTransfersRepository({ from, rpc } as any);

    await expect(
      repository.create('user-1', {
        fromAccountId: 'acc-usd',
        toAccountId: 'acc-missing',
        amountMajor: 10,
      })
    ).rejects.toThrow('Destination account not found');

    expect(rpc).not.toHaveBeenCalled();
  });

  it('reports the source account problem when the source account cannot be read', async () => {
    const { from, rpc } = buildClient({
      rates: { data: [VES_ACCOUNT], error: null },
    });
    const repository = new SupabaseTransfersRepository({ from, rpc } as any);

    await expect(
      repository.create('user-1', {
        fromAccountId: 'acc-missing',
        toAccountId: 'acc-ves',
        amountMajor: 10,
      })
    ).rejects.toThrow('Source account not found');

    expect(rpc).not.toHaveBeenCalled();
  });

  it('reports the account read failure instead of a rate error', async () => {
    const { from, rpc } = buildClient({
      rates: { data: null, error: { message: 'connection reset by peer' } },
    });
    const repository = new SupabaseTransfersRepository({ from, rpc } as any);

    await expect(
      repository.create('user-1', {
        fromAccountId: 'acc-usd',
        toAccountId: 'acc-ves',
        amountMajor: 10,
      })
    ).rejects.toThrow(
      'Failed to read transfer accounts: connection reset by peer'
    );

    expect(rpc).not.toHaveBeenCalled();
  });

  it('does not mask an account problem behind a rate error when a rate is sent', async () => {
    const { from, rpc } = buildClient({
      rates: { data: null, error: { message: 'connection reset by peer' } },
    });
    const repository = new SupabaseTransfersRepository({ from, rpc } as any);

    await repository.create('user-1', {
      fromAccountId: 'acc-usd',
      toAccountId: 'acc-ves',
      amountMajor: 10,
      exchangeRate: 36.5,
    });

    expect(rpc).toHaveBeenCalledWith(
      'create_transfer',
      expect.objectContaining({ p_exchange_rate: 36.5 })
    );
  });

  it('still refuses a readable cross-currency pair with no rate', async () => {
    const { from, rpc } = buildClient({
      rates: { data: [USD_ACCOUNT, VES_ACCOUNT], error: null },
    });
    const repository = new SupabaseTransfersRepository({ from, rpc } as any);

    await expect(
      repository.create('user-1', {
        fromAccountId: 'acc-usd',
        toAccountId: 'acc-ves',
        amountMajor: 10,
      })
    ).rejects.toThrow('An exchange rate is required between USD and VES');

    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('SupabaseTransfersRepository create() schema error handling', () => {
  it('throws actionable message when PostgREST schema is stale', async () => {
    const rpc = jest.fn().mockResolvedValue({
      data: null,
      error: { message: 'Node cannot be found in the current page' },
    });

    const repository = new SupabaseTransfersRepository({ rpc } as any);

    await expect(
      repository.create('user-1', {
        fromAccountId: 'acc-1',
        toAccountId: 'acc-2',
        amountMajor: 100,
        // These cases assert RPC error mapping; a same-currency transfer
        // carries rate 1 and needs no account read.
        exchangeRate: 1,
      })
    ).rejects.toThrow(
      'create_transfer RPC is not available — check that the migration was applied and PostgREST schema is up to date'
    );
  });

  it('preserves original error message for non-schema failures', async () => {
    const rpc = jest.fn().mockResolvedValue({
      data: null,
      error: { message: 'Source account not found' },
    });

    const repository = new SupabaseTransfersRepository({ rpc } as any);

    await expect(
      repository.create('user-1', {
        fromAccountId: 'acc-1',
        toAccountId: 'acc-2',
        amountMajor: 100,
        // These cases assert RPC error mapping; a same-currency transfer
        // carries rate 1 and needs no account read.
        exchangeRate: 1,
      })
    ).rejects.toThrow('Source account not found');
  });

  it('preserves original error message for insufficient balance', async () => {
    const rpc = jest.fn().mockResolvedValue({
      data: null,
      error: { message: 'Insufficient balance' },
    });

    const repository = new SupabaseTransfersRepository({ rpc } as any);

    await expect(
      repository.create('user-1', {
        fromAccountId: 'acc-1',
        toAccountId: 'acc-2',
        amountMajor: 100,
        // These cases assert RPC error mapping; a same-currency transfer
        // carries rate 1 and needs no account read.
        exchangeRate: 1,
      })
    ).rejects.toThrow('Insufficient balance');
  });

  it('handles error without message gracefully', async () => {
    const rpc = jest.fn().mockResolvedValue({
      data: null,
      error: {},
    });

    const repository = new SupabaseTransfersRepository({ rpc } as any);

    await expect(
      repository.create('user-1', {
        fromAccountId: 'acc-1',
        toAccountId: 'acc-2',
        amountMajor: 100,
        // These cases assert RPC error mapping; a same-currency transfer
        // carries rate 1 and needs no account read.
        exchangeRate: 1,
      })
    ).rejects.toThrow('Failed to create transfer');
  });
});
