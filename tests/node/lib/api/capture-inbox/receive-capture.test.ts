import { AppError } from '@/lib/errors/app-error';
import { receiveCapture } from '@/lib/api/capture-inbox/receive-capture';
import type {
  CaptureAppData,
  CaptureInboxStore,
  CaptureInboxItem,
  ExtractCaptureInput,
} from '@/lib/api/capture-inbox/types';

function dataUrl(mimeType: string, bytes: Uint8Array): string {
  return `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`;
}

function createCaptureStore() {
  let sequence = 0;
  const rows = new Map<string, CaptureInboxItem>();

  const store = {
    create: jest.fn(
      async (input: Parameters<CaptureInboxStore['create']>[0]) => {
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
      }
    ),
    update: jest.fn(
      async (id: string, userId: string, patch: Record<string, unknown>) => {
        const current = rows.get(id);
        if (!current || current.userId !== userId) {
          throw new Error('Capture not found');
        }
        const updated = { ...current, ...patch } as CaptureInboxItem;
        rows.set(id, updated);
        return updated;
      }
    ),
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
  } satisfies CaptureAppData;
}

function createDeps(
  overrides: {
    store?: ReturnType<typeof createCaptureStore>['store'];
    app?: ReturnType<typeof createAppData>;
    extract?: jest.Mock;
  } = {}
) {
  const captures = overrides.store ?? createCaptureStore().store;
  const app = overrides.app ?? createAppData();
  const extract =
    overrides.extract ??
    jest.fn(async (_input: ExtractCaptureInput) => [
      {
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
      },
    ]);

  return { captures, app, extract };
}

describe('receiveCapture', () => {
  it('creates the capture, uploads it and one pending item per movement', async () => {
    const { store } = createCaptureStore();
    const app = createAppData();
    const deps = createDeps({ store, app });

    const result = await receiveCapture(
      {
        userId: 'user-a',
        body: {
          image: dataUrl('image/png', new Uint8Array([1, 2, 3])),
          note: 'almuerzo',
          source: 'share',
        },
      },
      deps
    );

    expect(store.create).toHaveBeenCalledWith({
      userId: 'user-a',
      source: 'share',
      kind: 'image',
      mimeType: 'image/png',
    });
    expect(store.upload).toHaveBeenCalledWith({
      userId: 'user-a',
      path: 'user-a/image/cap-1.bin',
      data: expect.any(Uint8Array),
      mimeType: 'image/png',
    });
    expect(deps.extract).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'image',
        note: 'almuerzo',
        accounts: [{ id: 'acc-1', name: 'Wallet', currencyCode: 'USD' }],
        categories: [{ id: 'cat-1', name: 'Food', kind: 'EXPENSE' }],
      })
    );
    expect(app.pendingItems.create).toHaveBeenCalledWith('user-a', {
      kind: 'receipt',
      name: 'Almuerzo',
      amountBaseMinor: 1234,
    });
    expect(store.update).toHaveBeenCalledWith(
      'cap-1',
      'user-a',
      expect.objectContaining({
        status: 'extracted',
        pendingItemId: 'pi-1',
        extraction: expect.objectContaining({
          pendingItemIds: ['pi-1'],
          movements: [expect.objectContaining({ description: 'Almuerzo' })],
        }),
      })
    );
    expect(result.capture.status).toBe('extracted');
    expect(result.capture.pendingItemIds).toEqual(['pi-1']);
    expect(result.capture.proposal).toHaveLength(1);
  });

  it('never converts a foreign currency into the base amount', async () => {
    const app = createAppData();
    const extract = jest.fn(async () => [
      {
        date: '2026-12-04',
        dateInferred: false,
        amount: 500,
        currency: 'VES',
        type: 'EXPENSE' as const,
        description: 'Mercado',
        categoryId: null,
        accountId: null,
        sourceImage: null,
        confidence: 'MEDIUM' as const,
        merchant: null,
      },
    ]);
    const deps = createDeps({ app, extract });

    await receiveCapture(
      { userId: 'user-a', body: { text: 'mercado 500' } },
      deps
    );

    expect(app.pendingItems.create).toHaveBeenCalledWith('user-a', {
      kind: 'receipt',
      name: 'Mercado',
      amountBaseMinor: null,
    });
  });

  it('does not touch storage for a text capture', async () => {
    const { store } = createCaptureStore();
    const deps = createDeps({ store });

    await receiveCapture(
      { userId: 'user-a', body: { text: 'café 3 dólares' } },
      deps
    );

    expect(store.upload).not.toHaveBeenCalled();
    expect(deps.extract).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'text', text: 'café 3 dólares' })
    );
  });

  it('leaves the capture failed with no pending item when extraction fails', async () => {
    const { store } = createCaptureStore();
    const app = createAppData();
    const extract = jest.fn(async () => {
      throw new Error('model unavailable');
    });
    const deps = createDeps({ store, app, extract });

    await expect(
      receiveCapture(
        {
          userId: 'user-a',
          body: { image: dataUrl('image/png', new Uint8Array([1])) },
        },
        deps
      )
    ).rejects.toMatchObject({
      code: 'CAPTURE_EXTRACTION_FAILED',
      statusCode: 502,
    });

    expect(app.pendingItems.create).not.toHaveBeenCalled();
    expect(store.update).toHaveBeenCalledWith(
      'cap-1',
      'user-a',
      expect.objectContaining({
        status: 'failed',
        extraction: expect.objectContaining({
          pendingItemIds: [],
          movements: [],
          error: 'model unavailable',
        }),
      })
    );
  });

  it('leaves the capture failed when the object upload fails', async () => {
    const { store } = createCaptureStore();
    const app = createAppData();
    store.upload.mockRejectedValueOnce(new Error('storage down'));
    const deps = createDeps({ store, app });

    await expect(
      receiveCapture(
        {
          userId: 'user-a',
          body: { image: dataUrl('image/png', new Uint8Array([1])) },
        },
        deps
      )
    ).rejects.toBeInstanceOf(AppError);

    expect(deps.extract).not.toHaveBeenCalled();
    expect(app.pendingItems.create).not.toHaveBeenCalled();
    expect(store.update).toHaveBeenCalledWith(
      'cap-1',
      'user-a',
      expect.objectContaining({ status: 'failed' })
    );
  });

  it('preserves a typed extraction error such as unavailable audio', async () => {
    const { store } = createCaptureStore();
    const extract = jest.fn(async () => {
      throw new AppError(
        'Audio capture is not available',
        'AUDIO_CAPTURE_UNAVAILABLE',
        503
      );
    });
    const deps = createDeps({ store, extract });

    await expect(
      receiveCapture(
        {
          userId: 'user-a',
          body: { audio: dataUrl('audio/webm', new Uint8Array([1])) },
        },
        deps
      )
    ).rejects.toMatchObject({
      code: 'AUDIO_CAPTURE_UNAVAILABLE',
      statusCode: 503,
    });

    expect(store.update).toHaveBeenCalledWith(
      'cap-1',
      'user-a',
      expect.objectContaining({ status: 'failed' })
    );
  });
});
