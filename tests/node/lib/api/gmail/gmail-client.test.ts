import {
  createGmailClient,
  DEFAULT_MAX_MESSAGES_PER_RUN,
} from '@/lib/api/gmail/client';
import { AppError } from '@/lib/errors/app-error';

const ACCESS_TOKEN = 'access-token-1';

interface FetchCall {
  url: string;
  init: { headers?: Record<string, string> };
}

function mockJson(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

function calls(): FetchCall[] {
  return (global.fetch as jest.Mock).mock.calls.map(([url, init]) => ({
    url: String(url),
    init: init ?? {},
  }));
}

describe('gmail REST client (T6, #151)', () => {
  const client = createGmailClient();

  beforeEach(() => {
    global.fetch = jest.fn();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('refreshes an access token from the stored refresh token', async () => {
    process.env.GMAIL_CLIENT_ID = 'id';
    process.env.GMAIL_CLIENT_SECRET = 'secret';
    (global.fetch as jest.Mock).mockResolvedValue(
      mockJson({ access_token: 'fresh', expires_in: 3599 })
    );

    const session = await client.refreshAccessToken('refresh-1');

    expect(session.accessToken).toBe('fresh');
    expect(session.refreshToken).toBeNull();

    const body = new URLSearchParams(
      String((global.fetch as jest.Mock).mock.calls[0][1].body)
    );
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('refresh-1');
  });

  it('reports a revoked refresh token as a typed, per-user failure', async () => {
    process.env.GMAIL_CLIENT_ID = 'id';
    process.env.GMAIL_CLIENT_SECRET = 'secret';
    (global.fetch as jest.Mock).mockResolvedValue(
      mockJson({ error: 'invalid_grant' }, 400)
    );

    await expect(client.refreshAccessToken('refresh-1')).rejects.toMatchObject({
      code: 'GMAIL_TOKEN_REVOKED',
      statusCode: 401,
    });
  });

  it('keeps the rotated refresh token when Google returns one', async () => {
    process.env.GMAIL_CLIENT_ID = 'id';
    process.env.GMAIL_CLIENT_SECRET = 'secret';
    (global.fetch as jest.Mock).mockResolvedValue(
      mockJson({ access_token: 'fresh', refresh_token: 'rotated' })
    );

    const session = await client.refreshAccessToken('refresh-1');

    expect(session.refreshToken).toBe('rotated');
  });

  it('lists the messages that arrived after the stored history id', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(
        mockJson({ labels: [{ id: 'Label_1', name: 'FinTec' }] })
      )
      .mockResolvedValueOnce(
        mockJson({
          historyId: '9001',
          history: [
            { messagesAdded: [{ message: { id: 'm-1' } }] },
            {
              messagesAdded: [
                { message: { id: 'm-2' } },
                { message: { id: 'm-1' } },
              ],
            },
          ],
        })
      );

    const result = await client.listNewMessages({
      accessToken: ACCESS_TOKEN,
      label: 'FinTec',
      sinceHistoryId: '9000',
    });

    expect(result.messageIds).toEqual(['m-1', 'm-2']);
    expect(result.historyId).toBe('9001');

    const urls = calls().map((call) => call.url);
    expect(urls[0]).toContain('/gmail/v1/users/me/labels');
    expect(urls[1]).toContain('/gmail/v1/users/me/history');
    expect(urls[1]).toContain('startHistoryId=9000');
    expect(urls[1]).toContain('historyTypes=messageAdded');
    // The watcher reads the configured label, not the whole mailbox.
    expect(urls[1]).toContain('labelId=Label_1');
    expect(calls()[1].init.headers?.authorization).toBe(
      `Bearer ${ACCESS_TOKEN}`
    );
  });

  it('falls back to the label listing when the history window expired', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(
        mockJson({
          labels: [
            { id: 'Label_1', name: 'FinTec' },
            { id: 'INBOX', name: 'INBOX' },
          ],
        })
      )
      .mockResolvedValueOnce(mockJson({ error: { code: 404 } }, 404))
      .mockResolvedValueOnce(
        mockJson({ messages: [{ id: 'm-7' }, { id: 'm-8' }] })
      )
      .mockResolvedValueOnce(mockJson({ historyId: '9500' }));

    const result = await client.listNewMessages({
      accessToken: ACCESS_TOKEN,
      label: 'FinTec',
      sinceHistoryId: '9000',
    });

    expect(result.messageIds).toEqual(['m-7', 'm-8']);
    expect(result.historyId).toBe('9500');

    const urls = calls().map((call) => call.url);
    expect(urls[0]).toContain('/gmail/v1/users/me/labels');
    expect(urls[1]).toContain('/gmail/v1/users/me/history');
    expect(urls[2]).toContain('/gmail/v1/users/me/messages');
    expect(urls[2]).toContain('labelIds=Label_1');
    expect(urls[2]).toContain(`maxResults=${DEFAULT_MAX_MESSAGES_PER_RUN}`);
    expect(urls[2]).toContain('newer_than');
    expect(urls[3]).toContain('/gmail/v1/users/me/profile');
  });

  it('fails with a typed error when the configured label does not exist', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce(
      mockJson({ labels: [{ id: 'INBOX', name: 'INBOX' }] })
    );

    await expect(
      client.listNewMessages({
        accessToken: ACCESS_TOKEN,
        label: 'Missing',
        sinceHistoryId: null,
      })
    ).rejects.toMatchObject({ code: 'GMAIL_LABEL_NOT_FOUND' });
  });

  it('normalises the attachment parts a message carries', async () => {
    (global.fetch as jest.Mock).mockResolvedValue(
      mockJson({
        id: 'm-1',
        threadId: 't-1',
        internalDate: '1765000000000',
        payload: {
          mimeType: 'multipart/mixed',
          headers: [
            { name: 'Subject', value: 'Nota de debito' },
            { name: 'From', value: 'Banco <banco@example.com>' },
          ],
          parts: [
            { partId: '0', mimeType: 'text/plain', body: { size: 12 } },
            {
              partId: '1',
              mimeType: 'image/jpeg',
              filename: 'movimiento.jpg',
              body: { size: 2048, attachmentId: 'att-1' },
            },
            {
              partId: '2',
              mimeType: 'audio/mpeg',
              filename: 'nota.mp3',
              body: { size: 4096, attachmentId: 'att-2' },
            },
          ],
        },
      })
    );

    const message = await client.fetchMessage({
      accessToken: ACCESS_TOKEN,
      messageId: 'm-1',
    });

    expect(message.id).toBe('m-1');
    expect(message.subject).toBe('Nota de debito');
    expect(message.from).toBe('Banco <banco@example.com>');
    expect(message.attachments).toEqual([
      {
        partId: '1',
        filename: 'movimiento.jpg',
        mimeType: 'image/jpeg',
        size: 2048,
        attachmentId: 'att-1',
      },
      {
        partId: '2',
        filename: 'nota.mp3',
        mimeType: 'audio/mpeg',
        size: 4096,
        attachmentId: 'att-2',
      },
    ]);
  });

  it('finds attachments nested inside multipart containers', async () => {
    (global.fetch as jest.Mock).mockResolvedValue(
      mockJson({
        id: 'm-2',
        payload: {
          mimeType: 'multipart/mixed',
          parts: [
            {
              partId: '0',
              mimeType: 'multipart/alternative',
              parts: [
                {
                  partId: '0.1',
                  mimeType: 'image/png',
                  filename: 'inner.png',
                  body: { size: 100, attachmentId: 'att-inner' },
                },
              ],
            },
          ],
        },
      })
    );

    const message = await client.fetchMessage({
      accessToken: ACCESS_TOKEN,
      messageId: 'm-2',
    });

    expect(message.attachments).toEqual([
      expect.objectContaining({
        attachmentId: 'att-inner',
        mimeType: 'image/png',
      }),
    ]);
  });

  it('downloads attachment bytes as a Uint8Array', async () => {
    const bytes = Buffer.from('imagen');
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => bytes,
    });

    const data = await client.downloadAttachment({
      accessToken: ACCESS_TOKEN,
      messageId: 'm-1',
      attachmentId: 'att-1',
    });

    expect(data).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(data).toString()).toBe('imagen');
    expect(calls()[0].url).toContain(
      '/gmail/v1/users/me/messages/m-1/attachments/att-1'
    );
  });

  it('maps a failed message read to a typed error', async () => {
    (global.fetch as jest.Mock).mockResolvedValue(
      mockJson({ error: { code: 403 } }, 403)
    );

    await expect(
      client.fetchMessage({ accessToken: ACCESS_TOKEN, messageId: 'm-1' })
    ).rejects.toBeInstanceOf(AppError);
  });
});
