// Persistence of the declaration summary and the receipts (#163).
//
// The summary is written to `public.tax_declarations` (one row per owner and
// fiscal year). Filing a summary must also mark the year declared in
// `public.tax_settings.declared_years`, because that is what the deadline
// reminders (#162) read to stop warning about a year that is already filed.
//
// These tests drive the Supabase client through a scripted fake: what matters
// here is the shape of the writes (snake_case columns, the upsert key, the
// merge rule of `declared_years`) and the order they happen in.

import { emptyDeclarationSummary } from '@/lib/taxes/documents';
import {
  deleteTaxDocument,
  fetchTaxDeclarationSummary,
  saveTaxDeclarationSummary,
  uploadTaxDocument,
} from '@/lib/taxes/documents/persistence';

interface FakeCall {
  target: string;
  op: string;
  args: unknown[];
}

type Handler = (call: FakeCall) => unknown;

function createFakeClient(handlers: Record<string, Handler>) {
  const calls: FakeCall[] = [];

  const builderFor = (target: string) => {
    const chainCalls: FakeCall[] = [];
    const builder: Record<string, unknown> = {};

    for (const op of [
      'select',
      'insert',
      'upsert',
      'update',
      'delete',
      'eq',
      'maybeSingle',
      'single',
      'order',
      'upload',
      'remove',
    ]) {
      builder[op] = (...args: unknown[]) => {
        const call = { target, op, args };
        calls.push(call);
        chainCalls.push(call);
        return builder;
      };
    }

    // This object is deliberately awaitable so the production code can `await`
    // the Supabase query chain; a real Promise could not keep chaining.
    // oxlint-disable-next-line unicorn/no-thenable
    Object.defineProperty(builder, 'then', {
      value: (
        resolve: (value: unknown) => unknown,
        reject: (reason: unknown) => unknown
      ) => {
        const last = chainCalls[chainCalls.length - 1];
        const handler = handlers[`${target}.${last.op}`];
        try {
          return Promise.resolve(
            handler ? handler(last) : { data: null, error: null }
          ).then(resolve, reject);
        } catch (error) {
          return Promise.reject(error).then(resolve, reject);
        }
      },
    });

    return builder;
  };

  const client = {
    from: (table: string) => builderFor(table),
    storage: {
      from: (bucket: string) => builderFor(`storage:${bucket}`),
    },
  };

  return { client, calls };
}

let mockFake: ReturnType<typeof createFakeClient>;

jest.mock('@/lib/supabase/client', () => ({
  createClient: () => mockFake.client,
}));

function callsFor(target: string, op: string): FakeCall[] {
  return mockFake.calls.filter(
    (call) => call.target === target && call.op === op
  );
}

describe('tax documents persistence', () => {
  it('reads the summary of the shown fiscal year', async () => {
    mockFake = createFakeClient({
      'tax_declarations.maybeSingle': () => ({
        data: {
          declared_amount_minor: 123456,
          paid_amount_minor: null,
          currency: 'VES',
          filed_on: '2027-03-15',
          notes: 'Presentada',
        },
        error: null,
      }),
    });

    const summary = await fetchTaxDeclarationSummary('user-1', 2026);

    expect(summary).toEqual({
      fiscalYear: 2026,
      declaredAmountMinor: 123456,
      paidAmountMinor: null,
      currency: 'VES',
      filedOn: '2027-03-15',
      notes: 'Presentada',
    });
    expect(callsFor('tax_declarations', 'eq')[0].args).toEqual([
      'user_id',
      'user-1',
    ]);
    expect(callsFor('tax_declarations', 'eq')[1].args).toEqual([
      'fiscal_year',
      2026,
    ]);
  });

  it('returns an empty summary when the year has none', async () => {
    mockFake = createFakeClient({
      'tax_declarations.maybeSingle': () => ({ data: null, error: null }),
    });

    expect(await fetchTaxDeclarationSummary('user-1', 2026)).toEqual(
      emptyDeclarationSummary(2026)
    );
  });

  it('upserts the summary on the owner and year pair', async () => {
    mockFake = createFakeClient({
      'tax_settings.maybeSingle': () => ({
        data: { declared_years: [] },
        error: null,
      }),
    });

    await saveTaxDeclarationSummary('user-1', {
      fiscalYear: 2026,
      declaredAmountMinor: 123456,
      paidAmountMinor: null,
      currency: 'VES',
      filedOn: null,
      notes: 'Borrador',
    });

    const upsert = callsFor('tax_declarations', 'upsert')[0];
    expect(upsert.args[0]).toEqual({
      user_id: 'user-1',
      fiscal_year: 2026,
      declared_amount_minor: 123456,
      paid_amount_minor: null,
      currency: 'VES',
      filed_on: null,
      notes: 'Borrador',
      updated_at: expect.any(String),
    });
    expect(upsert.args[1]).toEqual({ onConflict: 'user_id,fiscal_year' });
  });

  it('does not touch the declared years of a year that is not filed', async () => {
    mockFake = createFakeClient({});

    await saveTaxDeclarationSummary('user-1', {
      fiscalYear: 2026,
      declaredAmountMinor: null,
      paidAmountMinor: null,
      currency: 'VES',
      filedOn: null,
      notes: '',
    });

    expect(callsFor('tax_settings', 'upsert')).toHaveLength(0);
  });

  it('marks the filed year declared without dropping the other years', async () => {
    mockFake = createFakeClient({
      'tax_settings.maybeSingle': () => ({
        data: { declared_years: [2025] },
        error: null,
      }),
    });

    await saveTaxDeclarationSummary('user-1', {
      fiscalYear: 2026,
      declaredAmountMinor: 123456,
      paidAmountMinor: 30000,
      currency: 'VES',
      filedOn: '2027-03-15',
      notes: '',
    });

    const settingsUpsert = callsFor('tax_settings', 'upsert')[0];
    expect(settingsUpsert.args[0]).toEqual({
      user_id: 'user-1',
      // 2025 stays: a blind write of `[2026]` would re-arm its reminders.
      declared_years: [2025, 2026],
      updated_at: expect.any(String),
    });
    // `NULL` in `igtf_account_ids` means "every non-VES account counts", so
    // this save must leave the column untouched instead of guessing a choice.
    expect(settingsUpsert.args[0]).not.toHaveProperty('igtf_account_ids');
    // The summary lands before the settings row observes it.
    expect(mockFake.calls[0].target).toBe('tax_declarations');
  });

  it('leaves the IGTF selection alone when the settings row exists', async () => {
    mockFake = createFakeClient({
      'tax_settings.maybeSingle': () => ({
        data: { declared_years: [2026] },
        error: null,
      }),
    });

    await saveTaxDeclarationSummary('user-1', {
      fiscalYear: 2026,
      declaredAmountMinor: null,
      paidAmountMinor: null,
      currency: 'VES',
      filedOn: '2027-03-15',
      notes: '',
    });

    const settingsUpsert = callsFor('tax_settings', 'upsert')[0];
    expect(settingsUpsert.args[0]).not.toHaveProperty('igtf_account_ids');
  });

  it('uploads the object under the owner prefix and records it', async () => {
    mockFake = createFakeClient({});
    const file = new File(['%PDF'], 'Retención 2026.pdf', {
      type: 'application/pdf',
    });

    await uploadTaxDocument({
      userId: 'user-1',
      fiscalYear: 2026,
      kind: 'retencion',
      file,
    });

    const upload = callsFor('storage:tax-documents', 'upload')[0];
    const path = upload.args[0] as string;
    expect(path.startsWith('user-1/2026/')).toBe(true);
    expect(path.endsWith('-Retencion-2026.pdf')).toBe(true);
    expect(upload.args[1]).toBe(file);
    expect(upload.args[2]).toEqual({
      contentType: 'application/pdf',
      upsert: false,
    });

    const insert = callsFor('tax_documents', 'insert')[0];
    expect(insert.args[0]).toEqual({
      user_id: 'user-1',
      fiscal_year: 2026,
      kind: 'retencion',
      file_name: 'Retención 2026.pdf',
      storage_path: path,
      mime_type: 'application/pdf',
      size_bytes: file.size,
    });
  });

  it('removes the uploaded object when its row cannot be written', async () => {
    mockFake = createFakeClient({
      'tax_documents.insert': () => ({
        error: { message: 'insert refused' },
      }),
    });

    await expect(
      uploadTaxDocument({
        userId: 'user-1',
        fiscalYear: 2026,
        kind: 'pago',
        file: new File(['%PDF'], 'pago.pdf', { type: 'application/pdf' }),
      })
    ).rejects.toThrow('insert refused');

    // Otherwise the file would stay in the bucket with nothing pointing at it,
    // and the user could neither see nor delete it.
    const removed = callsFor('storage:tax-documents', 'remove')[0];
    expect(removed.args[0]).toHaveLength(1);
  });

  it('deletes the object before its metadata row', async () => {
    mockFake = createFakeClient({});

    await deleteTaxDocument({
      id: 'doc-1',
      storagePath: 'user-1/2026/1-pago.pdf',
    });

    expect(mockFake.calls.map((call) => `${call.target}.${call.op}`)).toEqual([
      'storage:tax-documents.remove',
      'tax_documents.delete',
      'tax_documents.eq',
    ]);
  });
});
