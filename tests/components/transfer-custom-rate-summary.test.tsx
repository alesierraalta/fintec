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

function stubTransferHarness() {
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
}

describe.each([
  ['MobileTransfer', MobileTransfer, 'Resumen de Transferencia'],
  ['DesktopTransfer', DesktopTransfer, 'Confirmar Transferencia'],
] as const)('%s exchange rate source', (_name, Component, surfaceLabel) => {
  beforeEach(stubTransferHarness);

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

  it('shows no number for a rate source that has no usable rate', async () => {
    (useBCVRates as jest.Mock).mockReturnValue({ usd: 0, eur: 0 });
    (useBinanceRates as jest.Mock).mockReturnValue({ rates: { usd_ves: 0 } });

    renderTransfer(Component);

    await selectUsdToVesPair();

    const globalPill = screen.getByRole('button', { name: /Global/ });
    expect(globalPill).not.toHaveTextContent('0.00');
    expect(globalPill).toHaveTextContent('—');
    expect(
      screen.getByRole('button', { name: /Binance/ })
    ).not.toHaveTextContent('0.00');
    expect(
      screen.getByRole('button', { name: /BCV \(USD\)/ })
    ).not.toHaveTextContent('0.00');
  });

  it('never advertises the active rate when its own source has none', async () => {
    (useAppStore as unknown as jest.Mock).mockImplementation((selector: any) =>
      selector({ selectedRateSource: 'binance' })
    );
    (useBinanceRates as jest.Mock).mockReturnValue({ rates: undefined });

    renderTransfer(Component);

    await selectUsdToVesPair();

    const globalPill = screen.getByRole('button', { name: /Global/ });
    expect(globalPill).toHaveTextContent('—');
    expect(globalPill).not.toHaveTextContent('36.50');
    expect(
      screen.getByRole('button', { name: /BCV \(USD\)/ })
    ).toHaveTextContent('36.50');
  });

  it('clears the rate source together with the custom rate', async () => {
    renderTransfer(Component);

    await selectUsdToVesPair();

    fireEvent.click(screen.getByRole('button', { name: 'Personalizada' }));
    fireEvent.change(screen.getAllByRole('spinbutton')[0], {
      target: { value: '10' },
    });
    fireEvent.change(screen.getAllByRole('spinbutton')[2], {
      target: { value: '50' },
    });

    await waitFor(() => {
      expect(screen.getAllByRole('spinbutton')[1]).toHaveValue(500);
    });

    fireEvent.change(screen.getAllByRole('spinbutton')[2], {
      target: { value: '' },
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Global/ })).toHaveClass(
        'border-primary-600'
      );
    });
    expect(
      screen.getByRole('button', { name: 'Personalizada' })
    ).not.toHaveClass('border-primary-600');
  });

  it('does not read a typed zero as a cleared custom rate', async () => {
    renderTransfer(Component);

    await selectUsdToVesPair();

    fireEvent.click(screen.getByRole('button', { name: 'Personalizada' }));
    fireEvent.change(screen.getAllByRole('spinbutton')[0], {
      target: { value: '10' },
    });
    fireEvent.change(screen.getAllByRole('spinbutton')[2], {
      target: { value: '50' },
    });
    await waitFor(() => {
      expect(screen.getAllByRole('spinbutton')[1]).toHaveValue(500);
    });

    fireEvent.change(screen.getAllByRole('spinbutton')[2], {
      target: { value: '0' },
    });

    await waitFor(() => {
      expect(screen.getAllByRole('spinbutton')[1]).toHaveValue(500);
    });
    expect(screen.getByRole('button', { name: 'Personalizada' })).toHaveClass(
      'border-primary-600'
    );
  });
});

describe('MobileTransfer summary without an active rate', () => {
  beforeEach(stubTransferHarness);

  it('shows an unknown received amount, not zero, in auto mode', async () => {
    (useBCVRates as jest.Mock).mockReturnValue({ usd: 0, eur: 0 });
    (useBinanceRates as jest.Mock).mockReturnValue({ rates: { usd_ves: 0 } });

    render(<MobileTransfer />);

    await selectUsdToVesPair();

    fireEvent.click(screen.getByRole('button', { name: 'Auto tasa' }));
    fireEvent.change(screen.getAllByRole('spinbutton')[0], {
      target: { value: '9.99' },
    });

    await waitFor(() => {
      expect(screen.getByText('Resumen de Transferencia')).toBeInTheDocument();
    });

    expect(
      screen.getByText('Monto recibido:').nextElementSibling
    ).toHaveTextContent('—');
    expect(
      screen.getByText(/Elige o ingresa una tasa de cambio/)
    ).toBeInTheDocument();
  });
});
