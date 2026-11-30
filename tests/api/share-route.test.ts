/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/share/route';
import { createShareDependencies } from '@/app/share/dependencies';
import { getAuthenticatedUser } from '@/lib/auth/get-authenticated-user';
import { AuthError } from '@/lib/errors/auth-error';
import type { ShareDependencies } from '@/app/share/dependencies';
import type {
  CaptureInboxItem,
  CaptureInboxStore,
} from '@/lib/api/capture-inbox/types';

jest.mock('@/lib/auth/get-authenticated-user', () => ({
  getAuthenticatedUser: jest.fn(),
}));

jest.mock('@/app/share/dependencies', () => ({
  createShareDependencies: jest.fn(),
}));

const mockGetAuthenticatedUser = getAuthenticatedUser as jest.MockedFunction<
  typeof getAuthenticatedUser
>;
const mockCreateShareDependencies =
  createShareDependencies as jest.MockedFunction<
    typeof createShareDependencies
  >;

const SESSION_USER = 'user-a';
const OTHER_USER = 'user-b';

const MOVEMENT = {
  date: '2026-12-05',
  dateInferred: false,
  amount: 12.34,
  currency: 'USD',
  type: 'EXPENSE' as const,
  description: 'Almuerzo con el banco',
  categoryId: 'cat-1',
  accountId: 'acc-1',
  sourceImage: 0,
  confidence: 'HIGH' as const,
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
        createdAt: '2026-12-05T12:00:00.000Z',
        updatedAt: '2026-12-05T12:00:00.000Z',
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
    },
  };
}

interface Harness {
  dependencies: ShareDependencies;
  captures: ReturnType<typeof createCaptureStore>;
  app: ReturnType<typeof createAppData>;
}

function createHarness(): Harness {
  const captures = createCaptureStore();
  const app = createAppData();
  return {
    captures,
    app,
    dependencies: {
      captures: captures.store,
      app,
      extract: jest.fn(async () => [MOVEMENT]),
    },
  };
}

function shareRequest(
  form: FormData,
  headers: Record<string, string> = {}
): NextRequest {
  return new NextRequest('http://localhost/share', {
    method: 'POST',
    headers,
    body: form,
  });
}

function screenshotShare(extra: Record<string, string> = {}): FormData {
  const form = new FormData();
  form.set(
    'files',
    new File([new Uint8Array([1, 2, 3, 4])], 'captura.png', {
      type: 'image/png',
    })
  );
  for (const [key, value] of Object.entries(extra)) form.set(key, value);
  return form;
}

describe('POST /share', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetAuthenticatedUser.mockResolvedValue(SESSION_USER);
  });

  it('receives a shared screenshot and redirects to the captures screen', async () => {
    const harness = createHarness();
    mockCreateShareDependencies.mockResolvedValue(harness.dependencies);

    const response = await POST(
      shareRequest(
        screenshotShare({ title: 'Cena', text: 'Pagado con débito' })
      )
    );

    expect(mockGetAuthenticatedUser).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('http://localhost/capturas');
    expect(harness.captures.store.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: SESSION_USER,
        source: 'share',
        kind: 'image',
        mimeType: 'image/png',
      })
    );
    expect(harness.captures.store.upload).toHaveBeenCalledTimes(1);
    expect(harness.app.pendingItems.create).toHaveBeenCalledTimes(1);
  });

  it('accepts an audio share', async () => {
    const harness = createHarness();
    mockCreateShareDependencies.mockResolvedValue(harness.dependencies);

    const form = new FormData();
    form.set(
      'files',
      new File([new Uint8Array([9, 9, 9])], 'nota.webm', { type: 'audio/webm' })
    );

    const response = await POST(shareRequest(form));

    expect(response.status).toBe(303);
    expect(harness.captures.store.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: SESSION_USER,
        source: 'share',
        kind: 'audio',
        mimeType: 'audio/webm',
      })
    );
    expect(harness.captures.store.upload).toHaveBeenCalledTimes(1);
  });

  it('accepts a text-only share as a text capture', async () => {
    const harness = createHarness();
    mockCreateShareDependencies.mockResolvedValue(harness.dependencies);

    const form = new FormData();
    form.set('title', 'Taxi');
    form.set('text', 'Taxi 8 dólares de la terminal al hotel');

    const response = await POST(shareRequest(form));

    expect(response.status).toBe(303);
    expect(harness.captures.store.create).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'share', kind: 'text' })
    );
    expect(harness.captures.store.upload).not.toHaveBeenCalled();
    expect(harness.captures.store.update).toHaveBeenCalledWith(
      'cap-1',
      SESSION_USER,
      expect.objectContaining({
        extraction: expect.objectContaining({
          text: 'Taxi 8 dólares de la terminal al hotel',
        }),
      })
    );
  });

  it('refuses an image above the 10 MB inbox cap with a typed error', async () => {
    const harness = createHarness();
    mockCreateShareDependencies.mockResolvedValue(harness.dependencies);

    const oversize = new Uint8Array(10 * 1024 * 1024 + 1);
    const form = new FormData();
    form.set(
      'files',
      new File([oversize], 'enorme.png', { type: 'image/png' })
    );

    const response = await POST(shareRequest(form));
    const payload = await response.json();

    expect(response.status).toBe(413);
    expect(payload.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(payload.error.details).toEqual(
      expect.objectContaining({ maxBytes: 10 * 1024 * 1024 })
    );
    expect(mockCreateShareDependencies).not.toHaveBeenCalled();
    expect(harness.captures.store.create).not.toHaveBeenCalled();
  });

  it('refuses an audio share above the 4 MB inbox cap with a typed error', async () => {
    const harness = createHarness();
    mockCreateShareDependencies.mockResolvedValue(harness.dependencies);

    const oversize = new Uint8Array(4 * 1024 * 1024 + 1);
    const form = new FormData();
    form.set(
      'files',
      new File([oversize], 'largo.webm', { type: 'audio/webm' })
    );

    const response = await POST(shareRequest(form));
    const payload = await response.json();

    expect(response.status).toBe(413);
    expect(payload.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(harness.captures.store.create).not.toHaveBeenCalled();
  });

  it('refuses an unsupported file type with a typed error', async () => {
    const harness = createHarness();
    mockCreateShareDependencies.mockResolvedValue(harness.dependencies);

    const form = new FormData();
    form.set(
      'files',
      new File([new Uint8Array([1, 2, 3])], 'contrato.pdf', {
        type: 'application/pdf',
      })
    );

    const response = await POST(shareRequest(form));
    const payload = await response.json();

    expect(response.status).toBe(415);
    expect(payload.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(payload.error.details).toEqual(
      expect.objectContaining({ mimeType: 'application/pdf' })
    );
    expect(harness.captures.store.create).not.toHaveBeenCalled();
  });

  it('refuses an unauthenticated share', async () => {
    const harness = createHarness();
    mockCreateShareDependencies.mockResolvedValue(harness.dependencies);
    mockGetAuthenticatedUser.mockRejectedValue(
      new AuthError('Authentication failed')
    );

    const response = await POST(shareRequest(screenshotShare()));
    const payload = await response.json();

    expect(response.status).toBe(401);
    expect(payload.error.code).toBe('AUTH_ERROR');
    expect(mockCreateShareDependencies).not.toHaveBeenCalled();
    expect(harness.captures.store.create).not.toHaveBeenCalled();
  });

  it('never takes ownership from the submitted form', async () => {
    const harness = createHarness();
    mockCreateShareDependencies.mockResolvedValue(harness.dependencies);

    const response = await POST(
      shareRequest(screenshotShare({ user_id: OTHER_USER, userId: OTHER_USER }))
    );

    expect(response.status).toBe(303);
    expect(mockCreateShareDependencies).toHaveBeenCalledWith(SESSION_USER);
    expect(harness.captures.store.create).toHaveBeenCalledWith(
      expect.objectContaining({ userId: SESSION_USER })
    );
    expect(harness.captures.store.create).not.toHaveBeenCalledWith(
      expect.objectContaining({ userId: OTHER_USER })
    );
  });

  it('reports a failed extraction as a typed error and writes no movement', async () => {
    const harness = createHarness();
    harness.dependencies.extract = jest.fn(async () => {
      throw new Error('model unavailable');
    });
    mockCreateShareDependencies.mockResolvedValue(harness.dependencies);

    const response = await POST(shareRequest(screenshotShare()));
    const payload = await response.json();

    expect(response.status).toBe(502);
    expect(payload.error.code).toBe('CAPTURE_EXTRACTION_FAILED');
    // The capture row stays visible as failed; nothing became a movement.
    expect(harness.captures.store.update).toHaveBeenCalledWith(
      'cap-1',
      SESSION_USER,
      expect.objectContaining({ status: 'failed' })
    );
    expect(harness.app.pendingItems.create).not.toHaveBeenCalled();
  });

  it('answers JSON when the caller asks for JSON', async () => {
    const harness = createHarness();
    mockCreateShareDependencies.mockResolvedValue(harness.dependencies);

    const response = await POST(
      shareRequest(screenshotShare(), { accept: 'application/json' })
    );
    const payload = await response.json();

    expect(response.status).toBe(201);
    expect(payload.error).toBeNull();
    expect(payload.data.capture.source).toBe('share');
    expect(payload.data.capture.pendingItemIds).toEqual(['pi-1']);
  });

  it('rejects a non-multipart body', async () => {
    const harness = createHarness();
    mockCreateShareDependencies.mockResolvedValue(harness.dependencies);

    const response = await POST(
      new NextRequest('http://localhost/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'café' }),
      })
    );
    const payload = await response.json();

    expect(response.status).toBe(415);
    expect(payload.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(harness.captures.store.create).not.toHaveBeenCalled();
  });
});

describe('GET /share', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('sends a browser that cannot share to the captures screen', async () => {
    const response = await GET(new NextRequest('http://localhost/share'));

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('http://localhost/capturas');
    expect(mockGetAuthenticatedUser).not.toHaveBeenCalled();
  });
});
