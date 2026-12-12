'use client';

// «Guardar papeles de cada declaración» (#163). The section owns its data end
// to end — it loads and saves the year's summary and its receipts — so the page
// only passes the fiscal year it is showing and the IGTF selection it must not
// overwrite on the first save of the section.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, FileText, Loader2, Trash2, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/hooks/use-auth';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { fromMinorUnits, getCurrencyDecimals } from '@/lib/money';
import {
  ALLOWED_TAX_DOCUMENT_MIME_TYPES,
  TAX_DOCUMENT_KINDS,
  TAX_DOCUMENT_KIND_LABELS,
  emptyDeclarationSummary,
  formatTaxDocumentSize,
  isTrustedDownloadUrl,
  parseDeclarationSummaryDraft,
  validateTaxDocumentFile,
  type DeclarationSummaryDraft,
  type TaxDeclarationSummary,
  type TaxDocumentKind,
} from '@/lib/taxes/documents';
import {
  deleteTaxDocument,
  fetchTaxDeclarationSummary,
  fetchTaxDocuments,
  getTaxDocumentDownloadUrl,
  saveTaxDeclarationSummary,
  uploadTaxDocument,
  type TaxDocument,
} from '@/lib/taxes/documents/persistence';

export interface TaxDocumentsProps {
  /** Fiscal year the summary and the receipt list belong to. */
  year: number;
}

function amountInputValue(minor: number | null, currency: string): string {
  if (minor === null) return '';

  const decimals = getCurrencyDecimals(currency);
  return fromMinorUnits(minor, currency).toFixed(decimals).replace('.', ',');
}

function draftFromSummary(
  summary: TaxDeclarationSummary
): DeclarationSummaryDraft {
  return {
    declaredAmount: amountInputValue(
      summary.declaredAmountMinor,
      summary.currency
    ),
    paidAmount: amountInputValue(summary.paidAmountMinor, summary.currency),
    currency: summary.currency,
    filedOn: summary.filedOn ?? '',
    notes: summary.notes,
  };
}

export function TaxDocuments({ year }: TaxDocumentsProps) {
  const { user, baseCurrency } = useAuth();
  const userId = user?.id ?? null;
  const baseCurrencyCode = baseCurrency || 'USD';

  const [summary, setSummary] = useState<TaxDeclarationSummary>(() =>
    emptyDeclarationSummary(year)
  );
  const [draft, setDraft] = useState<DeclarationSummaryDraft>(() =>
    draftFromSummary(emptyDeclarationSummary(year))
  );
  const [documents, setDocuments] = useState<TaxDocument[]>([]);
  const [loaded, setLoaded] = useState(false);
  /**
   * `${userId}:${year}` of the summary that actually loaded. Only that draft
   * may be saved: while a load is pending or after it failed the fields still
   * hold defaults, and saving them would upsert over the stored row.
   */
  const [loadedSummaryKey, setLoadedSummaryKey] = useState<string | null>(null);
  /** The shown summary loaded for this very user and year. */
  const summaryReady = loadedSummaryKey === `${userId}:${year}`;
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [documentsError, setDocumentsError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [kind, setKind] = useState<TaxDocumentKind>('declaracion');
  const [file, setFile] = useState<File | null>(null);
  const [pendingDelete, setPendingDelete] = useState<TaxDocument | null>(null);
  const [deleting, setDeleting] = useState(false);
  /** The file input is uncontrolled: only a ref can empty it on a reset. */
  const fileInput = useRef<HTMLInputElement>(null);
  /** Ordering guard: two concurrent summary writes could land inverted. */
  const saveChain = useRef<Promise<unknown>>(Promise.resolve());
  /**
   * Ordering guard for the list: an overlapping load (first render, upload,
   * year change) must not replace the list with another year's papers.
   */
  const documentsRequest = useRef<{ id: number; key: string }>({
    id: 0,
    key: '',
  });
  /**
   * `${userId}:${year}` on screen right now: a completion that arrives after
   * the year changed belongs to a list nobody is showing.
   */
  const shownListKey = useRef('');

  const currencyOptions = useMemo(() => {
    const codes = Array.from(new Set(['VES', baseCurrencyCode]));
    return codes.map((code) => ({ value: code, label: code }));
  }, [baseCurrencyCode]);

  const loadDocuments = useCallback(
    async (fiscalYear: number) => {
      if (!userId) return;
      const key = `${userId}:${fiscalYear}`;
      // A late caller (an upload from the previous year) must not become the
      // newest request of the year now on screen.
      if (key !== shownListKey.current) return;
      const id = documentsRequest.current.id + 1;
      documentsRequest.current = { id, key };
      // Only the newest request for the shown user and year may land.
      const isCurrent = () =>
        shownListKey.current === key &&
        documentsRequest.current.id === id &&
        documentsRequest.current.key === key;
      try {
        const next = await fetchTaxDocuments(userId, fiscalYear);
        if (!isCurrent()) return;
        setDocuments(next);
        setDocumentsError(null);
      } catch {
        if (!isCurrent()) return;
        setDocumentsError('No pudimos cargar tus papeles.');
      }
    },
    [userId]
  );

  useEffect(() => {
    shownListKey.current = `${userId}:${year}`;

    // A new user, a new year or the end of the session owns a new draft, a new
    // list and a new form. The previous ones belong to someone else: they must
    // never stay on screen, be saved, or be uploaded from this session.
    setLoadedSummaryKey(null);
    setSummaryError(null);
    setDocumentsError(null);
    setFormError(null);
    setFileError(null);
    setSummary(emptyDeclarationSummary(year));
    setDraft(draftFromSummary(emptyDeclarationSummary(year)));
    setDocuments([]);
    setFile(null);
    setKind('declaracion');
    setPendingDelete(null);
    if (fileInput.current) fileInput.current.value = '';

    if (!userId) return;
    let cancelled = false;

    setLoaded(false);

    // The summary and the list are loaded independently: a failure in one must
    // not blank the other.
    fetchTaxDeclarationSummary(userId, year)
      .then((stored) => {
        if (cancelled) return;
        setSummary(stored);
        setDraft(draftFromSummary(stored));
        setLoadedSummaryKey(`${userId}:${year}`);
      })
      .catch(() => {
        if (cancelled) return;
        // Editing defaults that never came from the database would overwrite
        // what the user had saved.
        setSummaryError('No pudimos cargar el resumen de tu declaración.');
      })
      .finally(() => {
        if (!cancelled) setLoaded(true);
      });

    void loadDocuments(year);

    return () => {
      cancelled = true;
    };
  }, [loadDocuments, userId, year]);

  const updateDraft = useCallback((patch: Partial<DeclarationSummaryDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
  }, []);

  const saveSummary = useCallback(() => {
    if (!userId || !summaryReady) return;

    const { summary: next, errors } = parseDeclarationSummaryDraft(year, draft);
    if (!next) {
      setFormError(Object.values(errors)[0] ?? 'Revisa los datos.');
      return;
    }

    setFormError(null);
    setSaving(true);
    setSummary(next);
    setDraft(draftFromSummary(next));

    // Every write carries the whole summary, so one successful save repairs an
    // earlier failure.
    saveChain.current = saveChain.current
      .then(() => saveTaxDeclarationSummary(userId, next))
      .then(() => {
        toast.success('Resumen guardado');
      })
      .catch(() => {
        toast.error('No se pudo guardar el resumen');
      })
      .finally(() => {
        setSaving(false);
      });
  }, [draft, summaryReady, userId, year]);

  const upload = useCallback(async () => {
    if (!userId) return;
    const key = `${userId}:${year}`;
    // The selected file belongs to the user and year this callback was built
    // for: a file chosen while another account was on screen is never sent.
    if (!file || shownListKey.current !== key) {
      setFileError('Elige un archivo.');
      return;
    }

    const validation = validateTaxDocumentFile({
      fileName: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
    });
    if (!validation.ok) {
      setFileError(validation.error);
      return;
    }

    setFileError(null);
    setUploading(true);
    try {
      await uploadTaxDocument({ userId, fiscalYear: year, kind, file });
      // The upload belongs to a year the user has already left: refreshing the
      // list would show that year's papers over the ones now on screen.
      if (shownListKey.current === key) {
        setFile(null);
        await loadDocuments(year);
      }
      toast.success('Papel subido');
    } catch {
      toast.error('No se pudo subir el papel');
    } finally {
      setUploading(false);
    }
  }, [file, kind, loadDocuments, userId, year]);

  const download = useCallback(async (document: TaxDocument) => {
    try {
      const url = await getTaxDocumentDownloadUrl(document.storagePath);
      if (!isTrustedDownloadUrl(url)) {
        throw new Error('untrusted download url');
      }
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      toast.error('No se pudo abrir el papel');
    }
  }, []);

  const confirmDelete = useCallback(async () => {
    if (!pendingDelete) return;

    const target = pendingDelete;
    const key = shownListKey.current;
    setDeleting(true);
    try {
      await deleteTaxDocument({
        id: target.id,
        storagePath: target.storagePath,
      });
      // The list on screen may be another year's now: it never held this paper.
      if (shownListKey.current === key) {
        setDocuments((current) =>
          current.filter((document) => document.id !== target.id)
        );
      }
      setPendingDelete(null);
      toast.success('Papel eliminado');
    } catch {
      toast.error('No se pudo eliminar el papel');
    } finally {
      setDeleting(false);
    }
  }, [pendingDelete]);

  const isFiled = summary.filedOn !== null;

  return (
    <section className="rounded-2xl border border-border-primary bg-background-elevated p-5 shadow-sm">
      <div className="flex flex-wrap items-center gap-3">
        <div className="rounded-xl bg-primary/10 p-2 text-primary">
          <FileText className="h-5 w-5" aria-hidden="true" />
        </div>
        <h2 className="text-lg font-semibold text-text-primary">
          Guardar papeles de cada declaración
        </h2>
        {!loaded && (
          <Loader2
            className="h-4 w-4 animate-spin text-text-muted"
            aria-hidden="true"
          />
        )}
      </div>

      <p className="mt-2 text-sm text-text-muted">
        Anota lo que declaraste y lo que ya pagaste, y guarda los recaudos
        (planilla, comprobantes de retención y de pago) del año fiscal {year}.
        Solo tú puedes verlos o borrarlos.
      </p>

      {summaryError && (
        <p role="alert" className="mt-4 text-sm text-error-600">
          {summaryError}
        </p>
      )}

      <fieldset className="mt-4" disabled={saving || !summaryReady}>
        <legend className="text-sm font-medium text-text-primary">
          Resumen de la declaración de {year}
        </legend>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          <Input
            label="Monto declarado"
            inputMode="decimal"
            placeholder="0,00"
            value={draft.declaredAmount}
            onChange={(event) =>
              updateDraft({ declaredAmount: event.target.value })
            }
            hint="El monto que declaraste, en la moneda que elijas."
          />
          <Input
            label="Monto pagado"
            inputMode="decimal"
            placeholder="0,00"
            value={draft.paidAmount}
            onChange={(event) =>
              updateDraft({ paidAmount: event.target.value })
            }
            hint="Lo que ya pagaste de esa declaración."
          />
          <Select
            label="Moneda"
            value={draft.currency}
            onChange={(event) => updateDraft({ currency: event.target.value })}
            options={currencyOptions}
          />
          <Input
            label="Fecha de presentación"
            type="date"
            value={draft.filedOn}
            onChange={(event) => updateDraft({ filedOn: event.target.value })}
            hint="Déjala vacía mientras la declaración no esté presentada."
          />
        </div>

        <div className="mt-3">
          <label
            htmlFor={`tax-declaration-notes-${year}`}
            className="mb-2 block text-sm font-medium text-foreground"
          >
            Notas
          </label>
          <textarea
            id={`tax-declaration-notes-${year}`}
            value={draft.notes}
            onChange={(event) => updateDraft({ notes: event.target.value })}
            rows={2}
            placeholder="Número de planilla, oficina, observaciones..."
            className="focus-ring w-full rounded-xl border border-border/50 bg-card/60 px-3 py-2 text-base text-foreground shadow-lg md:text-sm"
          />
        </div>

        {formError && (
          <p role="alert" className="mt-2 text-xs text-error-600">
            {formError}
          </p>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={saveSummary}
            disabled={saving || !userId || !summaryReady}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-primary px-4 py-2 text-sm font-medium text-white shadow-sm transition-colors hover:bg-primary/90 disabled:opacity-60"
          >
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            Guardar resumen
          </button>
          {isFiled && (
            <span className="rounded-full bg-success-500/10 px-2 py-0.5 text-xs font-medium text-success-600">
              Declarada
            </span>
          )}
        </div>

        {isFiled && (
          <p className="mt-2 text-xs text-text-muted">
            {`Con esta fecha marcaste el año ${year} como declarado: tus recordatorios de ese año quedan resueltos.`}
          </p>
        )}
      </fieldset>

      <div className="mt-6 border-t border-border-primary/40 pt-5">
        <h3 className="text-sm font-medium text-text-primary">
          Papeles de {year}
        </h3>

        {documentsError && (
          <p role="alert" className="mt-2 text-sm text-error-600">
            {documentsError}
          </p>
        )}

        {documents.length === 0 ? (
          <p className="mt-2 text-sm text-text-secondary">
            {`Todavía no has guardado papeles de ${year}.`}
          </p>
        ) : (
          <ul className="mt-2 divide-y divide-border-primary/40">
            {documents.map((document) => (
              <li
                key={document.id}
                className="flex min-h-[44px] flex-wrap items-center justify-between gap-2 py-2"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm text-text-primary">
                    {document.fileName}
                  </p>
                  <p className="text-xs text-text-muted">
                    <span>{TAX_DOCUMENT_KIND_LABELS[document.kind]}</span>
                    {' · '}
                    <span>{formatTaxDocumentSize(document.sizeBytes)}</span>
                  </p>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void download(document)}
                    aria-label={`Descargar ${document.fileName}`}
                    className="rounded-lg p-2 text-text-muted transition-colors hover:bg-white/5 hover:text-text-primary"
                  >
                    <Download className="h-4 w-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setPendingDelete(document)}
                    aria-label={`Eliminar ${document.fileName}`}
                    className="rounded-lg p-2 text-text-muted transition-colors hover:bg-white/5 hover:text-error-500"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor={`tax-document-file-${year}`}
              className="mb-2 block text-sm font-medium text-foreground"
            >
              Papel de la declaración
            </label>
            <input
              id={`tax-document-file-${year}`}
              ref={fileInput}
              type="file"
              accept={ALLOWED_TAX_DOCUMENT_MIME_TYPES.join(',')}
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                setFileError(null);
              }}
              className="block w-full cursor-pointer rounded-xl border border-border/50 bg-card/60 px-3 py-2 text-sm text-foreground file:mr-3 file:rounded-lg file:border-0 file:bg-primary/10 file:px-3 file:py-1.5 file:text-sm file:text-primary"
            />
          </div>
          <Select
            label="Tipo de papel"
            value={kind}
            onChange={(event) => setKind(event.target.value as TaxDocumentKind)}
            options={TAX_DOCUMENT_KINDS.map((value) => ({
              value,
              label: TAX_DOCUMENT_KIND_LABELS[value],
            }))}
          />
        </div>

        {fileError && (
          <p role="alert" className="mt-2 text-xs text-error-600">
            {fileError}
          </p>
        )}

        <button
          type="button"
          onClick={() => void upload()}
          disabled={uploading || !userId}
          className="mt-3 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-primary px-4 py-2 text-sm font-medium text-white shadow-sm transition-colors hover:bg-primary/90 disabled:opacity-60"
        >
          {uploading ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <Upload className="h-4 w-4" aria-hidden="true" />
          )}
          Subir papel
        </button>

        <p className="mt-3 text-xs text-text-muted">
          PDF, JPG, PNG o WEBP de hasta 10 MB. Los archivos son privados y se
          descargan con un enlace temporal.
        </p>
      </div>

      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setPendingDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Eliminar papel</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete
                ? `Se borrará «${pendingDelete.fileName}» de ${year}. Esta acción no se puede deshacer.`
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void confirmDelete()}
              disabled={deleting}
            >
              Eliminar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
