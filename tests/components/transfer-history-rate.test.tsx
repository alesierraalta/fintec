import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TransferHistory } from '@/components/transfers/transfer-history';

/**
 * Since #159 a transfer leg's stored `exchange_rate` is a base-currency rate
 * (units of the non-base currency per 1 base currency unit). Everything that
 * reads it must keep showing the pair's real rate, so this suite feeds the
 * component the stored values the RPC now writes and asserts the text.
 */

let mockBaseCurrency = 'USD';

jest.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({
    session: { access_token: 'fixture-token', user: { id: 'user-1' } },
    baseCurrency: mockBaseCurrency,
    loading: false,
  }),
}));

jest.mock('@/hooks/use-bcv-rates', () => ({
  useBCVRates: () => ({ currentBCVRates: undefined }),
}));

jest.mock('@/hooks/use-financial-data-sync', () => ({
  useFinancialDataSync: () => undefined,
}));

interface StoredLeg {
  currencyCode: string;
  exchangeRate: number;
  amountMinor: number;
}

function transferWithStoredRate(from: StoredLeg, to: StoredLeg) {
  const leg = (leg: StoredLeg, accountName: string) => ({
    id: `${accountName}-txn`,
    accountId: `${accountName}-account`,
    accountName,
    amount: leg.amountMinor / 100,
    amountMinor: leg.amountMinor,
    currencyCode: leg.currencyCode,
    date: '2026-12-01',
    description: 'Fixture transfer',
    exchangeRate: leg.exchangeRate,
  });

  return {
    id: 'fixture-transfer',
    fromTransaction: leg(from, 'Cuenta origen'),
    toTransaction: leg(to, 'Cuenta destino'),
    amount: from.amountMinor / 100,
    date: '2026-12-01',
    description: 'Fixture transfer',
  };
}

async function renderHistory(
  transfer: ReturnType<typeof transferWithStoredRate>
) {
  (global.fetch as jest.Mock).mockResolvedValue({
    ok: true,
    json: async () => ({ data: { transfers: [transfer] } }),
  });

  render(<TransferHistory />);
  await userEvent.click(await screen.findByText('Tasas de Cambio'));
  return screen.findByText(/^1 USD = /);
}

describe('transfer history renders the real rate from the stored base-currency rate (#159)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('USD base: a VES -> USD transfer stores VES per USD and still shows VES per USD', async () => {
    mockBaseCurrency = 'USD';

    const rateText = await renderHistory(
      transferWithStoredRate(
        { currencyCode: 'VES', exchangeRate: 1000, amountMinor: 50_000 },
        { currencyCode: 'USD', exchangeRate: 1000, amountMinor: 50 }
      )
    );

    expect(rateText).toHaveTextContent('1 USD = 1000.00 VES');
  });

  it('USD base: a USD -> VES transfer keeps showing VES per USD', async () => {
    mockBaseCurrency = 'USD';

    const rateText = await renderHistory(
      transferWithStoredRate(
        { currencyCode: 'USD', exchangeRate: 1075, amountMinor: 1000 },
        { currencyCode: 'VES', exchangeRate: 1075, amountMinor: 1_075_000 }
      )
    );

    expect(rateText).toHaveTextContent('1 USD = 1075.00 VES');
  });

  it('VES base: the same USD -> VES transfer stores USD per VES and still shows VES per USD', async () => {
    mockBaseCurrency = 'VES';

    const rateText = await renderHistory(
      transferWithStoredRate(
        { currencyCode: 'USD', exchangeRate: 0.00093, amountMinor: 1000 },
        { currencyCode: 'VES', exchangeRate: 0.00093, amountMinor: 1_075_000 }
      )
    );

    expect(rateText).toHaveTextContent('1 USD = 1075.00 VES');
  });

  it('neither leg in base currency: the stored pair rate is shown as is', async () => {
    mockBaseCurrency = 'EUR';

    const rateText = await renderHistory(
      transferWithStoredRate(
        { currencyCode: 'USD', exchangeRate: 1075, amountMinor: 1000 },
        { currencyCode: 'VES', exchangeRate: 1075, amountMinor: 1_075_000 }
      )
    );

    expect(rateText).toHaveTextContent('1 USD = 1075.00 VES');
  });

  it('a very large rate renders neither Infinity nor 0', async () => {
    mockBaseCurrency = 'VES';

    const rateText = await renderHistory(
      transferWithStoredRate(
        { currencyCode: 'USD', exchangeRate: 0.00000001, amountMinor: 1000 },
        {
          currencyCode: 'VES',
          exchangeRate: 0.00000001,
          amountMinor: 200_000_000_000,
        }
      )
    );

    expect(rateText).toHaveTextContent('1 USD = 200000000.00 VES');
  });
});
