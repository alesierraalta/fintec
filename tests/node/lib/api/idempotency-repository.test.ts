import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseIdempotencyRepository } from '@/repositories/supabase/idempotency-repository';

/**
 * Adapter contract for `public.idempotency_keys` (spec T2 / S2b).
 *
 * The claim path must rely on the UNIQUE `(user_id, key)` index: the insert is
 * the arbiter and a unique violation is what turns a retry into a replay.
 * There is no in-memory dedupe anywhere in the path, so these tests assert the
 * exact statements the adapter issues.
 */

interface StubResponse {
  data?: unknown;
  error?: { code?: string; message?: string } | null;
}

interface StubCalls {
  table: string | null;
  insert: unknown;
  update: unknown;
  select: unknown;
  eq: [string, unknown][];
  is: [string, unknown][] | null;
}

function createClientStub(responses: StubResponse[]) {
  const calls: StubCalls = {
    table: null,
    insert: null,
    update: null,
    select: null,
    eq: [],
    is: null,
  };

  const builder: Record<string, unknown> = {};
  builder.insert = (values: unknown) => {
    calls.insert = values;
    return builder;
  };
  builder.update = (values: unknown) => {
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
  builder.is = (column: string, value: unknown) => {
    calls.is = (calls.is ?? []).concat([[column, value]] as [
      string,
      unknown,
    ][]);
    return builder;
  };
  builder.single = async () => responses.shift() ?? { data: null, error: null };
  builder.maybeSingle = async () =>
    responses.shift() ?? { data: null, error: null };

  const client = {
    from: (table: string) => {
      calls.table = table;
      return builder;
    },
  };

  return { client: client as unknown as SupabaseClient, calls, responses };
}

const INSERTED_ROW = {
  id: 'row-1',
  user_id: 'user-a',
  key: 'expense-key-0001',
  request_hash: 'a'.repeat(64),
  status: 'in_progress',
  response_status: null,
  response_body: null,
  created_at: '2026-12-02T12:00:00.000Z',
  completed_at: null,
};

describe('SupabaseIdempotencyRepository', () => {
  it('claims a key by inserting into idempotency_keys', async () => {
    const { client, calls } = createClientStub([
      { data: INSERTED_ROW, error: null },
    ]);
    const repository = new SupabaseIdempotencyRepository(client);

    const result = await repository.begin({
      userId: 'user-a',
      key: 'expense-key-0001',
      requestHash: 'a'.repeat(64),
    });

    expect(calls.table).toBe('idempotency_keys');
    expect(calls.insert).toEqual({
      user_id: 'user-a',
      key: 'expense-key-0001',
      request_hash: 'a'.repeat(64),
    });
    expect(result.created).toBe(true);
    expect(result.row.id).toBe('row-1');
    expect(result.row.status).toBe('in_progress');
  });

  it('turns a unique violation into a re-read, so the index is the arbiter', async () => {
    const existing = {
      ...INSERTED_ROW,
      id: 'row-9',
      status: 'completed',
      response_status: 201,
      response_body: { data: { id: 'tx-1' } },
      completed_at: '2026-12-02T12:00:05.000Z',
    };
    const { client, calls } = createClientStub([
      {
        data: null,
        error: {
          code: '23505',
          message:
            'duplicate key value violates unique constraint "idx_idempotency_keys_user_key"',
        },
      },
      { data: existing, error: null },
    ]);
    const repository = new SupabaseIdempotencyRepository(client);

    const result = await repository.begin({
      userId: 'user-a',
      key: 'expense-key-0001',
      requestHash: 'b'.repeat(64),
    });

    expect(result.created).toBe(false);
    expect(result.row.id).toBe('row-9');
    expect(result.row.request_hash).toBe('a'.repeat(64));
    // The re-read is owner-scoped: the unique index is (user_id, key).
    expect(calls.eq).toEqual([
      ['user_id', 'user-a'],
      ['key', 'expense-key-0001'],
    ]);
  });

  it('propagates unrelated insert failures instead of silently deduping', async () => {
    const { client } = createClientStub([
      {
        data: null,
        error: { code: '42P01', message: 'relation does not exist' },
      },
    ]);
    const repository = new SupabaseIdempotencyRepository(client);

    await expect(
      repository.begin({
        userId: 'user-a',
        key: 'expense-key-0001',
        requestHash: 'a'.repeat(64),
      })
    ).rejects.toThrow(/relation does not exist/);
  });

  it('fails when a unique violation cannot be re-read', async () => {
    const { client } = createClientStub([
      { data: null, error: { code: '23505', message: 'duplicate key value' } },
      { data: null, error: null },
    ]);
    const repository = new SupabaseIdempotencyRepository(client);

    await expect(
      repository.begin({
        userId: 'user-a',
        key: 'expense-key-0001',
        requestHash: 'a'.repeat(64),
      })
    ).rejects.toThrow(/idempotency/i);
  });

  it('completes a claimed row exactly once, storing status and body', async () => {
    const { client, calls } = createClientStub([
      { data: { id: 'row-1' }, error: null },
    ]);
    const repository = new SupabaseIdempotencyRepository(client);

    await repository.complete('row-1', 201, { data: { id: 'tx-1' } });

    expect(calls.table).toBe('idempotency_keys');
    expect(calls.update).toMatchObject({
      status: 'completed',
      response_status: 201,
      response_body: { data: { id: 'tx-1' } },
    });
    expect(
      typeof (calls.update as { completed_at?: unknown }).completed_at
    ).toBe('string');
    // Only an in-progress row can be completed: the first writer wins.
    expect(calls.is).toEqual([['completed_at', null]]);
    expect(calls.eq).toEqual([['id', 'row-1']]);
  });

  it('looks a key up with an explicit owner filter', async () => {
    const { client, calls } = createClientStub([
      { data: INSERTED_ROW, error: null },
    ]);
    const repository = new SupabaseIdempotencyRepository(client);

    const row = await repository.findByUserAndKey('user-a', 'expense-key-0001');

    expect(row?.id).toBe('row-1');
    expect(calls.table).toBe('idempotency_keys');
    expect(calls.eq).toEqual([
      ['user_id', 'user-a'],
      ['key', 'expense-key-0001'],
    ]);
  });

  it('returns null when the key is unknown', async () => {
    const { client } = createClientStub([{ data: null, error: null }]);
    const repository = new SupabaseIdempotencyRepository(client);

    await expect(
      repository.findByUserAndKey('user-a', 'unknown-key')
    ).resolves.toBeNull();
  });
});
