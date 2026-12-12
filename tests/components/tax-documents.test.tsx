import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { TaxDocuments } from '@/components/taxes/tax-documents';
import {
  deleteTaxDocument,
  fetchTaxDeclarationSummary,
  fetchTaxDocuments,
  getTaxDocumentDownloadUrl,
  saveTaxDeclarationSummary,
  uploadTaxDocument,
} from '@/lib/taxes/documents/persistence';
import { emptyDeclarationSummary } from '@/lib/taxes/documents';

jest.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ user: { id: 'user-1' }, baseCurrency: 'USD' }),
}));

jest.mock('@/lib/taxes/documents/persistence', () => ({
  fetchTaxDeclarationSummary: jest.fn(),
  saveTaxDeclarationSummary: jest.fn().mockResolvedValue(undefined),
  fetchTaxDocuments: jest.fn(),
  uploadTaxDocument: jest.fn().mockResolvedValue(undefined),
  getTaxDocumentDownloadUrl: jest
    .fn()
    .mockResolvedValue('https://example.supabase.co/signed'),
  deleteTaxDocument: jest.fn().mockResolvedValue(undefined),
}));

const mockFetchSummary = fetchTaxDeclarationSummary as jest.Mock;
const mockSaveSummary = saveTaxDeclarationSummary as jest.Mock;
const mockFetchDocuments = fetchTaxDocuments as jest.Mock;
const mockUpload = uploadTaxDocument as jest.Mock;
const mockSignedUrl = getTaxDocumentDownloadUrl as jest.Mock;
const mockDelete = deleteTaxDocument as jest.Mock;

const storedDocument = {
  id: 'doc-1',
  fiscalYear: 2026,
  kind: 'declaracion' as const,
  fileName: 'declaracion-islr-2026.pdf',
  storagePath: 'user-1/2026/1-declaracion-islr-2026.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 2048,
  createdAt: '2027-03-15T12:00:00.000Z',
};

describe('TaxDocuments', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFetchSummary.mockResolvedValue(emptyDeclarationSummary(2026));
    mockFetchDocuments.mockResolvedValue([]);
    mockSaveSummary.mockResolvedValue(undefined);
    mockUpload.mockResolvedValue(undefined);
    mockSignedUrl.mockResolvedValue('https://example.supabase.co/signed');
    mockDelete.mockResolvedValue(undefined);
  });

  it('shows an honest empty state for a year with no papers', async () => {
    render(<TaxDocuments year={2026} />);

    expect(
      await screen.findByText('Todavía no has guardado papeles de 2026.')
    ).toBeInTheDocument();
    // No invented amounts: an unrecorded summary leaves the fields empty.
    expect(screen.getByLabelText('Monto declarado')).toHaveValue('');
    expect(screen.getByLabelText('Monto pagado')).toHaveValue('');
  });

  it('saves the summary as exact minor units and leaves the IGTF selection alone', async () => {
    render(<TaxDocuments year={2026} />);

    fireEvent.change(await screen.findByLabelText('Monto declarado'), {
      target: { value: '1.234,56' },
    });
    fireEvent.change(screen.getByLabelText('Monto pagado'), {
      target: { value: '300' },
    });
    fireEvent.change(screen.getByLabelText('Fecha de presentación'), {
      target: { value: '2027-03-15' },
    });
    fireEvent.change(screen.getByLabelText('Notas'), {
      target: { value: 'Presentada en el SENIAT' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar resumen' }));

    await waitFor(() => {
      expect(mockSaveSummary).toHaveBeenCalledWith('user-1', {
        fiscalYear: 2026,
        declaredAmountMinor: 123456,
        paidAmountMinor: 30000,
        currency: 'VES',
        filedOn: '2027-03-15',
        notes: 'Presentada en el SENIAT',
      });
    });
    // The section never guesses `igtf_account_ids`: `NULL` means “every
    // non-VES account counts”, so only the IGTF screen may write that column.
    expect(mockSaveSummary.mock.calls[0]).toHaveLength(2);
  });

  it('reports an amount it cannot read instead of saving a guess', async () => {
    render(<TaxDocuments year={2026} />);

    fireEvent.change(await screen.findByLabelText('Monto declarado'), {
      target: { value: 'mil' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar resumen' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Escribe un monto válido'
    );
    expect(mockSaveSummary).not.toHaveBeenCalled();
  });

  it('renders the stored summary and the stored papers', async () => {
    mockFetchSummary.mockResolvedValue({
      fiscalYear: 2026,
      declaredAmountMinor: 123456,
      paidAmountMinor: 30000,
      currency: 'VES',
      filedOn: '2027-03-15',
      notes: 'Presentada',
    });
    mockFetchDocuments.mockResolvedValue([storedDocument]);

    render(<TaxDocuments year={2026} />);

    expect(
      await screen.findByText('declaracion-islr-2026.pdf')
    ).toBeInTheDocument();
    const row = screen.getByText('declaracion-islr-2026.pdf').closest('li');
    expect(
      within(row as HTMLElement).getByText('Declaración')
    ).toBeInTheDocument();
    expect(within(row as HTMLElement).getByText('2 KB')).toBeInTheDocument();
    expect(screen.getByLabelText('Monto declarado')).toHaveValue('1234,56');
    expect(
      screen.getByText(/marcaste el año 2026 como declarado/)
    ).toBeInTheDocument();
  });

  it('refuses a file the bucket would reject', async () => {
    render(<TaxDocuments year={2026} />);

    const input = await screen.findByLabelText('Papel de la declaración');
    fireEvent.change(input, {
      target: {
        files: [
          new File(['x'], 'planilla.xlsx', {
            type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          }),
        ],
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Subir papel' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('PDF');
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('uploads the chosen paper for the shown fiscal year', async () => {
    render(<TaxDocuments year={2026} />);

    const file = new File(['%PDF'], 'retencion.pdf', {
      type: 'application/pdf',
    });
    fireEvent.change(await screen.findByLabelText('Papel de la declaración'), {
      target: { files: [file] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Subir papel' }));

    await waitFor(() => {
      expect(mockUpload).toHaveBeenCalledWith({
        userId: 'user-1',
        fiscalYear: 2026,
        kind: 'declaracion',
        file,
      });
    });
  });

  it('downloads through a short-lived signed URL', async () => {
    mockFetchDocuments.mockResolvedValue([storedDocument]);

    render(<TaxDocuments year={2026} />);

    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Descargar declaracion-islr-2026.pdf',
      })
    );

    await waitFor(() => {
      expect(mockSignedUrl).toHaveBeenCalledWith(
        'user-1/2026/1-declaracion-islr-2026.pdf'
      );
    });
  });

  it('deletes a paper only after the confirmation', async () => {
    mockFetchDocuments.mockResolvedValue([storedDocument]);

    render(<TaxDocuments year={2026} />);

    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Eliminar declaracion-islr-2026.pdf',
      })
    );

    // Asking is not deleting.
    expect(mockDelete).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Eliminar' }));

    await waitFor(() => {
      expect(mockDelete).toHaveBeenCalledWith({
        id: 'doc-1',
        storagePath: 'user-1/2026/1-declaracion-islr-2026.pdf',
      });
    });
    await waitFor(() => {
      expect(
        screen.getByText('Todavía no has guardado papeles de 2026.')
      ).toBeInTheDocument();
    });
  });

  it('keeps the papers visible when loading them failed', async () => {
    mockFetchDocuments.mockRejectedValue(new Error('boom'));

    render(<TaxDocuments year={2026} />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'No pudimos cargar tus papeles.'
    );
    // The summary form is still usable: the failure was the document list.
    expect(
      screen.getByRole('button', { name: 'Guardar resumen' })
    ).toBeEnabled();
  });
});
