/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/v1/captures/route';
import { requireToken } from '@/lib/api/tokens/require-token';
import { createCaptureInboxDependencies } from '@/lib/api/capture-inbox/dependencies';
import { InsufficientScopeError } from '@/lib/api/tokens/errors';
import { confirmCapture } from '@/lib/api/capture-inbox/confirm';
import { TransactionType } from '@/types';
import type { CaptureInboxDependencies } from '@/lib/api/capture-inbox/dependencies';
import type {
  CaptureInboxItem,
  CaptureInboxStore,
} from '@/lib/api/capture-inbox/types';
import type { IdempotencyStore } from '@/lib/api/idempotency/with-idempotency';

jest.mock('@/lib/api/tokens/require-token', () => ({
  requireToken: jest.fn(),
}));

jest.mock('@/lib/api/capture-inbox/dependencies', () => ({
  createCaptureInboxDependencies: jest.fn(),
}));

const mockRequireToken = requireToken as jest.MockedFunction<
  typeof requireToken
>;
const mockCreateDependencies =
  createCaptureInboxDependencies as jest.MockedFunction<
    typeof createCaptureInboxDependencies
  >;

function dataUrl(mimeType: string, bytes: Uint8Array): string {
  return `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`;
}

const MOVEMENT = {
  date: '2026-12-04',
  dateInferred: false,
  amount: 12.34,
  currency: 'USD',
  type: 'EXPENSE' as const,
  description: 'Almuerzo',
  categoryId: 'cat-1',
  accountId: 'acc-1',
  sourceImage: 0,
  confidence: 'HIGH' as const,
  merchant: 'Café',
};

function createCaptureStore() {
  let sequence = 0;
  const rows = new Map<string, CaptureInboxItem>();

  const store: CaptureInboxStore = {
    create: jest.fn(async (input) => {
      sequence += 1;
      const row: CaptureInboxItem = {
        id: `cap-${sequence}`,
        userId: input.userId,
        source: input.source,
        kind: input.kind,
        storagePath:
          input.kind === 'text'
            ? null
            : `${input.userId}/${input.kind}/cap-${sequence}.bin`,
        mimeType: input.kind === 'text' ? null : (input.mimeType ?? null),
        status: 'received',
        extraction: null,
        pendingItemId: null,
        createdAt: '2026-12-04T12:00:00.000Z',
        updatedAt: '2026-12-04T12:00:00.000Z',
      };
      rows.set(row.id, row);
      return row;
    }),
    update: jest.fn(async (id, userId, patch) => {
      const current = rows.get(id);
      if (!current || current.userId !== userId) {
        throw new Error('Capture not found');
      }
      const updated = { ...current, ...patch } as CaptureInboxItem;
      rows.set(id, updated);
      return updated;
    }),
    upload: jest.fn(async () => undefined),
    findByUser: jest.fn(async (userId: string) =>
      [...rows.values()].filter((row) => row.userId === userId)
    ),
    findByIdForUser: jest.fn(async (id: string, userId: string) => {
      const row = rows.get(id);
      return row && row.userId === userId ? row : null;
    }),
  };

  return { store, rows };
}

function createAppData() {
  let sequence = 0;
  return {
    accounts: {
      findByUserId: jest.fn(async () => [
        { id: 'acc-1', name: 'Wallet', currencyCode: 'USD' },
      ]),
    },
    categories: {
      findActive: jest.fn(async () => [
        { id: 'cat-1', name: 'Food', kind: 'EXPENSE' as const },
      ]),
    },
    pendingItems: {
      create: jest.fn(async () => {
        sequence += 1;
        return { id: `pi-${sequence}` };
      }),
      settle: jest.fn(async () => 'tx-1'),
    },
  };
}

function createIdempotencyStore(): IdempotencyStore {
  const rows = new Map<
    string,
    Awaited<ReturnType<IdempotencyStore['begin']>>['row']
  >();

  return {
    begin: jest.fn(async ({ userId, key, requestHash }) => {
      const id = `${userId}:${key}`;
      const existing = rows.get(id);
      if (existing) return { created: false, row: existing };
      const row = {
        id,
        user_id: userId,
        key,
        request_hash: requestHash,
        status: 'in_progress' as const,
        response_status: null,
        response_body: null,
        created_at: '2026-12-04T12:00:00.000Z',
        completed_at: null,
      };
      rows.set(id, row);
      return { created: true, row };
    }),
    complete: jest.fn(async (id, status, body) => {
      const row = rows.get(id);
      if (!row) throw new Error(`Unknown idempotency key ${id}`);
      Object.assign(row, {
        status: 'completed',
        response_status: status,
        response_body: body,
        completed_at: '2026-12-04T12:00:01.000Z',
      });
    }),
    findByUserAndKey: jest.fn(async (userId, key) => {
      return rows.get(`${userId}:${key}`) ?? null;
    }),
  };
}

interface Harness {
  dependencies: CaptureInboxDependencies;
  captures: ReturnType<typeof createCaptureStore>;
  app: ReturnType<typeof createAppData>;
}

function createHarness(
  overrides: Partial<CaptureInboxDependencies> = {}
): Harness {
  const captures = createCaptureStore();
  const app = createAppData();
  const dependencies: CaptureInboxDependencies = {
    captures: captures.store,
    app,
    idempotency: createIdempotencyStore(),
    extract: jest.fn(async () => [MOVEMENT]),
    ...overrides,
  };
  return { dependencies, captures, app };
}

function jsonRequest(
  body: Record<string, unknown>,
  key = 'capture-key-0001',
  token = 'ftk_valid'
): NextRequest {
  return new NextRequest('http://localhost/api/v1/captures', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': key,
    },
    body: JSON.stringify(body),
  });
}

function getRequest(token = 'ftk_valid'): NextRequest {
  return new NextRequest('http://localhost/api/v1/captures', {
    headers: { authorization: `Bearer ${token}` },
  });
}

describe('POST /api/v1/captures', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRequireToken.mockResolvedValue({
      tokenId: 'token-1',
      userId: 'user-a',
      scopes: ['capture', 'read'],
    });
  });

  it('creates the capture and one pending item per extracted movement', async () => {
    const harness = createHarness();
    mockCreateDependencies.mockReturnValue(harness.dependencies);

    const response = await POST(
      jsonRequest({ image: dataUrl('image/png', new Uint8Array([1, 2, 3])) })
    );
    const payload = await response.json();

    expect(mockRequireToken).toHaveBeenCalledWith(expect.anything(), 'capture');
    expect(response.status).toBe(201);
    expect(payload.data.capture.status).toBe('extracted');
    expect(payload.data.capture.pendingItemIds).toEqual(['pi-1']);
    expect(payload.data.capture.proposal).toEqual([MOVEMENT]);
    expect(harness.captures.store.create).toHaveBeenCalledTimes(1);
    expect(harness.captures.store.upload).toHaveBeenCalledTimes(1);
    expect(harness.app.pendingItems.create).toHaveBeenCalledTimes(1);
  });

  it('creates a single capture when the same idempotency key is retried', async () => {
    const harness = createHarness();
    mockCreateDependencies.mockReturnValue(harness.dependencies);
    const body = { text: 'café 3 dólares' };

    const first = await POST(jsonRequest(body, 'retry-key-0001'));
    const firstPayload = await first.json();
    const second = await POST(jsonRequest(body, 'retry-key-0001'));
    const secondPayload = await second.json();

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(secondPayload.data.capture.id).toBe(firstPayload.data.capture.id);
    expect(harness.captures.store.create).toHaveBeenCalledTimes(1);
    expect(harness.app.pendingItems.create).toHaveBeenCalledTimes(1);
  });

  it('returns 403 when the token lacks the capture scope', async () => {
    mockRequireToken.mockRejectedValue(
      new InsufficientScopeError('capture', ['read'])
    );
    const harness = createHarness();
    mockCreateDependencies.mockReturnValue(harness.dependencies);

    const response = await POST(jsonRequest({ text: 'café' }));
    const payload = await response.json();

    expect(response.status).toBe(403);
    expect(payload.error.code).toBe('INSUFFICIENT_SCOPE');
    expect(mockCreateDependencies).not.toHaveBeenCalled();
    expect(harness.captures.store.create).not.toHaveBeenCalled();
  });

  it('accepts a multipart upload and stores the object once', async () => {
    const harness = createHarness();
    mockCreateDependencies.mockReturnValue(harness.dependencies);

    const form = new FormData();
    form.set(
      'image',
      new File([new Uint8Array([4, 5, 6])], 'shot.png', { type: 'image/png' })
    );
    form.set('note', 'almuerzo');
    form.set('source', 'share');
    const request = new NextRequest('http://localhost/api/v1/captures', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ftk_valid',
        'idempotency-key': 'multipart-key-0001',
      },
      body: form,
    });

    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(201);
    expect(payload.data.capture.source).toBe('share');
    expect(harness.captures.store.create).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'image', mimeType: 'image/png' })
    );
    expect(harness.captures.store.upload).toHaveBeenCalledTimes(1);
  });

  it('leaves the capture failed with no pending item when extraction fails', async () => {
    const harness = createHarness({
      extract: jest.fn(async () => {
        throw new Error('model unavailable');
      }),
    });
    mockCreateDependencies.mockReturnValue(harness.dependencies);

    const response = await POST(
      jsonRequest({ image: dataUrl('image/png', new Uint8Array([1])) })
    );
    const payload = await response.json();

    expect(response.status).toBe(502);
    expect(payload.error.code).toBe('CAPTURE_EXTRACTION_FAILED');
    expect(harness.app.pendingItems.create).not.toHaveBeenCalled();
    expect(harness.captures.store.update).toHaveBeenCalledWith(
      'cap-1',
      'user-a',
      expect.objectContaining({ status: 'failed' })
    );
  });
});

describe('GET /api/v1/captures', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRequireToken.mockResolvedValue({
      tokenId: 'token-b',
      userId: 'user-b',
      scopes: ['read'],
    });
  });

  it('lists only the caller captures', async () => {
    const harness = createHarness();
    harness.captures.rows.set('cap-a', {
      id: 'cap-a',
      userId: 'user-a',
      source: 'terminal',
      kind: 'text',
      storagePath: null,
      mimeType: null,
      status: 'extracted',
      extraction: {
        movements: [MOVEMENT],
        pendingItemIds: ['pi-a'],
        extractedAt: '2026-12-04T12:00:00.000Z',
      },
      pendingItemId: 'pi-a',
      createdAt: '2026-12-04T12:00:00.000Z',
      updatedAt: '2026-12-04T12:00:00.000Z',
    });
    harness.captures.rows.set('cap-b', {
      id: 'cap-b',
      userId: 'user-b',
      source: 'gmail',
      kind: 'text',
      storagePath: null,
      mimeType: null,
      status: 'extracted',
      extraction: {
        movements: [],
        pendingItemIds: [],
        extractedAt: '2026-12-04T12:00:00.000Z',
      },
      pendingItemId: null,
      createdAt: '2026-12-04T12:00:00.000Z',
      updatedAt: '2026-12-04T12:00:00.000Z',
    });
    mockCreateDependencies.mockReturnValue(harness.dependencies);

    const response = await GET(getRequest());
    const payload = await response.json();

    expect(mockRequireToken).toHaveBeenCalledWith(expect.anything(), 'read');
    expect(response.status).toBe(200);
    expect(
      payload.data.captures.map((capture: { id: string }) => capture.id)
    ).toEqual(['cap-b']);
    expect(harness.captures.store.findByUser).toHaveBeenCalledWith('user-b');
  });

  it('returns 403 when the read scope is missing', async () => {
    mockRequireToken.mockRejectedValue(
      new InsufficientScopeError('read', ['capture'])
    );
    const harness = createHarness();
    mockCreateDependencies.mockReturnValue(harness.dependencies);

    const response = await GET(getRequest());

    expect(response.status).toBe(403);
    expect(harness.captures.store.findByUser).not.toHaveBeenCalled();
  });
});

describe('confirming a capture in the app', () => {
  it("never confirms another user's capture", async () => {
    const settle = jest.fn(async () => 'tx-1');
    const update = jest.fn();

    await expect(
      confirmCapture({
        userId: 'user-b',
        capture: {
          id: 'cap-a',
          userId: 'user-a',
          source: 'terminal',
          kind: 'text',
          status: 'extracted',
          mimeType: null,
          storagePath: null,
          pendingItemId: 'pi-a',
          pendingItemIds: ['pi-a'],
          proposal: [MOVEMENT],
          error: null,
          createdAt: '2026-12-04T12:00:00.000Z',
          updatedAt: '2026-12-04T12:00:00.000Z',
        },
        pendingItemId: 'pi-a',
        transaction: {
          type: TransactionType.EXPENSE,
          accountId: 'acc-1',
          currencyCode: 'USD',
          amountMinor: 1234,
          date: '2026-12-04',
          description: 'Almuerzo',
        },
        pendingItems: { settle },
        captures: { update },
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });

    expect(settle).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});
