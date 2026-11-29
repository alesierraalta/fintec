import type { NextRequest } from 'next/server';
import {
  IDEMPOTENCY_HEADER,
  canonicalize,
  hashRequestBody,
  withIdempotency,
  type IdempotencyContext,
  type IdempotencyStore,
  type IdempotentResult,
} from '@/lib/api/idempotency/with-idempotency';
import { ValidationError } from '@/lib/errors/validation-error';
import { AppError } from '@/lib/errors/app-error';
import type { IdempotencyKeyRow } from '@/repositories/supabase/idempotency-repository';

/**
 * Behavioural contract of the idempotent write wrapper (spec T2 / S2b).
 *
 * The store here is an in-memory double: the production guarantee lives in
 * `public.idempotency_keys` (unique `(user_id, key)` index), which is asserted
 * by the migration test and the repository test. This file only proves the
 * decision table the wrapper applies to whatever the store returns.
 */

interface FakeStore extends IdempotencyStore {
  rows: Map<string, IdempotencyKeyRow>;
  completeCalls: {
    id: string;
    responseStatus: number;
    responseBody: unknown;
  }[];
}

function createFakeStore(): FakeStore {
  const rows = new Map<string, IdempotencyKeyRow>();
  const completeCalls: FakeStore['completeCalls'] = [];
  let sequence = 0;

  return {
    rows,
    completeCalls,
    async begin({ userId, key, requestHash }) {
      const existing = rows.get(`${userId}:${key}`);
      if (existing) {
        return { created: false, row: existing };
      }

      sequence += 1;
      const row: IdempotencyKeyRow = {
        id: `row-${sequence}`,
        user_id: userId,
        key,
        request_hash: requestHash,
        status: 'in_progress',
        response_status: null,
        response_body: null,
        created_at: '2026-12-02T12:00:00.000Z',
        completed_at: null,
      };
      rows.set(`${userId}:${key}`, row);
      return { created: true, row };
    },
    async complete(id, responseStatus, responseBody) {
      completeCalls.push({ id, responseStatus, responseBody });
      for (const row of rows.values()) {
        if (row.id === id) {
          row.status = 'completed';
          row.response_status = responseStatus;
          row.response_body = responseBody;
          row.completed_at = '2026-12-02T12:00:01.000Z';
        }
      }
    },
    async findByUserAndKey(userId, key) {
      return rows.get(`${userId}:${key}`) ?? null;
    },
  };
}

function writeRequest(
  body: unknown,
  options: { key?: string; rawBody?: string } = {}
): NextRequest {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (options.key !== undefined) {
    headers.set(IDEMPOTENCY_HEADER, options.key);
  }

  return new Request('http://localhost/api/v1/expenses', {
    method: 'POST',
    headers,
    body: options.rawBody ?? JSON.stringify(body),
  }) as unknown as NextRequest;
}

const VALID_KEY = 'expense-key-0001';
const BODY = {
  accountId: 'account-1',
  amountMajor: 12.5,
  description: 'lunch',
};

describe('withIdempotency', () => {
  let store: FakeStore;
  let handler: jest.Mock<
    Promise<IdempotentResult>,
    [NextRequest, IdempotencyContext]
  >;
  let route: (request: NextRequest) => Promise<Response>;

  beforeEach(() => {
    store = createFakeStore();
    handler = jest.fn(async () => ({
      status: 201,
      body: { data: { id: 'created-1' }, error: null },
    }));

    route = withIdempotency(
      {
        authenticate: async () => ({ userId: 'user-a' }),
        store,
      },
      handler
    );
  });

  it('requires an Idempotency-Key on a write', async () => {
    await expect(route(writeRequest(BODY))).rejects.toBeInstanceOf(
      ValidationError
    );
    expect(handler).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(0);
  });

  it.each(['short', '   ', 'has space\x7fcontrol'])(
    'rejects the malformed key %p before claiming it',
    async (key) => {
      await expect(route(writeRequest(BODY, { key }))).rejects.toBeInstanceOf(
        ValidationError
      );
      expect(handler).not.toHaveBeenCalled();
      expect(store.rows.size).toBe(0);
    }
  );

  it('accepts keys between 8 and 128 printable characters', async () => {
    const response = await route(writeRequest(BODY, { key: 'x'.repeat(128) }));

    expect(response.status).toBe(201);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('runs the handler once and stores the response for the key', async () => {
    const response = await route(writeRequest(BODY, { key: VALID_KEY }));

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      data: { id: 'created-1' },
      error: null,
    });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(store.completeCalls).toEqual([
      {
        id: 'row-1',
        responseStatus: 201,
        responseBody: { data: { id: 'created-1' }, error: null },
      },
    ]);
  });

  it('replays the stored status and body for the same key and body', async () => {
    const first = await route(writeRequest(BODY, { key: VALID_KEY }));
    const firstPayload = await first.json();

    const second = await route(writeRequest(BODY, { key: VALID_KEY }));
    const secondPayload = await second.json();

    expect(second.status).toBe(201);
    expect(secondPayload).toEqual(firstPayload);
    // The handler never runs twice: the stored response is replayed.
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('replays regardless of JSON key order in the retried body', async () => {
    const first = await route(writeRequest(BODY, { key: VALID_KEY }));
    const second = await route(
      writeRequest(
        { description: 'lunch', amountMajor: 12.5, accountId: 'account-1' },
        { key: VALID_KEY }
      )
    );

    expect(second.status).toBe(201);
    await expect(second.clone().json()).resolves.toEqual(await first.json());
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('rejects the same key with a different body using a typed conflict', async () => {
    await route(writeRequest(BODY, { key: VALID_KEY }));

    const response = await route(
      writeRequest({ ...BODY, amountMajor: 99 }, { key: VALID_KEY })
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('never runs the handler while the key is still in progress', async () => {
    const first = route(writeRequest(BODY, { key: VALID_KEY }));
    // A concurrent retry arrives before the first one completes.
    const concurrent = withIdempotency(
      {
        authenticate: async () => ({ userId: 'user-a' }),
        store,
      },
      handler
    );

    const pending = first;
    const second = await concurrent(writeRequest(BODY, { key: VALID_KEY }));
    const payload = await second.json();

    expect(second.status).toBe(409);
    expect(payload.error.code).toBe('IDEMPOTENCY_KEY_IN_PROGRESS');
    expect(handler).toHaveBeenCalledTimes(1);
    await pending;
  });

  it('scopes keys per user: the same key from another owner is a fresh write', async () => {
    await route(writeRequest(BODY, { key: VALID_KEY }));

    const otherUser = withIdempotency(
      {
        authenticate: async () => ({ userId: 'user-b' }),
        store,
      },
      handler
    );
    const response = await otherUser(writeRequest(BODY, { key: VALID_KEY }));

    expect(response.status).toBe(201);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(store.rows.size).toBe(2);
  });

  it('stores a deterministic rejection so a retry replays the same answer', async () => {
    const rejecting = withIdempotency(
      {
        authenticate: async () => ({ userId: 'user-a' }),
        store,
      },
      async () => {
        throw new ValidationError('amountMajor must be greater than 0');
      }
    );

    const first = await rejecting(writeRequest(BODY, { key: VALID_KEY }));
    const second = await rejecting(writeRequest(BODY, { key: VALID_KEY }));
    const firstPayload = await first.json();
    const secondPayload = await second.json();

    expect(first.status).toBe(400);
    expect(second.status).toBe(400);
    expect(secondPayload).toEqual(firstPayload);
    expect(firstPayload.error.code).toBe('VALIDATION_ERROR');
  });

  it('leaves an unexpected failure in progress so a retry cannot duplicate the write', async () => {
    const crashing = withIdempotency(
      {
        authenticate: async () => ({ userId: 'user-a' }),
        store,
      },
      async () => {
        throw new Error('database went away mid-write');
      }
    );

    await expect(
      crashing(writeRequest(BODY, { key: VALID_KEY }))
    ).rejects.toThrow('database went away mid-write');

    const retry = await crashing(writeRequest(BODY, { key: VALID_KEY }));

    expect(retry.status).toBe(409);
    expect((await retry.json()).error.code).toBe('IDEMPOTENCY_KEY_IN_PROGRESS');
  });

  it('does not claim a key when authentication fails', async () => {
    const denied = withIdempotency(
      {
        authenticate: async () => {
          throw new AppError('nope', 'INSUFFICIENT_SCOPE', 403);
        },
        store,
      },
      handler
    );

    await expect(
      denied(writeRequest(BODY, { key: VALID_KEY }))
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
    expect(store.rows.size).toBe(0);
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects a body that is not a JSON object', async () => {
    await expect(
      route(writeRequest(null, { key: VALID_KEY, rawBody: 'not-json' }))
    ).rejects.toBeInstanceOf(ValidationError);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('canonical request hashing', () => {
  it('is stable across key order and nesting', () => {
    expect(canonicalize({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      canonicalize({ a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 })
    );
  });

  it('differs when a value differs', () => {
    expect(hashRequestBody({ amountMajor: 10 })).not.toBe(
      hashRequestBody({ amountMajor: 10.01 })
    );
    expect(hashRequestBody({ amountMajor: 10 })).toBe(
      hashRequestBody({ amountMajor: 10 })
    );
  });

  it('produces a hex sha-256 digest', () => {
    expect(hashRequestBody({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });
});
