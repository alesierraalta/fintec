import { render, screen, waitFor } from '@testing-library/react';
import { TaxesPageClient } from '@/components/taxes/taxes-page-client';
import { useRepository } from '@/providers/repository-provider';
import { fetchTaxSettings } from '@/lib/taxes/tax-settings';

jest.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ user: { id: 'user-1' }, baseCurrency: 'USD' }),
}));

jest.mock('@/providers/repository-provider', () => ({
  useRepository: jest.fn(),
}));

jest.mock('@/lib/taxes/tax-settings', () => ({
  fetchTaxSettings: jest.fn().mockResolvedValue({ igtfAccountIds: [] }),
  saveIgtfAccountIds: jest.fn(),
}));

jest.mock('@/lib/currency-display-policy', () => ({
  formatDisplayMoney: (money: { amountMinor?: number }) => ({
    text: String(money.amountMinor ?? 'unavailable'),
  }),
  historicalMoney: (amountMinor: number) => ({ amountMinor }),
  unavailableMoney: () => ({ amountMinor: 'unavailable' }),
}));

const mockUseRepository = useRepository as jest.Mock;
const mockFetchTaxSettings = fetchTaxSettings as jest.Mock;

describe('TaxesPageClient transaction pagination', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFetchTaxSettings.mockResolvedValue({ igtfAccountIds: [] });
  });

  it('includes matching charges beyond the 50-page fetch cap in yearly totals', async () => {
    const total = 50_001;
    const year = new Date().getFullYear();
    const tx = {
      type: 'EXPENSE',
      date: `${year}-03-15`,
      description: 'Comisión bancaria',
      categoryId: 'bank-fees',
      currencyCode: 'USD',
      amountMinor: 1,
      amountBaseMinor: 1,
    };
    const transactions = {
      findByFilters: jest.fn(
        async (_filters, pagination: { page: number }) => ({
          data:
            pagination.page <= 50
              ? Array.from({ length: 1_000 }, () => tx)
              : [tx],
          total,
        })
      ),
    };

    mockUseRepository.mockReturnValue({
      categories: {
        findAll: async () => [
          { id: 'bank-fees', name: 'Comisiones bancarias' },
        ],
      },
      accounts: { findAll: async () => [] },
      transactions,
    });

    render(<TaxesPageClient />);

    await waitFor(() => {
      expect(screen.getByText(`${total} cargos en USD`)).toBeInTheDocument();
    });
    // The ISLR calculator pages the year's incomes through the same query, so
    // count the pages that carried the charge filter: the invariant under test
    // is that the charge fetch never stops at the 50-page cap.
    const chargePageCalls = transactions.findByFilters.mock.calls.filter(
      ([filters]) =>
        (filters as { types?: string[] }).types?.includes('EXPENSE')
    );
    expect(chargePageCalls).toHaveLength(51);
  });
});
