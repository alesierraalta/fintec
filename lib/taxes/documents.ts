// «Guardar papeles de cada declaración» (#163): the per-year summary the user
// keeps of their declaration and the private receipts they attach to it.
//
// This module is pure: it validates what the user typed or chose and builds the
// storage path. Every amount is an integer minor unit of the summary currency,
// so nothing here ever multiplies or converts money into a float total.

import { parseAmountInput } from '@/lib/finance/quick-entry';
import { getCurrencyDecimals, toMinorUnits } from '@/lib/money';
import { isDayKey } from './reminders';

/**
 * Private bucket created by
 * `supabase/migrations/20261214120000_tax_documents.sql`. Objects live under
 * `<auth.uid()>/<fiscal_year>/...` and the storage policies compare that first
 * segment with `auth.uid()`, so the prefix is the access rule itself.
 */
export const TAX_DOCUMENT_BUCKET = 'tax-documents';

/**
 * Same cap and same accepted types the app already enforces for payment
 * receipts (lib/payment-orders/order-service.ts): a tax paper is accepted
 * exactly when a receipt would be.
 */
export const MAX_TAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

export const ALLOWED_TAX_DOCUMENT_MIME_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
] as const;

export type TaxDocumentKind = 'declaracion' | 'retencion' | 'pago' | 'otro';

export const TAX_DOCUMENT_KINDS = [
  'declaracion',
  'retencion',
  'pago',
  'otro',
] as const;

/** What each kind is called on the page. */
export const TAX_DOCUMENT_KIND_LABELS: Record<TaxDocumentKind, string> = {
  declaracion: 'Declaración',
  retencion: 'Comprobante de retención',
  pago: 'Comprobante de pago',
  otro: 'Otro',
};

export function isTaxDocumentKind(value: unknown): value is TaxDocumentKind {
  return (
    typeof value === 'string' &&
    (TAX_DOCUMENT_KINDS as readonly string[]).includes(value)
  );
}

// ---------------------------------------------------------------------------
// Declaration summary
// ---------------------------------------------------------------------------

export interface TaxDeclarationSummary {
  fiscalYear: number;
  /** `null` = the user has not recorded this amount (never an invented 0). */
  declaredAmountMinor: number | null;
  paidAmountMinor: number | null;
  currency: string;
  /** ISO day (`YYYY-MM-DD`) the return was filed, or `null` while unfiled. */
  filedOn: string | null;
  notes: string;
}

export function emptyDeclarationSummary(
  fiscalYear: number
): TaxDeclarationSummary {
  return {
    fiscalYear,
    declaredAmountMinor: null,
    paidAmountMinor: null,
    currency: 'VES',
    filedOn: null,
    notes: '',
  };
}

function toAmountMinor(value: unknown): number | null {
  if (typeof value !== 'number') return null;
  if (!Number.isSafeInteger(value)) return null;
  if (value < 0) return null;
  return value;
}

function toCurrencyCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return /^[A-Z]{3}$/.test(value) ? value : null;
}

/**
 * Turn a stored row into a summary. An unusable field falls back to its empty
 * value instead of throwing: a damaged row must not take the page down and it
 * must never be rendered as a real amount.
 */
export function normalizeTaxDeclarationSummary(
  fiscalYear: number,
  row: unknown
): TaxDeclarationSummary {
  const empty = emptyDeclarationSummary(fiscalYear);
  if (!row || typeof row !== 'object') return empty;

  const stored = row as Record<string, unknown>;

  return {
    fiscalYear,
    declaredAmountMinor: toAmountMinor(stored.declared_amount_minor),
    paidAmountMinor: toAmountMinor(stored.paid_amount_minor),
    currency: toCurrencyCode(stored.currency) ?? empty.currency,
    filedOn: isDayKey(stored.filed_on) ? stored.filed_on : null,
    notes: typeof stored.notes === 'string' ? stored.notes.trim() : '',
  };
}

export interface DeclarationSummaryDraft {
  declaredAmount: string;
  paidAmount: string;
  currency: string;
  filedOn: string;
  notes: string;
}

export interface DeclarationSummaryErrors {
  declaredAmount?: string;
  paidAmount?: string;
  currency?: string;
  filedOn?: string;
}

export interface DeclarationSummaryParseResult {
  /** `null` when at least one field cannot be accepted. */
  summary: TaxDeclarationSummary | null;
  errors: DeclarationSummaryErrors;
}

const INVALID_AMOUNT = 'Escribe un monto válido, por ejemplo 1.234,56.';

/** Parse one typed amount into exact minor units of `currencyCode`. */
function parseAmountMinor(
  raw: string,
  currencyCode: string
): { minor: number | null } | { error: string } {
  const text = raw.trim();
  // An amount the user left blank is "not recorded", not zero (S7).
  if (text === '') return { minor: null };

  const amount = parseAmountInput(text);
  if (amount === null) return { error: INVALID_AMOUNT };
  if (amount < 0) return { error: 'El monto no puede ser negativo.' };

  const decimals = getCurrencyDecimals(currencyCode);
  const scaled = amount * 10 ** decimals;
  // Rounding here would store a number the user never wrote (10,5 yenes).
  if (Math.abs(scaled - Math.round(scaled)) > 1e-9) {
    return {
      error: `La moneda ${currencyCode} no admite esa cantidad de decimales.`,
    };
  }

  return { minor: toMinorUnits(amount, currencyCode) };
}

/**
 * Validate the summary form. Every field is checked, so the form can mark all of
 * them at once instead of one round trip per mistake.
 */
export function parseDeclarationSummaryDraft(
  fiscalYear: number,
  draft: Partial<DeclarationSummaryDraft>
): DeclarationSummaryParseResult {
  const errors: DeclarationSummaryErrors = {};

  const currencyRaw = (draft.currency ?? 'VES').trim().toUpperCase();
  const currency = toCurrencyCode(currencyRaw);
  if (!currency) {
    errors.currency = 'Elige una moneda de tres letras, por ejemplo VES.';
  }
  const currencyCode = currency ?? 'VES';

  const declared = parseAmountMinor(draft.declaredAmount ?? '', currencyCode);
  if ('error' in declared) errors.declaredAmount = declared.error;

  const paid = parseAmountMinor(draft.paidAmount ?? '', currencyCode);
  if ('error' in paid) errors.paidAmount = paid.error;

  const filedOnRaw = (draft.filedOn ?? '').trim();
  // A return for 2025 is filed during 2026, so the day only has to be a real
  // day, not one inside the fiscal year.
  if (filedOnRaw !== '' && !isDayKey(filedOnRaw)) {
    errors.filedOn = 'Elige una fecha válida.';
  }

  if (Object.keys(errors).length > 0) {
    return { summary: null, errors };
  }

  return {
    summary: {
      fiscalYear,
      declaredAmountMinor: 'minor' in declared ? declared.minor : null,
      paidAmountMinor: 'minor' in paid ? paid.minor : null,
      currency: currencyCode,
      filedOn: filedOnRaw === '' ? null : filedOnRaw,
      notes: (draft.notes ?? '').trim(),
    },
    errors,
  };
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

export interface TaxDocumentFileLike {
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export type TaxDocumentFileValidation =
  | { ok: true }
  | { ok: false; error: string };

/**
 * The checks the browser makes before uploading. The bucket enforces the same
 * limits (`allowed_mime_types` and `file_size_limit`), so a bypassed check is
 * still refused by storage.
 */
export function validateTaxDocumentFile(
  file: TaxDocumentFileLike
): TaxDocumentFileValidation {
  if (!file.fileName || file.fileName.trim() === '') {
    return { ok: false, error: 'Elige un archivo.' };
  }

  if (
    typeof file.mimeType !== 'string' ||
    !(ALLOWED_TAX_DOCUMENT_MIME_TYPES as readonly string[]).includes(
      file.mimeType
    )
  ) {
    return { ok: false, error: 'Solo aceptamos PDF, JPG, PNG o WEBP.' };
  }

  if (typeof file.sizeBytes !== 'number' || !(file.sizeBytes > 0)) {
    return { ok: false, error: 'El archivo está vacío.' };
  }

  if (file.sizeBytes > MAX_TAX_DOCUMENT_BYTES) {
    return { ok: false, error: 'El archivo supera los 10 MB.' };
  }

  return { ok: true };
}

const FALLBACK_FILE_NAME = 'documento';
const MAX_SAFE_FILE_NAME_LENGTH = 80;

/**
 * Reduce a user-provided name to a safe object name: no directories, no
 * accents, no quotes or spaces, no leading dots. The extension is kept so the
 * signed download still opens with the right application.
 */
export function sanitizeTaxDocumentFileName(fileName: string): string {
  const base = String(fileName ?? '')
    .split(/[\\/]/)
    .pop();

  const safe = (base ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-.]+/, '')
    .slice(-MAX_SAFE_FILE_NAME_LENGTH);

  return safe === '' ? FALLBACK_FILE_NAME : safe;
}

export interface TaxDocumentStoragePathInput {
  userId: string;
  fiscalYear: number;
  fileName: string;
  /** Injectable clock, so the path is testable. */
  stamp?: number;
}

/** `<auth.uid()>/<fiscal_year>/<stamp>-<safe name>` — the path the policy reads. */
export function buildTaxDocumentStoragePath(
  input: TaxDocumentStoragePathInput
): string {
  const stamp = input.stamp ?? Date.now();
  const safeName = sanitizeTaxDocumentFileName(input.fileName);
  return `${input.userId}/${input.fiscalYear}/${stamp}-${safeName}`;
}

/**
 * A download link is only opened when it points at this project's own storage:
 * `window.open` on any other URL would redirect the user wherever that URL goes.
 */
export function isTrustedDownloadUrl(
  url: string,
  supabaseUrl: string | undefined = process.env.NEXT_PUBLIC_SUPABASE_URL
): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
      return false;
    if (!supabaseUrl) return false;

    return parsed.origin === new URL(supabaseUrl).origin;
  } catch {
    return false;
  }
}

/** Human-readable size for the document list. */
export function formatTaxDocumentSize(sizeBytes: number): string {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return '0 B';
  if (sizeBytes < 1024) return `${Math.round(sizeBytes)} B`;

  const kilobytes = sizeBytes / 1024;
  if (kilobytes < 1024) return `${Math.round(kilobytes)} KB`;

  return `${(kilobytes / 1024).toFixed(1).replace('.', ',')} MB`;
}
