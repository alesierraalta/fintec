import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MobileTransfer } from '@/components/transfers/mobile-transfer';
import { DesktopTransfer } from '@/components/transfers/desktop-transfer';
import { useRepository } from '@/providers';
import { useAuth } from '@/hooks/use-auth';
import { useBCVRates } from '@/hooks/use-bcv-rates';
import { useBinanceRates } from '@/hooks/use-binance-rates';
import { useAppStore } from '@/lib/store';

const mockScanResult = {
  amount: 9.99,
  date: '2026-11-10',
  suggestedAccountId: 'acc-usd',
  suggestedToAccountId: 'acc-ves',
  suggestedDescription: 'P2P Binance a Mercantil',
};

jest.mock('@/providers', () => ({
  useRepository: jest.fn(),
}));

jest.mock('@/hooks/use-auth', () => ({
  useAuth: jest.fn(),
}));

jest.mock('@/hooks/use-bcv-rates', () => ({
  useBCVRates: jest.fn(),
}));

jest.mock('@/hooks/use-binance-rates', () => ({
  useBinanceRates: jest.fn(),
}));

jest.mock('@/lib/store', () => ({
  useAppStore: jest.fn(),
}));

jest.mock('@/components/receipts', () => ({
  ReceiptScannerDropzone: ({
    onScanSuccess,
  }: {
    onScanSuccess: (result: typeof mockScanResult) => void;
  }) => (
    <button type="button" onClick={() => onScanSuccess(mockScanResult)}>
      Escanear ticket
    </button>
  ),
}));

function renderTransfer(Component: () => React.JSX.Element) {
  return render(<Component />);
}

async function selectUsdToVesPair() {
  await waitFor(() => {
    expect(screen.queryByText('Cargando cuentas...')).not.toBeInTheDocument();
  });

  fireEvent.click(screen.getAllByRole('button', { name: /Cuenta USD/i })[0]);
  fireEvent.click(screen.getAllByRole('button', { name: /Cuenta VES/i })[1]);
}

describe.each([
  ['MobileTransfer', MobileTransfer, 'Resumen de Transferencia'],
  ['DesktopTransfer', DesktopTransfer, 'Confirmar Transferencia'],
] as const)('%s exchange rate source', (_name, Component, surfaceLabel) => {
  beforeEach(() => {
    (useAuth as jest.Mock).mockReturnValue({
      user: { id: 'user-1' },
      loading: false,
    });

    (useRepository as jest.Mock).mockReturnValue({
      accounts: {
        findByUserId: jest.fn().mockResolvedValue([
          {
            id: 'acc-usd',
            userId: 'user-1',
            name: 'Cuenta USD',
            currencyCode: 'USD',
            balance: 500000,
            active: true,
          },
          {
            id: 'acc-ves',
            userId: 'user-1',
            name: 'Cuenta VES',
            currencyCode: 'VES',
            balance: 10000000,
            active: true,
          },
        ]),
      },
    });

    (useAppStore as unknown as jest.Mock).mockImplementation((selector: any) =>
      selector({ selectedRateSource: 'bcv_usd' })
    );
    (useBCVRates as jest.Mock).mockReturnValue({ usd: 36.5, eur: 40 });
    (useBinanceRates as jest.Mock).mockReturnValue({
      rates: { usd_ves: 36.4 },
    });
  });

  it('keeps the summary visible and converts with the active rate when a scanned receipt has no rate', async () => {
    renderTransfer(Component);

    await waitFor(() => {
      expect(screen.queryByText('Cargando cuentas...')).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Escanear ticket' }));

    await waitFor(() => {
      expect(screen.getByText(surfaceLabel)).toBeInTheDocument();
    });

    const amountInputs = screen.getAllByRole('spinbutton');
    expect(amountInputs[0]).toHaveValue(9.99);
    expect(amountInputs[1]).toHaveValue(364.64);
  });

  it('applies the active rate to "Personalizada" instead of pinning the form without a rate', async () => {
    (useBCVRates as jest.Mock).mockReturnValue({ usd: 0, eur: 0 });

    const { rerender } = renderTransfer(Component);

    await selectUsdToVesPair();

    fireEvent.click(screen.getByRole('button', { name: 'Personalizada' }));

    fireEvent.change(screen.getAllByRole('spinbutton')[0], {
      target: { value: '10' },
    });

    (useBCVRates as jest.Mock).mockReturnValue({ usd: 36.5, eur: 40 });
    await waitFor(() => {
      rerender(<Component />);
    });

    await waitFor(() => {
      expect(screen.getByText(surfaceLabel)).toBeInTheDocument();
      expect(screen.getAllByRole('spinbutton')[1]).toHaveValue(365);
    });
  });
});
