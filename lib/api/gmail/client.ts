import { AppError } from '@/lib/errors/app-error';
import { readGmailClientCredentials } from './oauth';
import {
  badGateway,
  getJson,
  googleErrorCode,
  postForm,
  requestBytes,
  type JsonResult,
} from './http';

/**
 * Read-only Gmail REST client (spec T6 / S6).
 *
 * Only four operations are needed and all of them are plain `fetch` calls, so
 * no Google SDK is added:
 *   1. exchange the stored refresh token for a short-lived access token,
 *   2. list the message ids added since the stored history cursor,
 *   3. read one message's metadata plus its attachment parts,
 *   4. download one attachment's bytes.
 *
 * Every listing is scoped to the configured label: the watcher reads what the
 * user filed under that label, not the whole mailbox.
 */

export const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
export const GMAIL_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

/** Bounds one cron run: a backlog is drained across runs, not in one request. */
export const DEFAULT_MAX_MESSAGES_PER_RUN = 25;

/** Fallback window when Google drops the history cursor (it expires in days). */
export const HISTORY_FALLBACK_QUERY = 'newer_than:2d';

export interface GmailAccessSession {
  accessToken: string;
  /** Google may rotate the refresh token; when it does, it must be re-stored. */
  refreshToken: string | null;
}

export interface GmailAttachmentPart {
  partId: string;
  filename: string;
  mimeType: string;
  size: number;
  attachmentId: string;
}

export interface GmailMessage {
  id: string;
  threadId: string | null;
  subject: string | null;
  from: string | null;
  internalDate: string | null;
  /** Every downloadable part; the sync decides which ones it can ingest. */
  attachments: GmailAttachmentPart[];
}

export interface GmailClient {
  refreshAccessToken(refreshToken: string): Promise<GmailAccessSession>;
  listNewMessages(input: {
    accessToken: string;
    label: string;
    sinceHistoryId: string | null;
    maxResults?: number;
  }): Promise<{ messageIds: string[]; historyId: string | null }>;
  fetchMessage(input: {
    accessToken: string;
    messageId: string;
  }): Promise<GmailMessage>;
  downloadAttachment(input: {
    accessToken: string;
    messageId: string;
    attachmentId: string;
  }): Promise<Uint8Array>;
}

interface GmailHeader {
  name?: string;
  value?: string;
}

interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { size?: number; attachmentId?: string };
  parts?: GmailPart[];
}

function headerValue(
  headers: GmailHeader[] | undefined,
  name: string
): string | null {
  const match = (headers ?? []).find(
    (header) => (header.name ?? '').toLowerCase() === name.toLowerCase()
  );
  return match?.value ?? null;
}

function collectAttachments(
  part: GmailPart | undefined,
  collected: GmailAttachmentPart[] = []
): GmailAttachmentPart[] {
  if (!part) return collected;

  const attachmentId = part.body?.attachmentId;
  if (typeof attachmentId === 'string' && attachmentId) {
    collected.push({
      partId: part.partId ?? '',
      filename: part.filename ?? '',
      mimeType: (part.mimeType ?? 'application/octet-stream').toLowerCase(),
      size: typeof part.body?.size === 'number' ? part.body.size : 0,
      attachmentId,
    });
  }

  // Attachments can sit inside multipart containers at any depth.
  for (const child of part.parts ?? []) collectAttachments(child, collected);

  return collected;
}

function apiFailure(operation: string, result: JsonResult): AppError {
  const googleError = googleErrorCode(result.payload);
  // 401/403 means the user revoked access or the grant is too narrow: report it
  // per user (the cron keeps going) instead of retrying as a server error.
  if (result.status === 401 || result.status === 403) {
    return new AppError(
      `Gmail ${operation} was denied (${googleError}); reconnect Gmail`,
      'GMAIL_ACCESS_REVOKED',
      401,
      { googleError, status: result.status }
    );
  }
  return badGateway(
    `Gmail ${operation} failed (${result.status} ${googleError})`,
    'GMAIL_API_FAILED'
  );
}

export function createGmailClient(): GmailClient {
  async function resolveLabelId(
    accessToken: string,
    label: string
  ): Promise<string> {
    const result = await getJson(`${GMAIL_API_BASE}/labels`, accessToken);
    if (!result.ok) throw apiFailure('label listing', result);

    const labels = Array.isArray(result.payload?.labels)
      ? (result.payload.labels as { id?: unknown; name?: unknown }[])
      : [];
    const wanted = label.trim().toLowerCase();
    const match = labels.find(
      (candidate) =>
        typeof candidate.name === 'string' &&
        candidate.name.trim().toLowerCase() === wanted
    );

    if (!match || typeof match.id !== 'string') {
      throw new AppError(
        `Gmail label "${label}" does not exist; create it and file the emails to capture there`,
        'GMAIL_LABEL_NOT_FOUND',
        404,
        { label }
      );
    }

    return match.id;
  }

  return {
    async refreshAccessToken(
      refreshToken: string
    ): Promise<GmailAccessSession> {
      const config = readGmailClientCredentials();

      const result = await postForm(GMAIL_TOKEN_ENDPOINT, {
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: config.clientId,
        client_secret: config.clientSecret,
      });

      const accessToken = result.payload?.access_token;
      if (!result.ok || typeof accessToken !== 'string') {
        const googleError = googleErrorCode(result.payload);
        if (googleError === 'invalid_grant') {
          throw new AppError(
            'Gmail refresh token was revoked or expired; reconnect Gmail',
            'GMAIL_TOKEN_REVOKED',
            401,
            { googleError }
          );
        }
        throw new AppError(
          `Gmail token refresh failed (${googleError})`,
          'GMAIL_TOKEN_REFRESH_FAILED',
          502,
          { googleError, status: result.status }
        );
      }

      return {
        accessToken,
        refreshToken:
          typeof result.payload?.refresh_token === 'string'
            ? result.payload.refresh_token
            : null,
      };
    },

    async listNewMessages(input) {
      const labelId = await resolveLabelId(input.accessToken, input.label);
      const maxResults = input.maxResults ?? DEFAULT_MAX_MESSAGES_PER_RUN;

      if (input.sinceHistoryId) {
        const historyUrl = new URL(`${GMAIL_API_BASE}/history`);
        historyUrl.searchParams.set('startHistoryId', input.sinceHistoryId);
        historyUrl.searchParams.set('historyTypes', 'messageAdded');
        historyUrl.searchParams.set('labelId', labelId);
        historyUrl.searchParams.set('maxResults', String(maxResults));

        const history = await getJson(historyUrl.toString(), input.accessToken);
        if (history.ok) {
          const entries = Array.isArray(history.payload?.history)
            ? (history.payload.history as {
                messagesAdded?: { message?: { id?: unknown } }[];
              }[])
            : [];
          const messageIds: string[] = [];
          for (const entry of entries) {
            for (const added of entry.messagesAdded ?? []) {
              const id = added.message?.id;
              if (typeof id === 'string' && !messageIds.includes(id)) {
                messageIds.push(id);
              }
            }
          }

          return {
            messageIds,
            historyId:
              typeof history.payload?.historyId === 'string'
                ? history.payload.historyId
                : null,
          };
        }

        // A 404 means the cursor aged out (Gmail keeps ~7 days of history).
        // Anything else is a real failure and must not be masked by a fallback.
        if (history.status !== 404)
          throw apiFailure('history listing', history);
      }

      const listUrl = new URL(`${GMAIL_API_BASE}/messages`);
      listUrl.searchParams.set('labelIds', labelId);
      listUrl.searchParams.set('maxResults', String(maxResults));
      listUrl.searchParams.set('q', HISTORY_FALLBACK_QUERY);

      const listing = await getJson(listUrl.toString(), input.accessToken);
      if (!listing.ok) throw apiFailure('message listing', listing);

      const messageIds = Array.isArray(listing.payload?.messages)
        ? (listing.payload.messages as { id?: unknown }[]).flatMap((message) =>
            typeof message.id === 'string' ? [message.id] : []
          )
        : [];

      const profile = await getJson(
        `${GMAIL_API_BASE}/profile`,
        input.accessToken
      );
      if (!profile.ok) throw apiFailure('profile read', profile);

      return {
        messageIds,
        historyId:
          typeof profile.payload?.historyId === 'string'
            ? profile.payload.historyId
            : null,
      };
    },

    async fetchMessage(input): Promise<GmailMessage> {
      const url = new URL(`${GMAIL_API_BASE}/messages/${input.messageId}`);
      url.searchParams.set('format', 'full');

      const result = await getJson(url.toString(), input.accessToken);
      if (!result.ok) throw apiFailure('message read', result);

      const payload = result.payload ?? {};
      const body = (payload.payload ?? {}) as GmailPart;
      const headers = body.headers;
      const internalDate = payload.internalDate;
      const parsedDate =
        typeof internalDate === 'string' && internalDate
          ? Number(internalDate)
          : Number.NaN;

      return {
        id: typeof payload.id === 'string' ? payload.id : input.messageId,
        threadId:
          typeof payload.threadId === 'string' ? payload.threadId : null,
        subject: headerValue(headers, 'Subject'),
        from: headerValue(headers, 'From'),
        internalDate: Number.isFinite(parsedDate)
          ? new Date(parsedDate).toISOString()
          : null,
        attachments: collectAttachments(body),
      };
    },

    async downloadAttachment(input): Promise<Uint8Array> {
      const url = `${GMAIL_API_BASE}/messages/${input.messageId}/attachments/${input.attachmentId}`;
      const result = await requestBytes(url, {
        headers: { authorization: `Bearer ${input.accessToken}` },
      });

      if (!result.ok) {
        throw apiFailure('attachment download', {
          ok: false,
          status: result.status,
          payload: null,
        });
      }

      return result.bytes;
    },
  };
}
