import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseCaptureInboxRepository } from '@/repositories/supabase/capture-inbox-repository';

/**
 * The adapter is the only owner of `capture_inbox` and of the `captures`
 * bucket. These tests assert the exact statements: every table statement is
 * filtered by the explicit `user_id` (the service role bypasses RLS) and every
 * object is written under the owner's prefix.
 */

interface StubResponse {
  data?: unknown;
  error?: { message?: string } | null;
}

interface StubCalls {
  table: string | null;
  op: 'select' | 'insert' | 'update' | null;
  insert: unknown;
  update: unknown;
  select: unknown;
  eq: [string, unknown][];
  order: [string, unknown] | null;
  storageBucket: string | null;
  uploadPath: string | null;
  uploadOptions: unknown;
}

function createClientStub(responses: StubResponse[]) {
  const calls: StubCalls = {
    table: null,
    op: null,
    insert: null,
    update: null,
    select: null,
    eq: [],
    order: null,
    storageBucket: null,
    uploadPath: null,
    uploadOptions: null,
  };

  const respond = () => responses.shift() ?? { data: null, error: null };

  const builder: Record<string, unknown> = {};
  builder.insert = (values: unknown) => {
    calls.op = 'insert';
    calls.insert = values;
    return builder;
  };
  builder.update = (values: unknown) => {
    calls.op = 'update';
    calls.update = values;
    return builder;
  };
  builder.select = (columns: unknown) => {
    calls.select = columns;
    return builder;
  };
  builder.eq = (column: string, value: unknown) => {
    calls.eq.push([column, value]);
    return builder;
  };
  builder.order = (column: string, options: unknown) => {
    calls.order = [column, options];
    return Promise.resolve(respond());
  };
  builder.single = async () => respond();
  builder.maybeSingle = async () => respond();

  const storage = {
    from: (bucket: string) => {
      calls.storageBucket = bucket;
      return {
        upload: async (path: string, _data: unknown, options: unknown) => {
          calls.uploadPath = path;
          calls.uploadOptions = options;
          return respond();
        },
      };
    },
  };

  const client = {
    from: (table: string) => {
      calls.table = table;
      calls.op = null;
      return builder;
    },
    storage,
  };

  return { client: client as unknown as SupabaseClient, calls };
}

const ROW = {
  id: 'cap-1',
  user_id: 'user-a',
  source: 'terminal',
  kind: 'image',
  storage_path: 'user-a/image/cap-1.png',
  mime_type: 'image/png',
  status: 'received',
  extraction: null,
  pending_item_id: null,
  created_at: '2026-12-04T12:00:00.000Z',
  updated_at: '2026-12-04T12:00:00.000Z',
};

describe('SupabaseCaptureInboxRepository', () => {
  it('inserts a media capture and generates a path under the owner prefix', async () => {
    const { client, calls } = createClientStub([{ data: ROW, error: null }]);
    const repository = new SupabaseCaptureInboxRepository(client);

    const capture = await repository.create({
      userId: 'user-a',
      source: 'terminal',
      kind: 'image',
      mimeType: 'image/png',
    });

    expect(calls.table).toBe('capture_inbox');
    expect(calls.insert).toMatchObject({
      user_id: 'user-a',
      source: 'terminal',
      kind: 'image',
      mime_type: 'image/png',
      status: 'received',
      pending_item_id: null,
    });
    expect((calls.insert as { storage_path: string }).storage_path).toMatch(
      /^user-a\/image\/[0-9a-f-]+\.png$/
    );
    expect(capture.userId).toBe('user-a');
    expect(capture.status).toBe('received');
  });

  it('stores no object path for a text capture', async () => {
    const { client, calls } = createClientStub([
      {
        data: { ...ROW, kind: 'text', storage_path: null, mime_type: null },
        error: null,
      },
    ]);
    const repository = new SupabaseCaptureInboxRepository(client);

    await repository.create({
      userId: 'user-a',
      source: 'terminal',
      kind: 'text',
    });

    expect((calls.insert as { storage_path: unknown }).storage_path).toBeNull();
    expect((calls.insert as { mime_type: unknown }).mime_type).toBeNull();
  });

  it('lists only the owner captures, newest first', async () => {
    const { client, calls } = createClientStub([{ data: [ROW], error: null }]);
    const repository = new SupabaseCaptureInboxRepository(client);

    const captures = await repository.findByUser('user-a');

    expect(calls.table).toBe('capture_inbox');
    expect(calls.eq).toEqual([['user_id', 'user-a']]);
    expect(calls.order).toEqual(['created_at', { ascending: false }]);
    expect(captures.map((capture) => capture.id)).toEqual(['cap-1']);
  });

  it('reads a single capture with both id and owner filters', async () => {
    const { client, calls } = createClientStub([{ data: ROW, error: null }]);
    const repository = new SupabaseCaptureInboxRepository(client);

    const capture = await repository.findByIdForUser('cap-1', 'user-a');

    expect(capture?.id).toBe('cap-1');
    expect(calls.eq).toEqual([
      ['id', 'cap-1'],
      ['user_id', 'user-a'],
    ]);
  });

  it('never returns a capture owned by another user', async () => {
    const { client } = createClientStub([{ data: null, error: null }]);
    const repository = new SupabaseCaptureInboxRepository(client);

    await expect(
      repository.findByIdForUser('cap-1', 'user-b')
    ).resolves.toBeNull();
  });

  it('updates a capture with id and owner filters and a fresh updated_at', async () => {
    const { client, calls } = createClientStub([
      { data: { ...ROW, status: 'extracted' }, error: null },
    ]);
    const repository = new SupabaseCaptureInboxRepository(client);

    await repository.update('cap-1', 'user-a', {
      status: 'extracted',
      extraction: { movements: [], pendingItemIds: ['pi-1'] },
      pendingItemId: 'pi-1',
    });

    expect(calls.table).toBe('capture_inbox');
    expect(calls.update).toMatchObject({
      status: 'extracted',
      pending_item_id: 'pi-1',
      extraction: { movements: [], pendingItemIds: ['pi-1'] },
    });
    expect(typeof (calls.update as { updated_at: unknown }).updated_at).toBe(
      'string'
    );
    expect(calls.eq).toEqual([
      ['id', 'cap-1'],
      ['user_id', 'user-a'],
    ]);
  });

  it('uploads into the captures bucket under the owner prefix', async () => {
    const { client, calls } = createClientStub([
      { data: { path: 'ok' }, error: null },
    ]);
    const repository = new SupabaseCaptureInboxRepository(client);

    await repository.upload({
      userId: 'user-a',
      path: 'user-a/image/cap-1.png',
      data: new Uint8Array([1, 2, 3]),
      mimeType: 'image/png',
    });

    expect(calls.storageBucket).toBe('captures');
    expect(calls.uploadPath).toBe('user-a/image/cap-1.png');
    expect(calls.uploadOptions).toMatchObject({
      contentType: 'image/png',
      upsert: false,
    });
  });

  it('refuses to write outside the caller object prefix', async () => {
    const { client, calls } = createClientStub([
      { data: { path: 'ok' }, error: null },
    ]);
    const repository = new SupabaseCaptureInboxRepository(client);

    await expect(
      repository.upload({
        userId: 'user-b',
        path: 'user-a/image/cap-1.png',
        data: new Uint8Array([1]),
        mimeType: 'image/png',
      })
    ).rejects.toThrow(/owner/i);

    expect(calls.uploadPath).toBeNull();
  });

  it('surfaces storage failures instead of pretending the object exists', async () => {
    const { client } = createClientStub([
      { data: null, error: { message: 'bucket missing' } },
    ]);
    const repository = new SupabaseCaptureInboxRepository(client);

    await expect(
      repository.upload({
        userId: 'user-a',
        path: 'user-a/image/cap-1.png',
        data: new Uint8Array([1]),
        mimeType: 'image/png',
      })
    ).rejects.toThrow(/bucket missing/);
  });
});
