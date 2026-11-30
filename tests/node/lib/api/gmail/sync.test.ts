import {
  MAX_GMAIL_AUDIO_BYTES,
  MAX_GMAIL_IMAGE_BYTES,
  syncGmailForUser,
  type GmailSyncConnection,
  type GmailSyncDependencies,
} from '@/lib/api/gmail/sync';
import {
  GMAIL_TOKEN_ENCRYPTION_KEY_ENV,
  encryptRefreshToken,
} from '@/lib/api/gmail/crypto';
import { receiveCapture } from '@/lib/api/capture-inbox/receive-capture';
import type {
  CaptureInboxItem,
  CaptureInboxStore,
  CaptureAppData,
  ExtractCaptureFn,
} from '@/lib/api/capture-inbox/types';

// The cron decrypts the stored envelope, so the sync is exercised with a real
// AES-256-GCM envelope and a real key, never with a fake ciphertext.
process.env[GMAIL_TOKEN_ENCRYPTION_KEY_ENV] = Buffer.alloc(32, 3).toString(
  'base64'
);
const ENCRYPTED_REFRESH_TOKEN = encryptRefreshToken('refresh-token-1');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const MESSAGE_ID = 'msg-1';

const IMAGE_BYTES = new Uint8Array([1, 2, 3, 4, 5]);
const AUDIO_BYTES = new Uint8Array([9, 8, 7]);

/** In-memory `capture_inbox` + bucket, enough to run the real receiver. */
function createInboxHarness() {
  const rows: CaptureInboxItem[] = [];
  const uploads: { path: string; data: Uint8Array; mimeType: string }[] = [];
  const pendingItems: {
    id: string;
    name: string;
    amountBaseMinor: number | null;
  }[] = [];
  let sequence = 0;

  const store: CaptureInboxStore = {
    async create(input) {
      sequence += 1;
      const row: CaptureInboxItem = {
        id: `capture-${sequence}`,
        userId: input.userId,
        source: input.source,
        kind: input.kind,
        storagePath:
          input.kind === 'text'
            ? null
            : `${input.userId}/${input.kind}/capture-${sequence}.bin`,
        mimeType: input.kind === 'text' ? null : (input.mimeType ?? null),
        status: 'received',
        extraction: null,
        pendingItemId: null,
        createdAt: '2026-12-05T10:00:00.000Z',
        updatedAt: '2026-12-05T10:00:00.000Z',
      };
      rows.push(row);
      return row;
    },
    async findByUser(userId) {
      return rows.filter((row) => row.userId === userId);
    },
    async findByIdForUser(id, userId) {
      return rows.find((row) => row.id === id && row.userId === userId) ?? null;
    },
    async update(id, userId, patch) {
      const row = rows.find((item) => item.id === id && item.userId === userId);
      if (!row) throw new Error('capture not found');
      if (patch.status !== undefined) row.status = patch.status;
      if (patch.extraction !== undefined) row.extraction = patch.extraction;
      if (patch.pendingItemId !== undefined) {
        row.pendingItemId = patch.pendingItemId;
      }
      return row;
    },
    async upload(input) {
      uploads.push({
        path: input.path,
        data: input.data,
        mimeType: input.mimeType,
      });
    },
  };

  const app: CaptureAppData = {
    accounts: {
      async findByUserId() {
        return [{ id: 'acc-1', name: 'Banesco', currencyCode: 'USD' }];
      },
    },
    categories: {
      async findActive() {
        return [{ id: 'cat-1', name: 'Comida', kind: 'EXPENSE' as const }];
      },
    },
    pendingItems: {
      async create(_userId, data) {
        const item = {
          id: `pending-${pendingItems.length + 1}`,
          name: data.name,
          amountBaseMinor: data.amountBaseMinor ?? null,
        };
        pendingItems.push(item);
        return { id: item.id };
      },
    },
  };

  const extract: ExtractCaptureFn = async () => [
    {
      date: '2026-12-05',
      dateInferred: false,
      amount: 25,
      currency: 'USD',
      type: 'EXPENSE' as const,
      description: 'Compra en abastos',
      categoryId: null,
      accountId: null,
      sourceImage: 0,
      confidence: 'high' as const,
      merchant: null,
    },
  ];

  return { rows, uploads, pendingItems, store, app, extract };
}

function createCredentialsStore() {
  const claims = new Map<string, { captureId: string | null }>();
  const syncState: { lastHistoryId?: string | null; lastSyncedAt?: string }[] =
    [];
  const releases: string[] = [];

  return {
    claims,
    syncState,
    releases,
    store: {
      async claimMessage(userId: string, messageId: string) {
        const key = `${userId}:${messageId}`;
        if (claims.has(key)) return false;
        claims.set(key, { captureId: null });
        return true;
      },
      async attachCaptureToMessage(
        userId: string,
        messageId: string,
        captureId: string
      ) {
        const key = `${userId}:${messageId}`;
        const claim = claims.get(key);
        if (claim && claim.captureId === null) claim.captureId = captureId;
      },
      async releaseMessageClaim(userId: string, messageId: string) {
        releases.push(`${userId}:${messageId}`);
        claims.delete(`${userId}:${messageId}`);
      },
      async updateSyncState(
        _userId: string,
        state: { lastHistoryId?: string | null; lastSyncedAt?: string }
      ) {
        syncState.push(state);
      },
    },
  };
}

interface HarnessOptions {
  messageIds?: string[];
  attachments?: {
    partId: string;
    filename: string;
    mimeType: string;
    size: number;
    attachmentId: string;
  }[];
  bytes?: Record<string, Uint8Array>;
  refreshError?: Error;
  subject?: string;
}

function createDependencies(options: HarnessOptions = {}) {
  const inbox = createInboxHarness();
  const credentials = createCredentialsStore();
  const receivedBodies: Record<string, unknown>[] = [];

  const gmail = {
    async refreshAccessToken() {
      if (options.refreshError) throw options.refreshError;
      return { accessToken: 'access-1', refreshToken: null };
    },
    async listNewMessages() {
      return {
        messageIds: options.messageIds ?? [MESSAGE_ID],
        historyId: '9001',
      };
    },
    async fetchMessage({
      messageId,
    }: {
      accessToken: string;
      messageId: string;
    }) {
      return {
        id: messageId,
        threadId: 'thread-1',
        subject: options.subject ?? 'Nota de debito',
        from: 'Banco <banco@example.com>',
        internalDate: '2026-12-05T10:00:00.000Z',
        attachments: options.attachments ?? [
          {
            partId: '1',
            filename: 'movimiento.jpg',
            mimeType: 'image/jpeg',
            size: 5,
            attachmentId: 'att-1',
          },
        ],
      };
    },
    async downloadAttachment({
      attachmentId,
    }: {
      accessToken: string;
      messageId: string;
      attachmentId: string;
    }) {
      const bytes = options.bytes?.[attachmentId];
      if (bytes) return bytes;
      return attachmentId === 'att-audio' ? AUDIO_BYTES : IMAGE_BYTES;
    },
  };

  const deps: GmailSyncDependencies = {
    credentials: credentials.store,
    gmail,
    receive: async (userId, body) => {
      receivedBodies.push(body);
      const result = await receiveCapture(
        { userId, body },
        { captures: inbox.store, app: inbox.app, extract: inbox.extract }
      );
      return { capture: { id: result.capture.id } };
    },
    now: () => '2026-12-05T12:00:00.000Z',
  };

  return { inbox, credentials, deps, receivedBodies };
}

function connection(
  overrides: Partial<GmailSyncConnection> = {}
): GmailSyncConnection {
  return {
    userId: USER_ID,
    email: 'me@example.com',
    label: 'FinTec',
    lastHistoryId: null,
    encryptedRefreshToken: ENCRYPTED_REFRESH_TOKEN,
    ...overrides,
  };
}

describe('gmail message sync into the capture inbox (T6, #151)', () => {
  it('turns one attachment into one capture with its pending item', async () => {
    const harness = createDependencies();

    const summary = await syncGmailForUser(
      { connection: connection() },
      harness.deps
    );

    expect(summary.status).toBe('ok');
    expect(summary.capturesCreated).toBe(1);
    expect(summary.messagesSeen).toBe(1);

    // The inbox row came from Gmail, carries the downloaded bytes and knows
    // its mime type: the capture is indistinguishable from an in-app upload.
    expect(harness.inbox.rows).toHaveLength(1);
    expect(harness.inbox.rows[0]).toMatchObject({
      userId: USER_ID,
      source: 'gmail',
      kind: 'image',
      mimeType: 'image/jpeg',
      status: 'extracted',
    });
    expect(harness.inbox.uploads).toHaveLength(1);
    expect(harness.inbox.uploads[0].data).toEqual(IMAGE_BYTES);
    expect(harness.inbox.uploads[0].mimeType).toBe('image/jpeg');

    // The proposal is pending, never money: exactly one pending item exists and
    // the capture points at it.
    expect(harness.inbox.pendingItems).toHaveLength(1);
    expect(harness.inbox.rows[0].pendingItemId).toBe('pending-1');

    // The body handed to the inbox uses the canonical `source: 'gmail'` value.
    expect(harness.receivedBodies[0]).toMatchObject({
      source: 'gmail',
      note: 'Nota de debito',
    });
    expect(String(harness.receivedBodies[0].image)).toMatch(
      /^data:image\/jpeg;base64,/
    );

    // The message is claimed and linked to the capture it produced.
    expect(harness.credentials.claims.get(`${USER_ID}:${MESSAGE_ID}`)).toEqual({
      captureId: 'capture-1',
    });
    // The incremental cursor advanced for the next run.
    expect(harness.credentials.syncState.at(-1)).toMatchObject({
      lastHistoryId: '9001',
      lastSyncedAt: '2026-12-05T12:00:00.000Z',
    });
  });

  it('creates one capture even when the same message appears twice', async () => {
    const harness = createDependencies();

    const first = await syncGmailForUser(
      { connection: connection() },
      harness.deps
    );
    const second = await syncGmailForUser(
      { connection: connection({ lastHistoryId: '9001' }) },
      harness.deps
    );

    expect(first.capturesCreated).toBe(1);
    expect(second.capturesCreated).toBe(0);
    expect(second.alreadyProcessed).toBe(1);
    expect(harness.inbox.rows).toHaveLength(1);
    expect(harness.inbox.pendingItems).toHaveLength(1);
    expect(harness.receivedBodies).toHaveLength(1);
  });

  it('skips an email without a usable attachment', async () => {
    const harness = createDependencies({
      attachments: [
        {
          partId: '0',
          filename: 'movimiento.pdf',
          mimeType: 'application/pdf',
          size: 10,
          attachmentId: 'att-pdf',
        },
      ],
    });

    const summary = await syncGmailForUser(
      { connection: connection() },
      harness.deps
    );

    expect(summary.status).toBe('ok');
    expect(summary.capturesCreated).toBe(0);
    expect(summary.skippedWithoutAttachment).toBe(1);
    expect(harness.inbox.rows).toHaveLength(0);
    expect(harness.receivedBodies).toHaveLength(0);
  });

  it('skips an attachment that exceeds the inbox size cap', async () => {
    const harness = createDependencies({
      attachments: [
        {
          partId: '1',
          filename: 'huge.png',
          mimeType: 'image/png',
          size: MAX_GMAIL_IMAGE_BYTES + 1,
          attachmentId: 'att-huge',
        },
      ],
    });

    const summary = await syncGmailForUser(
      { connection: connection() },
      harness.deps
    );

    expect(summary.capturesCreated).toBe(0);
    expect(summary.skippedWithoutAttachment).toBe(1);
    expect(harness.inbox.rows).toHaveLength(0);
  });

  it('accepts an audio attachment under the tighter audio cap', async () => {
    const harness = createDependencies({
      attachments: [
        {
          partId: '1',
          filename: 'nota.mp3',
          mimeType: 'audio/mpeg',
          size: MAX_GMAIL_AUDIO_BYTES - 1,
          attachmentId: 'att-audio',
        },
      ],
    });

    const summary = await syncGmailForUser(
      { connection: connection() },
      harness.deps
    );

    expect(summary.capturesCreated).toBe(1);
    expect(harness.inbox.rows[0].kind).toBe('audio');
    expect(harness.inbox.uploads[0].data).toEqual(AUDIO_BYTES);
  });

  it('reports a revoked token as a per-user failure and touches no capture', async () => {
    const harness = createDependencies({
      refreshError: Object.assign(new Error('Gmail token revoked'), {
        code: 'GMAIL_TOKEN_REVOKED',
        statusCode: 401,
      }),
    });

    const summary = await syncGmailForUser(
      { connection: connection() },
      harness.deps
    );

    expect(summary.status).toBe('failed');
    expect(summary.errorCode).toBe('GMAIL_TOKEN_REVOKED');
    expect(summary.capturesCreated).toBe(0);
    expect(summary.summary).toContain('me@example.com');
    expect(harness.inbox.rows).toHaveLength(0);
  });

  it('reclaims nothing and duplicates nothing when a later step fails', async () => {
    const harness = createDependencies();
    // The very first attachment fails before any capture exists, so the claim
    // is released and the next run may retry the same message.
    const failingDeps: GmailSyncDependencies = {
      ...harness.deps,
      gmail: {
        ...harness.deps.gmail,
        async downloadAttachment() {
          throw new Error('attachment download failed');
        },
      },
    };

    const summary = await syncGmailForUser(
      { connection: connection() },
      failingDeps
    );

    expect(summary.status).toBe('failed');
    expect(summary.failedMessages).toBe(1);
    expect(summary.capturesCreated).toBe(0);
    expect(harness.credentials.releases).toEqual([`${USER_ID}:${MESSAGE_ID}`]);
    expect(harness.inbox.rows).toHaveLength(0);

    // A later successful run creates exactly one capture.
    const retry = await syncGmailForUser(
      { connection: connection() },
      harness.deps
    );
    expect(retry.capturesCreated).toBe(1);
    expect(harness.inbox.rows).toHaveLength(1);
  });

  it('keeps a successful capture when a second attachment of the same email fails', async () => {
    const harness = createDependencies({
      attachments: [
        {
          partId: '1',
          filename: 'ok.png',
          mimeType: 'image/png',
          size: 5,
          attachmentId: 'att-1',
        },
        {
          partId: '2',
          filename: 'broken.png',
          mimeType: 'image/png',
          size: 5,
          attachmentId: 'att-broken',
        },
      ],
    });

    const flakyDeps: GmailSyncDependencies = {
      ...harness.deps,
      gmail: {
        ...harness.deps.gmail,
        async downloadAttachment(input: {
          accessToken: string;
          messageId: string;
          attachmentId: string;
        }) {
          if (input.attachmentId === 'att-broken') {
            throw new Error('attachment download failed');
          }
          return IMAGE_BYTES;
        },
      },
    };

    const summary = await syncGmailForUser(
      { connection: connection() },
      flakyDeps
    );

    expect(summary.capturesCreated).toBe(1);
    expect(summary.failedMessages).toBe(1);
    // The claim survives: releasing it would recreate the first capture on the
    // next run, which is the duplicate the task forbids.
    expect(harness.credentials.releases).toEqual([]);
    expect(harness.inbox.rows).toHaveLength(1);
  });
});
