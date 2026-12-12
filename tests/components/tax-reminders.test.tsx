import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TaxReminders } from '@/components/taxes/tax-reminders';
import {
  fetchTaxReminderSettings,
  saveTaxReminderSettings,
} from '@/lib/taxes/reminders/persistence';

const mockAuth = { userId: 'user-1' };

jest.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ user: { id: mockAuth.userId }, baseCurrency: 'USD' }),
}));

jest.mock('@/lib/taxes/reminders/persistence', () => ({
  fetchTaxReminderSettings: jest.fn(),
  saveTaxReminderSettings: jest.fn().mockResolvedValue(undefined),
}));

const mockFetch = fetchTaxReminderSettings as jest.Mock;
const mockSave = saveTaxReminderSettings as jest.Mock;

describe('TaxReminders', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    mockAuth.userId = 'user-1';
    // 08:00 in Caracas on 2027-03-20: 11 days before the March 31 deadline.
    jest.setSystemTime(new Date('2027-03-20T12:00:00.000Z'));
    mockFetch.mockResolvedValue({
      leadDays: 15,
      customDeadlines: [],
      declaredYears: [],
    });
    mockSave.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('lists the next deadline with the days remaining', async () => {
    render(<TaxReminders year={2026} />);

    expect(
      await screen.findByText('Declaración anual de ISLR')
    ).toBeInTheDocument();
    expect(screen.getByText('faltan 11 días')).toBeInTheDocument();
    expect(screen.getByText('31 de marzo de 2027')).toBeInTheDocument();
  });

  it('marks the year as declared', async () => {
    render(<TaxReminders year={2026} />);

    const toggle = await screen.findByLabelText('Ya declaré el ISLR de 2026');
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(mockSave).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({ declaredYears: [2026] })
      );
    });
    expect(
      await screen.findByText(/Declaración registrada para 2026/)
    ).toBeInTheDocument();
  });

  it('persists the lead days the user chose', async () => {
    render(<TaxReminders year={2026} />);

    const input = await screen.findByLabelText(
      'Avisarme con días de anticipación'
    );
    fireEvent.change(input, { target: { value: '30' } });
    fireEvent.blur(input);

    await waitFor(() => {
      expect(mockSave).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({ leadDays: 30 })
      );
    });
  });

  it('adds a custom date', async () => {
    render(<TaxReminders year={2026} />);

    fireEvent.change(await screen.findByLabelText('Nombre del vencimiento'), {
      target: { value: 'Anticipo de ISLR' },
    });
    fireEvent.change(screen.getByLabelText('Fecha del vencimiento'), {
      target: { value: '2027-03-25' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Agregar fecha' }));

    await waitFor(() => {
      expect(mockSave).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({
          customDeadlines: [
            expect.objectContaining({
              label: 'Anticipo de ISLR',
              date: '2027-03-25',
            }),
          ],
        })
      );
    });
    // The date shows up in the upcoming list and in the configured dates list.
    expect(await screen.findAllByText('Anticipo de ISLR')).not.toHaveLength(0);
  });

  it('never sends the IGTF selection, so a save cannot overwrite it', async () => {
    render(<TaxReminders year={2026} />);

    fireEvent.click(await screen.findByLabelText('Ya declaré el ISLR de 2026'));

    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1));
    // The payload carries the reminder settings only: `igtf_account_ids` is not
    // an argument, so a save can never replace the user's IGTF choice.
    expect(mockSave.mock.calls[0]).toHaveLength(2);
  });

  it('does not show or save the previous user settings while the next load is pending', async () => {
    mockFetch.mockResolvedValueOnce({
      leadDays: 15,
      customDeadlines: [
        { id: 'advance', label: 'Anticipo de ISLR', date: '2027-04-10' },
      ],
      declaredYears: [],
    });
    // The next user's settings never arrive: their row is still being read.
    mockFetch.mockReturnValueOnce(new Promise(() => {}));

    const { rerender } = render(<TaxReminders year={2026} />);
    expect(await screen.findAllByText('Anticipo de ISLR')).not.toHaveLength(0);

    mockAuth.userId = 'user-2';
    rerender(<TaxReminders year={2026} />);

    // The previous user's custom date must be gone, not merely stale.
    expect(screen.queryAllByText('Anticipo de ISLR')).toHaveLength(0);
    expect(
      screen.getByText('Cargando tus recordatorios...')
    ).toBeInTheDocument();
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('rejects a 21st custom date with a Spanish message', async () => {
    mockFetch.mockResolvedValue({
      leadDays: 15,
      customDeadlines: Array.from({ length: 20 }, (_, index) => ({
        id: `deadline-${index}`,
        label: `Fecha ${index}`,
        date: '2027-04-10',
      })),
      declaredYears: [],
    });
    render(<TaxReminders year={2026} />);

    fireEvent.change(await screen.findByLabelText('Nombre del vencimiento'), {
      target: { value: 'Anticipo de ISLR' },
    });
    fireEvent.change(screen.getByLabelText('Fecha del vencimiento'), {
      target: { value: '2027-03-25' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Agregar fecha' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Puedes guardar hasta 20 fechas'
    );
    expect(mockSave).not.toHaveBeenCalled();
  });
});
