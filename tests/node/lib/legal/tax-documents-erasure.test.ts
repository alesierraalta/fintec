import { purgeUserTaxDocuments } from '@/lib/legal/user-data';
import { TAX_DOCUMENT_BUCKET } from '@/lib/taxes/documents';

/**
 * Erasure of the private receipts (#163) on account deletion.
 *
 * Row metadata cascades away with the auth user, but a storage object is not a
 * row: `tests/db/tax-documents-rls-cross-user.test.ts` removes its fixtures by
 * hand for exactly that reason. Erasing an account must therefore delete the
 * objects under `<user_id>/` itself instead of leaving the papers behind.
 */

interface ListCall {
  prefix: string;
  limit: number;
  offset: number;
}

interface FakeStorageOptions {
  listError?: { message: string };
  /** Prefixes whose `remove` call fails. */
  failingRemovePrefixes?: string[];
}

/**
 * In-memory stand-in for `supabase.storage.from(bucket)` that behaves like the
 * real one where erasure matters:
 *   * `list` returns the immediate children of a prefix, folders with
 *     `id: null`, and honours `limit`/`offset` because the real call pages;
 *   * `remove` deletes the given paths and fails on demand.
 */
function createFakeClient(objects: string[], options: FakeStorageOptions = {}) {
  const paths = new Set(objects);
  const listCalls: ListCall[] = [];
  const removeCalls: string[][] = [];

  const storage = {
    list: jest.fn(
      async (
        prefix: string,
        listOptions?: { limit?: number; offset?: number }
      ) => {
        const limit = listOptions?.limit ?? 100;
        const offset = listOptions?.offset ?? 0;
        listCalls.push({ prefix, limit, offset });

        if (options.listError) {
          return { data: null, error: options.listError };
        }

        const prefixSlash = prefix === '' ? '' : `${prefix}/`;
        const children = new Map<string, boolean>();

        for (const path of paths) {
          if (!path.startsWith(prefixSlash)) continue;
          const rest = path.slice(prefixSlash.length);
          if (rest === '') continue;
          const slash = rest.indexOf('/');
          if (slash === -1) {
            children.set(rest, false);
          } else {
            children.set(rest.slice(0, slash), true);
          }
        }

        const names = Array.from(children.keys()).sort();
        const page = names.slice(offset, offset + limit);
        const entries = page.map((name) => ({
          name,
          id: children.get(name) ? null : `id-${prefix}/${name}`,
          metadata: children.get(name) ? null : { size: 32 },
        }));

        return { data: entries, error: null };
      }
    ),
    remove: jest.fn(async (targets: string[]) => {
      removeCalls.push([...targets]);

      const failing = options.failingRemovePrefixes?.find((prefix) =>
        targets.some((path) => path.startsWith(prefix))
      );
      if (failing) {
        return { data: null, error: { message: 'storage unavailable' } };
      }

      for (const path of targets) paths.delete(path);
      return { data: targets.map((path) => ({ name: path })), error: null };
    }),
  };

  return {
    client: { storage: { from: jest.fn(() => storage) } } as any,
    listCalls,
    removeCalls,
    remaining: () => Array.from(paths).sort(),
  };
}

describe('purgeUserTaxDocuments', () => {
  it('removes every object under the user prefix, across pages and folders', async () => {
    const userObjects = [
      ...Array.from(
        { length: 250 },
        (_, index) =>
          `user-1/2025/receipt-${String(index).padStart(3, '0')}.pdf`
      ),
      'user-1/2026/declaracion.pdf',
      'user-1/2026/retencion.pdf',
    ];
    const fake = createFakeClient([...userObjects, 'user-2/2025/ajena.pdf']);

    const removed = await purgeUserTaxDocuments(fake.client, 'user-1');

    expect(removed).toBe(userObjects.length);
    expect(fake.client.storage.from).toHaveBeenCalledWith(TAX_DOCUMENT_BUCKET);
    expect(fake.remaining()).toEqual(['user-2/2025/ajena.pdf']);
    // More than one page was listed inside the folder that holds 250 files: a
    // single call would have stopped at the first 100 and left the rest behind.
    const pagedOffsets = fake.listCalls
      .filter((call) => call.prefix === 'user-1/2025')
      .map((call) => call.offset);
    expect(pagedOffsets).toEqual([0, 100, 200]);
    for (const call of fake.listCalls) {
      expect(call.limit).toBeGreaterThan(0);
    }
  });

  it('descends into the fiscal-year folders that hold the files', async () => {
    const fake = createFakeClient([
      'user-1/2024/viejo.pdf',
      'user-1/2025/nuevo.pdf',
    ]);

    await purgeUserTaxDocuments(fake.client, 'user-1');

    const listedPrefixes = fake.listCalls.map((call) => call.prefix);
    expect(listedPrefixes).toContain('user-1');
    expect(listedPrefixes).toContain('user-1/2024');
    expect(listedPrefixes).toContain('user-1/2025');
    expect(fake.remaining()).toEqual([]);
  });

  it('does not touch another user’s objects', async () => {
    const fake = createFakeClient([
      'user-1/2025/mio.pdf',
      'user-2/2025/ajena.pdf',
      'user-22/2025/tambien-ajena.pdf',
    ]);

    await purgeUserTaxDocuments(fake.client, 'user-1');

    expect(fake.remaining()).toEqual([
      'user-2/2025/ajena.pdf',
      'user-22/2025/tambien-ajena.pdf',
    ]);
  });

  it('reports a failure to list instead of pretending the files are gone', async () => {
    const fake = createFakeClient(['user-1/2025/mio.pdf'], {
      listError: { message: 'permission denied' },
    });

    await expect(purgeUserTaxDocuments(fake.client, 'user-1')).rejects.toThrow(
      /permission denied/
    );
  });

  it('reports a failure to remove instead of pretending the files are gone', async () => {
    const fake = createFakeClient(['user-1/2025/mio.pdf'], {
      failingRemovePrefixes: ['user-1'],
    });

    await expect(purgeUserTaxDocuments(fake.client, 'user-1')).rejects.toThrow(
      /storage unavailable/
    );
    expect(fake.remaining()).toEqual(['user-1/2025/mio.pdf']);
  });

  it('is a no-op for a user who never uploaded a paper', async () => {
    const fake = createFakeClient(['user-2/2025/ajena.pdf']);

    const removed = await purgeUserTaxDocuments(fake.client, 'user-1');

    expect(removed).toBe(0);
    expect(fake.removeCalls).toHaveLength(0);
    expect(fake.remaining()).toEqual(['user-2/2025/ajena.pdf']);
  });
});
