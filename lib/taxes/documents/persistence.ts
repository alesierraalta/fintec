'use client';

// Persistence for «Guardar papeles de cada declaración» (#163).
//
//   * the summary of the year lives in `public.tax_declarations`, one row per
//     owner and fiscal year;
//   * the receipts live as objects of the private `tax-documents` bucket and
//     their metadata in `public.tax_documents`;
//   * both tables are gated by `auth.uid() = user_id`, so the browser client
//     reads and writes them directly.
//
// The files never get a public URL: downloads go through a short-lived signed
// URL, and the storage policies only let the owner create one for its own
// folder.

import { createClient } from '@/lib/supabase/client';
import {
  TAX_DOCUMENT_BUCKET,
  buildTaxDocumentStoragePath,
  isTaxDocumentKind,
  normalizeTaxDeclarationSummary,
  validateTaxDocumentFile,
  type TaxDeclarationSummary,
  type TaxDocumentKind,
} from '@/lib/taxes/documents';

const DECLARATIONS_TABLE = 'tax_declarations';
const DOCUMENTS_TABLE = 'tax_documents';
const SETTINGS_TABLE = 'tax_settings';

/** Long enough to open the file, short enough to be a one-off link. */
const DOWNLOAD_URL_TTL_SECONDS = 60;

export interface TaxDocument {
  id: string;
  fiscalYear: number;
  kind: TaxDocumentKind;
  fileName: string;
  storagePath: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}

interface TaxDocumentRow {
  id?: string | null;
  fiscal_year?: number | null;
  kind?: string | null;
  file_name?: string | null;
  storage_path?: string | null;
  mime_type?: string | null;
  size_bytes?: number | null;
  created_at?: string | null;
}

export async function fetchTaxDeclarationSummary(
  userId: string,
  fiscalYear: number
): Promise<TaxDeclarationSummary> {
  const supabase = createClient();
  const { data, error } = await supabase
    .from(DECLARATIONS_TABLE)
    .select(
      'declared_amount_minor, paid_amount_minor, currency, filed_on, notes'
    )
    .eq('user_id', userId)
    .eq('fiscal_year', fiscalYear)
    .maybeSingle();

  if (error) {
    throw new Error(`Could not load the tax declaration: ${error.message}`);
  }

  return normalizeTaxDeclarationSummary(fiscalYear, data);
}

/**
 * Save the summary of one fiscal year.
 *
 * Filing the summary also marks the year declared in
 * `public.tax_settings.declared_years`, because that is the flag the deadline
 * reminders (#162) read to stop warning about a year that is already filed.
 * The merge happens here rather than in a database trigger: `tax_settings` holds
 * one row per user and owns the IGTF selection too, and only the IGTF screen may
 * write `igtf_account_ids`. A write from this section would have to guess that
 * selection; `NULL` there means "every non-VES account counts", so this save
 * never touches the column and leaves the default intact.
 *
 * Unfiling does not remove the year: the "Ya declaré el ISLR" toggle of the
 * reminders section owns that answer, and clearing a date must not silently
 * re-arm reminders the user already resolved.
 */
export async function saveTaxDeclarationSummary(
  userId: string,
  summary: TaxDeclarationSummary
): Promise<void> {
  const supabase = createClient();
  const { error } = await supabase.from(DECLARATIONS_TABLE).upsert(
    {
      user_id: userId,
      fiscal_year: summary.fiscalYear,
      declared_amount_minor: summary.declaredAmountMinor,
      paid_amount_minor: summary.paidAmountMinor,
      currency: summary.currency,
      filed_on: summary.filedOn,
      notes: summary.notes,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id,fiscal_year' }
  );

  if (error) {
    throw new Error(`Could not save the tax declaration: ${error.message}`);
  }

  if (summary.filedOn === null) return;

  // Read-modify-write: writing `[fiscalYear]` alone would drop every other
  // declared year and re-arm their reminders.
  const { data: settings, error: settingsError } = await supabase
    .from(SETTINGS_TABLE)
    .select('declared_years')
    .eq('user_id', userId)
    .maybeSingle();

  if (settingsError) {
    throw new Error(
      `Could not load the declared years: ${settingsError.message}`
    );
  }

  const stored = (settings as { declared_years?: unknown } | null)
    ?.declared_years;
  const declaredYears = Array.isArray(stored)
    ? stored.filter((year): year is number => Number.isInteger(year))
    : [];

  const nextYears = Array.from(
    new Set([...declaredYears, summary.fiscalYear])
  ).sort((a, b) => a - b);

  const payload: Record<string, unknown> = {
    user_id: userId,
    declared_years: nextYears,
    updated_at: new Date().toISOString(),
  };

  const { error: upsertError } = await supabase
    .from(SETTINGS_TABLE)
    .upsert(payload, { onConflict: 'user_id' });

  if (upsertError) {
    throw new Error(
      `Could not mark the year as declared: ${upsertError.message}`
    );
  }
}

function toTaxDocument(row: TaxDocumentRow): TaxDocument | null {
  if (
    typeof row.id !== 'string' ||
    typeof row.storage_path !== 'string' ||
    typeof row.file_name !== 'string' ||
    typeof row.mime_type !== 'string' ||
    typeof row.size_bytes !== 'number' ||
    typeof row.fiscal_year !== 'number' ||
    !isTaxDocumentKind(row.kind)
  ) {
    return null;
  }

  return {
    id: row.id,
    fiscalYear: row.fiscal_year,
    kind: row.kind,
    fileName: row.file_name,
    storagePath: row.storage_path,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at ?? '',
  };
}

export async function fetchTaxDocuments(
  userId: string,
  fiscalYear: number
): Promise<TaxDocument[]> {
  const supabase = createClient();
  const { data, error } = await supabase
    .from(DOCUMENTS_TABLE)
    .select(
      'id, fiscal_year, kind, file_name, storage_path, mime_type, size_bytes, created_at'
    )
    .eq('user_id', userId)
    .eq('fiscal_year', fiscalYear)
    .order('created_at', { ascending: false });

  if (error) {
    throw new Error(`Could not load the tax documents: ${error.message}`);
  }

  return ((data ?? []) as TaxDocumentRow[])
    .map(toTaxDocument)
    .filter((document): document is TaxDocument => document !== null);
}

export interface UploadTaxDocumentInput {
  userId: string;
  fiscalYear: number;
  kind: TaxDocumentKind;
  file: File;
}

/**
 * Upload one receipt and record it.
 *
 * The object is written first and the row second: if the row cannot be written
 * the object is removed again, because a file nobody points at can neither be
 * listed nor deleted from the page.
 */
export async function uploadTaxDocument(
  input: UploadTaxDocumentInput
): Promise<void> {
  const validation = validateTaxDocumentFile({
    fileName: input.file.name,
    mimeType: input.file.type,
    sizeBytes: input.file.size,
  });
  if (!validation.ok) {
    throw new Error(validation.error);
  }

  const path = buildTaxDocumentStoragePath({
    userId: input.userId,
    fiscalYear: input.fiscalYear,
    fileName: input.file.name,
  });

  const supabase = createClient();
  const { error: uploadError } = await supabase.storage
    .from(TAX_DOCUMENT_BUCKET)
    .upload(path, input.file, {
      contentType: input.file.type,
      upsert: false,
    });

  if (uploadError) {
    throw new Error(`Could not upload the file: ${uploadError.message}`);
  }

  const { error: insertError } = await supabase.from(DOCUMENTS_TABLE).insert({
    user_id: input.userId,
    fiscal_year: input.fiscalYear,
    kind: input.kind,
    file_name: input.file.name,
    storage_path: path,
    mime_type: input.file.type,
    size_bytes: input.file.size,
  });

  if (insertError) {
    await supabase.storage.from(TAX_DOCUMENT_BUCKET).remove([path]);
    throw new Error(insertError.message);
  }
}

/** Short-lived link to one of the owner's own receipts. */
export async function getTaxDocumentDownloadUrl(
  storagePath: string,
  expiresInSeconds: number = DOWNLOAD_URL_TTL_SECONDS
): Promise<string> {
  const supabase = createClient();
  const { data, error } = await supabase.storage
    .from(TAX_DOCUMENT_BUCKET)
    .createSignedUrl(storagePath, expiresInSeconds);

  if (error || !data?.signedUrl) {
    throw new Error(
      `Could not open the file: ${error?.message ?? 'no signed url'}`
    );
  }

  return data.signedUrl;
}

export interface DeleteTaxDocumentInput {
  id: string;
  storagePath: string;
}

/**
 * Delete a receipt: the object first, then its row. If the row survives the
 * object, the list still shows an entry the user can delete again; the other
 * order would leave a file nothing points at.
 */
export async function deleteTaxDocument(
  input: DeleteTaxDocumentInput
): Promise<void> {
  const supabase = createClient();
  const { error: storageError } = await supabase.storage
    .from(TAX_DOCUMENT_BUCKET)
    .remove([input.storagePath]);

  if (storageError) {
    throw new Error(`Could not delete the file: ${storageError.message}`);
  }

  const { error } = await supabase
    .from(DOCUMENTS_TABLE)
    .delete()
    .eq('id', input.id);

  if (error) {
    throw new Error(`Could not delete the document: ${error.message}`);
  }
}
