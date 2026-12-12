import {
  ALLOWED_TAX_DOCUMENT_MIME_TYPES,
  MAX_TAX_DOCUMENT_BYTES,
  TAX_DOCUMENT_BUCKET,
  buildTaxDocumentStoragePath,
  emptyDeclarationSummary,
  formatTaxDocumentSize,
  isTaxDocumentKind,
  isTrustedDownloadUrl,
  normalizeTaxDeclarationSummary,
  parseDeclarationSummaryDraft,
  sanitizeTaxDocumentFileName,
  validateTaxDocumentFile,
} from '@/lib/taxes/documents';

describe('tax documents (#163)', () => {
  describe('upload validation', () => {
    it('accepts the types and the size the app already stores', () => {
      // Same cap and types as the existing payment-receipt upload
      // (lib/payment-orders/order-service.ts), so the section does not invent a
      // second set of limits.
      expect(MAX_TAX_DOCUMENT_BYTES).toBe(10 * 1024 * 1024);
      expect([...ALLOWED_TAX_DOCUMENT_MIME_TYPES]).toEqual([
        'application/pdf',
        'image/jpeg',
        'image/jpg',
        'image/png',
        'image/webp',
      ]);

      for (const mimeType of ALLOWED_TAX_DOCUMENT_MIME_TYPES) {
        expect(
          validateTaxDocumentFile({
            fileName: 'comprobante.pdf',
            mimeType,
            sizeBytes: 1024,
          })
        ).toEqual({ ok: true });
      }
    });

    it('rejects a type that is not a receipt', () => {
      const result = validateTaxDocumentFile({
        fileName: 'planilla.xlsx',
        mimeType:
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: 1024,
      });

      expect(result.ok).toBe(false);
      expect(!result.ok && result.error).toContain('PDF');
    });

    it('rejects an empty file and one over the cap', () => {
      const empty = validateTaxDocumentFile({
        fileName: 'comprobante.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 0,
      });
      expect(empty.ok).toBe(false);

      const tooBig = validateTaxDocumentFile({
        fileName: 'comprobante.pdf',
        mimeType: 'application/pdf',
        sizeBytes: MAX_TAX_DOCUMENT_BYTES + 1,
      });
      expect(tooBig.ok).toBe(false);
      expect(!tooBig.ok && tooBig.error).toContain('10 MB');

      // The cap is inclusive: a file of exactly 10 MB is still accepted.
      expect(
        validateTaxDocumentFile({
          fileName: 'comprobante.pdf',
          mimeType: 'application/pdf',
          sizeBytes: MAX_TAX_DOCUMENT_BYTES,
        })
      ).toEqual({ ok: true });
    });

    it('rejects a file with no name', () => {
      expect(
        validateTaxDocumentFile({
          fileName: '   ',
          mimeType: 'application/pdf',
          sizeBytes: 10,
        }).ok
      ).toBe(false);
    });
  });

  describe('storage path', () => {
    it('keeps every object under the owner prefix', () => {
      const path = buildTaxDocumentStoragePath({
        userId: 'user-1',
        fiscalYear: 2026,
        fileName: 'Declaración ISLR 2026.pdf',
        stamp: 1735689600000,
      });

      // The bucket policy compares `storage.foldername(name)[1]` with
      // `auth.uid()`, so the first segment must be the owner id.
      expect(path.split('/')[0]).toBe('user-1');
      expect(path.split('/')[1]).toBe('2026');
      expect(path).toBe('user-1/2026/1735689600000-Declaracion-ISLR-2026.pdf');
    });

    it('strips directories, accents and unsafe characters', () => {
      expect(sanitizeTaxDocumentFileName('../../etc/passwd')).toBe('passwd');
      expect(sanitizeTaxDocumentFileName('factura ñandú (1).PNG')).toBe(
        'factura-nandu-1-.PNG'
      );
      expect(sanitizeTaxDocumentFileName('..')).toBe('documento');
      expect(sanitizeTaxDocumentFileName('')).toBe('documento');

      // No name can escape the year folder or inject a path separator.
      const path = buildTaxDocumentStoragePath({
        userId: 'user-1',
        fiscalYear: 2026,
        fileName: '../../../user-2/robado.pdf',
        stamp: 1,
      });
      expect(path).toBe('user-1/2026/1-robado.pdf');
      expect(path.split('/')).toHaveLength(3);
    });
  });

  describe('declaration summary', () => {
    it('starts empty instead of inventing zero amounts', () => {
      expect(emptyDeclarationSummary(2026)).toEqual({
        fiscalYear: 2026,
        declaredAmountMinor: null,
        paidAmountMinor: null,
        currency: 'VES',
        filedOn: null,
        notes: '',
      });
    });

    it('turns a stored row into a summary', () => {
      expect(
        normalizeTaxDeclarationSummary(2026, {
          declared_amount_minor: 123456,
          paid_amount_minor: null,
          currency: 'USD',
          filed_on: '2027-03-15',
          notes: '  Presentada en el SENIAT  ',
        })
      ).toEqual({
        fiscalYear: 2026,
        declaredAmountMinor: 123456,
        paidAmountMinor: null,
        currency: 'USD',
        filedOn: '2027-03-15',
        notes: 'Presentada en el SENIAT',
      });
    });

    it('falls back to an empty summary for an unusable stored row', () => {
      expect(normalizeTaxDeclarationSummary(2026, null)).toEqual(
        emptyDeclarationSummary(2026)
      );
      expect(
        normalizeTaxDeclarationSummary(2026, {
          declared_amount_minor: -5,
          paid_amount_minor: 12.5,
          currency: 'bs',
          filed_on: '15/03/2027',
          notes: 42,
        })
      ).toEqual(emptyDeclarationSummary(2026));
    });

    it('parses the amounts the user typed as exact minor units', () => {
      const { summary, errors } = parseDeclarationSummaryDraft(2026, {
        declaredAmount: '1.234,56',
        paidAmount: '300',
        currency: 'VES',
        filedOn: '2027-03-15',
        notes: '  Con recaudos  ',
      });

      expect(errors).toEqual({});
      expect(summary).toEqual({
        fiscalYear: 2026,
        // "1.234,56" is 1234,56 bolívares, not 123456,00.
        declaredAmountMinor: 123456,
        paidAmountMinor: 30000,
        currency: 'VES',
        filedOn: '2027-03-15',
        notes: 'Con recaudos',
      });
    });

    it('leaves an amount the user did not fill in as unrecorded', () => {
      const { summary, errors } = parseDeclarationSummaryDraft(2026, {
        declaredAmount: '',
        paidAmount: '  ',
        currency: 'USD',
        filedOn: '',
        notes: '',
      });

      expect(errors).toEqual({});
      expect(summary).toEqual({
        fiscalYear: 2026,
        declaredAmountMinor: null,
        paidAmountMinor: null,
        currency: 'USD',
        filedOn: null,
        notes: '',
      });
    });

    it('scales the amount by the currency it is declared in', () => {
      const { summary } = parseDeclarationSummaryDraft(2026, {
        declaredAmount: '10,5',
        paidAmount: '',
        currency: 'JPY',
        filedOn: '',
        notes: '',
      });

      // The yen has no minor unit: 10,5 is not representable and is rejected
      // rather than silently stored as 10.
      expect(summary).toBeNull();
    });

    it('reports every field it cannot accept', () => {
      const { summary, errors } = parseDeclarationSummaryDraft(2026, {
        declaredAmount: 'mil',
        paidAmount: '-20',
        currency: 'bolivares',
        filedOn: '2027-02-30',
        notes: '',
      });

      expect(summary).toBeNull();
      expect(errors.declaredAmount).toBeTruthy();
      expect(errors.paidAmount).toBeTruthy();
      expect(errors.currency).toBeTruthy();
      expect(errors.filedOn).toBeTruthy();
    });

    it('accepts a filing date in the year after the fiscal year', () => {
      const { errors } = parseDeclarationSummaryDraft(2025, {
        declaredAmount: '',
        paidAmount: '',
        currency: 'VES',
        filedOn: '2026-03-31',
        notes: '',
      });

      expect(errors).toEqual({});
    });
  });

  describe('document helpers', () => {
    it('only accepts the kinds the list can label', () => {
      expect(isTaxDocumentKind('declaracion')).toBe(true);
      expect(isTaxDocumentKind('retencion')).toBe(true);
      expect(isTaxDocumentKind('pago')).toBe(true);
      expect(isTaxDocumentKind('otro')).toBe(true);
      expect(isTaxDocumentKind('factura')).toBe(false);
      expect(isTaxDocumentKind(null)).toBe(false);
    });

    it('names the bucket the migration creates', () => {
      expect(TAX_DOCUMENT_BUCKET).toBe('tax-documents');
    });

    it('shows a readable size', () => {
      expect(formatTaxDocumentSize(512)).toBe('512 B');
      expect(formatTaxDocumentSize(2048)).toBe('2 KB');
      expect(formatTaxDocumentSize(1024 * 1024 * 2.5)).toBe('2,5 MB');
    });

    it('only opens a download link of this project', () => {
      const projectUrl = 'https://project.supabase.co';

      expect(
        isTrustedDownloadUrl(
          'https://project.supabase.co/storage/v1/object/sign/tax-documents/a.pdf?token=1',
          projectUrl
        )
      ).toBe(true);
      // A signed link is only ever opened against our own storage: anything
      // else would turn the download button into an open redirect.
      expect(
        isTrustedDownloadUrl('https://evil.example/a.pdf', projectUrl)
      ).toBe(false);
      expect(isTrustedDownloadUrl('javascript:alert(1)', projectUrl)).toBe(
        false
      );
      expect(isTrustedDownloadUrl('not a url', projectUrl)).toBe(false);
    });
  });
});
