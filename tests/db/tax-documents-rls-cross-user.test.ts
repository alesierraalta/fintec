import type { SupabaseClient } from '@supabase/supabase-js';
import {
  EVAL_FIXTURE_PASSWORD,
  fixtureEmail,
  seedEvalDataset,
} from '@/evals/fixtures/seed';
import { teardownEvalDataset } from '@/evals/fixtures/teardown';
import {
  createServiceRoleClient,
  createUserSessionClient,
} from './support/auth-client';
import { purgeUserTaxDocuments } from '@/lib/legal/user-data';

/**
 * Cross-user denial for «Guardar papeles de cada declaración» (#163).
 *
 * The promise of S6 is that no other user can read or delete the receipts and
 * the summary of a declaration. The guarantee lives in
 * supabase/migrations/20261214120000_tax_documents.sql:
 *
 *   * `public.tax_declarations` and `public.tax_documents` are owner-only on
 *     every operation (`auth.uid() = user_id`), and
 *   * the private `tax-documents` bucket only lets a session touch objects whose
 *     first path segment is its own `auth.uid()`.
 *
 * Every assertion below uses REAL signed-in user clients: the service role
 * bypasses RLS and would pass without proving anything. The positive controls
 * (the owner can read and delete their own data) keep a broken policy from
 * passing vacuously.
 */

const BUCKET = 'tax-documents';
const OWNER_KEY = 'rls-taxdoc-owner';
const OTHER_KEY = 'rls-taxdoc-other';

function pdfBytes(): Blob {
  return new Blob([Buffer.from('%PDF-1.4 fixture tax receipt')], {
    type: 'application/pdf',
  });
}

describe('tax documents cross-user RLS enforcement (#163)', () => {
  const serviceClient = createServiceRoleClient();
  let ownerClient: SupabaseClient;
  let otherClient: SupabaseClient;
  let ownerId: string;
  let otherId: string;
  let ownerStoragePath: string;
  let ownerDeclarationId: string;
  let ownerDocumentId: string;

  beforeAll(async () => {
    const owner = await seedEvalDataset(serviceClient, { userKey: OWNER_KEY });
    const other = await seedEvalDataset(serviceClient, { userKey: OTHER_KEY });
    ownerId = owner.userId;
    otherId = other.userId;

    ownerClient = await createUserSessionClient(
      fixtureEmail(OWNER_KEY),
      EVAL_FIXTURE_PASSWORD
    );
    otherClient = await createUserSessionClient(
      fixtureEmail(OTHER_KEY),
      EVAL_FIXTURE_PASSWORD
    );

    // The owner records their own summary and one receipt through their own
    // session: the owner policies must allow it.
    const { data: declaration, error: declarationError } = await ownerClient
      .from('tax_declarations')
      .insert({
        user_id: ownerId,
        fiscal_year: 2026,
        declared_amount_minor: 500000,
        paid_amount_minor: 125000,
        currency: 'VES',
        filed_on: '2027-03-15',
        notes: 'Presentada en el SENIAT',
      })
      .select('id')
      .single();
    if (declarationError || !declaration) {
      throw new Error(
        `tax documents RLS test: owner could not insert their summary: ${declarationError?.message}`
      );
    }
    ownerDeclarationId = declaration.id as string;

    ownerStoragePath = `${ownerId}/2026/fixture-receipt.pdf`;
    const { error: uploadError } = await ownerClient.storage
      .from(BUCKET)
      .upload(ownerStoragePath, pdfBytes(), {
        contentType: 'application/pdf',
        upsert: true,
      });
    if (uploadError) {
      throw new Error(
        `tax documents RLS test: owner could not upload their receipt: ${uploadError.message}`
      );
    }

    const { data: document, error: documentError } = await ownerClient
      .from('tax_documents')
      .insert({
        user_id: ownerId,
        fiscal_year: 2026,
        kind: 'declaracion',
        file_name: 'fixture-receipt.pdf',
        storage_path: ownerStoragePath,
        mime_type: 'application/pdf',
        size_bytes: 32,
      })
      .select('id')
      .single();
    if (documentError || !document) {
      throw new Error(
        `tax documents RLS test: owner could not record their receipt: ${documentError?.message}`
      );
    }
    ownerDocumentId = document.id as string;
  });

  afterAll(async () => {
    // Storage objects are not rows of a table, so they do not cascade away with
    // the fixture users: remove them with the service role.
    await serviceClient.storage
      .from(BUCKET)
      .remove([ownerStoragePath, `${otherId}/2026/fixture-receipt.pdf`]);
    await teardownEvalDataset(serviceClient, ownerId);
    await teardownEvalDataset(serviceClient, otherId);
  });

  describe('declaration summary', () => {
    it('the owner reads their own summary', async () => {
      const { data, error } = await ownerClient
        .from('tax_declarations')
        .select('id, declared_amount_minor')
        .eq('id', ownerDeclarationId)
        .maybeSingle();

      expect(error).toBeNull();
      expect(data).toEqual({
        id: ownerDeclarationId,
        declared_amount_minor: 500000,
      });
    });

    it('another user cannot read it', async () => {
      const { data, error } = await otherClient
        .from('tax_declarations')
        .select('id')
        .eq('id', ownerDeclarationId)
        .maybeSingle();

      expect(error).toBeNull();
      expect(data).toBeNull();

      const { data: listed } = await otherClient
        .from('tax_declarations')
        .select('id')
        .eq('user_id', ownerId);
      expect(listed ?? []).toHaveLength(0);
    });

    it('another user cannot write one for the owner', async () => {
      const { error } = await otherClient.from('tax_declarations').insert({
        user_id: ownerId,
        fiscal_year: 2025,
        declared_amount_minor: 1,
      });

      expect(error).not.toBeNull();
    });

    it('another user cannot update or delete it', async () => {
      const { data: updated } = await otherClient
        .from('tax_declarations')
        .update({ declared_amount_minor: 1 })
        .eq('id', ownerDeclarationId)
        .select('id');
      expect(updated ?? []).toHaveLength(0);

      await otherClient
        .from('tax_declarations')
        .delete()
        .eq('id', ownerDeclarationId);

      const { data: survived } = await serviceClient
        .from('tax_declarations')
        .select('id, declared_amount_minor')
        .eq('id', ownerDeclarationId)
        .maybeSingle();
      expect(survived).toEqual({
        id: ownerDeclarationId,
        declared_amount_minor: 500000,
      });
    });
  });

  describe('receipt metadata', () => {
    it('another user cannot read, write or delete it', async () => {
      const { data: read } = await otherClient
        .from('tax_documents')
        .select('id')
        .eq('id', ownerDocumentId)
        .maybeSingle();
      expect(read).toBeNull();

      const { error: insertError } = await otherClient
        .from('tax_documents')
        .insert({
          user_id: ownerId,
          fiscal_year: 2026,
          kind: 'pago',
          file_name: 'ajeno.pdf',
          storage_path: `${ownerId}/2026/ajeno.pdf`,
          mime_type: 'application/pdf',
          size_bytes: 10,
        });
      expect(insertError).not.toBeNull();

      await otherClient
        .from('tax_documents')
        .delete()
        .eq('id', ownerDocumentId);

      const { data: survived } = await serviceClient
        .from('tax_documents')
        .select('id')
        .eq('id', ownerDocumentId)
        .maybeSingle();
      expect(survived).toEqual({ id: ownerDocumentId });
    });
  });

  describe('storage objects', () => {
    it('the owner opens their own receipt through a signed URL', async () => {
      const { data, error } = await ownerClient.storage
        .from(BUCKET)
        .createSignedUrl(ownerStoragePath, 60);

      expect(error).toBeNull();
      expect(data?.signedUrl).toBeTruthy();
    });

    it('another user cannot sign a URL for it', async () => {
      const { data, error } = await otherClient.storage
        .from(BUCKET)
        .createSignedUrl(ownerStoragePath, 60);

      expect(error === null && data?.signedUrl ? 'signed' : 'denied').toBe(
        'denied'
      );
    });

    it('another user cannot list or delete it', async () => {
      const { data: listed } = await otherClient.storage
        .from(BUCKET)
        .list(ownerId);
      expect(listed ?? []).toHaveLength(0);

      const { data: removed } = await otherClient.storage
        .from(BUCKET)
        .remove([ownerStoragePath]);
      expect(removed ?? []).toHaveLength(0);

      // The service role lists the year folder: the object is still there.
      const { data: survived } = await serviceClient.storage
        .from(BUCKET)
        .list(`${ownerId}/2026`);
      expect((survived ?? []).map((object) => object.name)).toContain(
        'fixture-receipt.pdf'
      );
    });

    it('another user cannot upload into the owner folder', async () => {
      const { error } = await otherClient.storage
        .from(BUCKET)
        .upload(`${ownerId}/2026/robado.pdf`, pdfBytes(), {
          contentType: 'application/pdf',
        });

      expect(error).not.toBeNull();
    });
  });

  describe('account erasure', () => {
    // Runs last: it erases every object of the owner, including the receipt the
    // assertions above rely on.
    it('removes the owner’s papers and nobody else’s', async () => {
      // A second fiscal year proves the walk descends into the folders the
      // path convention creates instead of only looking one level deep.
      const olderPath = `${ownerId}/2025/retencion-2025.pdf`;
      const otherPath = `${otherId}/2026/ajena.pdf`;
      for (const path of [olderPath, otherPath]) {
        const { error } = await serviceClient.storage
          .from(BUCKET)
          .upload(path, pdfBytes(), { contentType: 'application/pdf' });
        if (error) {
          throw new Error(
            `tax documents RLS test: could not upload ${path}: ${error.message}`
          );
        }
      }

      // More files than one listing page holds: the real API caps `list` at 100
      // entries, so a single call would leave the rest of the year behind.
      const manyPaths = Array.from(
        { length: 105 },
        (_, index) =>
          `${ownerId}/2024/pago-${String(index).padStart(3, '0')}.pdf`
      );
      for (const path of manyPaths) {
        const { error } = await serviceClient.storage
          .from(BUCKET)
          .upload(path, pdfBytes(), { contentType: 'application/pdf' });
        if (error) {
          throw new Error(
            `tax documents RLS test: could not upload ${path}: ${error.message}`
          );
        }
      }

      // The same kind of client the delete route holds: the user's own session,
      // so the object policy is what allows the erase, not the service role.
      const removed = await purgeUserTaxDocuments(ownerClient, ownerId);
      expect(removed).toBeGreaterThanOrEqual(manyPaths.length + 2);
      const { data: owner2026 } = await serviceClient.storage
        .from(BUCKET)
        .list(`${ownerId}/2026`);
      const { data: owner2025 } = await serviceClient.storage
        .from(BUCKET)
        .list(`${ownerId}/2025`);
      const { data: owner2024 } = await serviceClient.storage
        .from(BUCKET)
        .list(`${ownerId}/2024`);
      expect((owner2026 ?? []).map((object) => object.name)).not.toContain(
        'fixture-receipt.pdf'
      );
      expect(owner2025 ?? []).toHaveLength(0);
      // 105 objects were in this folder: a paging bug leaves the tail behind.
      expect(owner2024 ?? []).toHaveLength(0);

      const { data: otherYear } = await serviceClient.storage
        .from(BUCKET)
        .list(`${otherId}/2026`);
      expect((otherYear ?? []).map((object) => object.name)).toEqual([
        'ajena.pdf',
      ]);

      // Erasing the files must not take the metadata row with them on its own:
      // the row is what lets the page retry while the account still exists.
      const { data: documentRow } = await serviceClient
        .from('tax_documents')
        .select('id')
        .eq('id', ownerDocumentId)
        .maybeSingle();
      expect(documentRow).toEqual({ id: ownerDocumentId });
    });
  });
});
