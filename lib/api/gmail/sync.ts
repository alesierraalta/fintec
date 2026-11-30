import { AppError } from '@/lib/errors/app-error';
import type { GmailClient, GmailMessage, GmailAttachmentPart } from './client';
import { decryptRefreshToken, encryptRefreshToken } from './crypto';
import type {
  GmailSyncConnection,
  GmailSyncStateStore,
} from '@/repositories/supabase/gmail-credentials-repository';

/**
 * Gmail → capture inbox sync (spec T6; S2 and S6).
 *
 * One run, one user:
 *   1. decrypt the stored refresh token and exchange it for an access token,
 *   2. list the messages added since the stored history cursor, on the
 *      configured label only,
 *   3. claim each message id in `gmail_processed_messages` BEFORE doing any
 *      work, so a replayed message can never produce a second capture,
 *   4. download each usable attachment and hand it to `receiveCapture` with
 *      `source: 'gmail'`, exactly like a terminal or share upload,
 *   5. advance the history cursor.
 *
 * NOTHING HERE WRITES MONEY. The attachments become inbox rows plus pending
 * items, and the user confirms every movement in the app (spec S2a / L5).
 *
 * Useful attachments are images (≤ 10 MB) and audio (≤ 4 MB), the same caps the
 * inbox enforces; anything else is ignored. A failure never deletes or
 * duplicates an existing capture: the only cleanup that can run is releasing a
 * claim that produced no capture yet.
 */

export const MAX_GMAIL_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_GMAIL_AUDIO_BYTES = 4 * 1024 * 1024;

/** The note that travels with the capture, kept short and human. */
const MAX_NOTE_LENGTH = 200;

export type GmailCaptureKind = 'image' | 'audio';

export interface UsableGmailAttachment {
  part: GmailAttachmentPart;
  kind: GmailCaptureKind;
}

/** Hands the canonical body to the shared inbox; returns the new capture id. */
export type ReceiveGmailCaptureFn = (
  userId: string,
  body: Record<string, unknown>
) => Promise<{ capture: { id: string } }>;

export interface GmailSyncDependencies {
  credentials: GmailSyncStateStore;
  gmail: GmailClient;
  receive: ReceiveGmailCaptureFn;
  now?: () => string;
}

export interface GmailSyncInput {
  connection: GmailSyncConnection;
  maxMessages?: number;
}

export type GmailSyncStatus = 'ok' | 'partial' | 'failed';

export interface GmailSyncSummary {
  userId: string;
  email: string;
  label: string;
  status: GmailSyncStatus;
  /** One human-readable line, suitable for the cron response body. */
  summary: string;
  messagesSeen: number;
  capturesCreated: number;
  alreadyProcessed: number;
  skippedWithoutAttachment: number;
  failedMessages: number;
  error?: string;
  errorCode?: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown Gmail sync error';
}

function errorCodeOf(error: unknown): string {
  if (error instanceof AppError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'GMAIL_SYNC_FAILED';
}

function capFor(kind: GmailCaptureKind): number {
  return kind === 'image' ? MAX_GMAIL_IMAGE_BYTES : MAX_GMAIL_AUDIO_BYTES;
}

/**
 * Picks the attachments the inbox can accept. An attachment of unknown size
 * (`size <= 0`) is tentatively accepted and re-checked after download, so a
 * missing `body.size` from Gmail does not silently drop a valid screenshot.
 */
export function usableAttachment(
  part: GmailAttachmentPart
): UsableGmailAttachment | null {
  const mimeType = part.mimeType.toLowerCase();
  const kind: GmailCaptureKind | null = mimeType.startsWith('image/')
    ? 'image'
    : mimeType.startsWith('audio/')
      ? 'audio'
      : null;

  if (!kind) return null;
  if (part.size > capFor(kind)) return null;

  return { part, kind };
}

function noteFor(message: GmailMessage, part: GmailAttachmentPart): string {
  const subject = message.subject?.trim();
  const label = subject || part.filename?.trim() || 'Gmail';
  return label.slice(0, MAX_NOTE_LENGTH);
}

function toDataUrl(bytes: Uint8Array, mimeType: string): string {
  return `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`;
}

function summaryLine(summary: Omit<GmailSyncSummary, 'summary'>): string {
  const parts = [
    `${summary.capturesCreated} capture${summary.capturesCreated === 1 ? '' : 's'}`,
  ];
  if (summary.alreadyProcessed > 0) {
    parts.push(`${summary.alreadyProcessed} already processed`);
  }
  if (summary.skippedWithoutAttachment > 0) {
    parts.push(`${summary.skippedWithoutAttachment} without attachment`);
  }
  if (summary.failedMessages > 0) {
    parts.push(`${summary.failedMessages} failed`);
  }

  if (summary.status === 'failed') {
    return `${summary.email}: failed — ${summary.error} (${summary.errorCode})`;
  }

  const prefix = summary.status === 'partial' ? 'partially synced' : 'synced';
  return `${summary.email}: ${prefix}, ${parts.join(', ')}`;
}

/**
 * Syncs one connected mailbox. Never throws for a per-user problem: a revoked
 * token, a missing label or a broken message is reported in the returned
 * summary so the cron can continue with the remaining users.
 */
export async function syncGmailForUser(
  input: GmailSyncInput,
  deps: GmailSyncDependencies
): Promise<GmailSyncSummary> {
  const { connection } = input;
  const now = deps.now ?? (() => new Date().toISOString());

  const counters = {
    messagesSeen: 0,
    capturesCreated: 0,
    alreadyProcessed: 0,
    skippedWithoutAttachment: 0,
    failedMessages: 0,
  };

  const base = {
    userId: connection.userId,
    email: connection.email,
    label: connection.label,
  };

  const fail = (error: unknown): GmailSyncSummary => {
    const summary = {
      ...base,
      ...counters,
      status: 'failed' as const,
      error: messageOf(error),
      errorCode: errorCodeOf(error),
    };
    return { ...summary, summary: summaryLine(summary) };
  };

  let accessToken: string;
  let messageIds: string[];
  let historyId: string | null;

  try {
    const refreshToken = decryptRefreshToken(connection.encryptedRefreshToken);
    const session = await deps.gmail.refreshAccessToken(refreshToken);
    accessToken = session.accessToken;

    // Google occasionally rotates the refresh token; store the new envelope so
    // the next run keeps working. Best effort: a write failure must not abort a
    // sync that already holds a valid access token.
    if (session.refreshToken && deps.credentials.updateEncryptedRefreshToken) {
      try {
        await deps.credentials.updateEncryptedRefreshToken(
          connection.userId,
          encryptRefreshToken(session.refreshToken)
        );
      } catch {
        // Reported by the next run if the old token stops working.
      }
    }

    const listing = await deps.gmail.listNewMessages({
      accessToken,
      label: connection.label,
      sinceHistoryId: connection.lastHistoryId,
      ...(input.maxMessages === undefined
        ? {}
        : { maxResults: input.maxMessages }),
    });
    messageIds = listing.messageIds;
    historyId = listing.historyId;
  } catch (error) {
    return fail(error);
  }

  let anyMessageFailed = false;

  for (const messageId of messageIds) {
    counters.messagesSeen += 1;

    let claimed: boolean;
    try {
      claimed = await deps.credentials.claimMessage(
        connection.userId,
        messageId
      );
    } catch {
      // A claim-store failure is a real error, not "already processed".
      counters.failedMessages += 1;
      anyMessageFailed = true;
      continue;
    }

    if (!claimed) {
      counters.alreadyProcessed += 1;
      continue;
    }

    let capturesHere = 0;
    let failedHere = false;

    try {
      const message = await deps.gmail.fetchMessage({
        accessToken,
        messageId,
      });
      const usable = message.attachments
        .map(usableAttachment)
        .filter(
          (candidate): candidate is UsableGmailAttachment => candidate !== null
        );

      if (usable.length === 0) {
        // Nothing to ingest: the claim stays, so the message is not re-read on
        // every run. An email is immutable, so this is final.
        counters.skippedWithoutAttachment += 1;
        continue;
      }

      for (const candidate of usable) {
        try {
          const bytes = await deps.gmail.downloadAttachment({
            accessToken,
            messageId,
            attachmentId: candidate.part.attachmentId,
          });

          if (
            bytes.byteLength === 0 ||
            bytes.byteLength > capFor(candidate.kind)
          ) {
            counters.skippedWithoutAttachment += 1;
            continue;
          }

          const { capture } = await deps.receive(connection.userId, {
            source: 'gmail',
            [candidate.kind]: toDataUrl(bytes, candidate.part.mimeType),
            note: noteFor(message, candidate.part),
          });

          capturesHere += 1;
          counters.capturesCreated += 1;
          await deps.credentials.attachCaptureToMessage(
            connection.userId,
            messageId,
            capture.id
          );
        } catch {
          counters.failedMessages += 1;
          anyMessageFailed = true;
          failedHere = true;
        }
      }

      if (failedHere && capturesHere === 0) {
        // Every attachment of this message failed before anything was created:
        // nothing to duplicate, so the claim goes back for the next run.
        await deps.credentials.releaseMessageClaim(
          connection.userId,
          messageId
        );
      }
    } catch {
      counters.failedMessages += 1;
      anyMessageFailed = true;
      failedHere = true;
      if (capturesHere === 0) {
        await deps.credentials.releaseMessageClaim(
          connection.userId,
          messageId
        );
      }
    }
  }

  if (!anyMessageFailed || counters.capturesCreated > 0) {
    try {
      await deps.credentials.updateSyncState(connection.userId, {
        lastHistoryId: historyId,
        lastSyncedAt: now(),
      });
    } catch {
      // The cursor is an optimisation; failing to store it must not turn a
      // successful sync into an error. The next run simply re-reads a window
      // and the claim ledger keeps it from duplicating anything.
    }
  }

  const status: GmailSyncStatus =
    counters.failedMessages === 0
      ? 'ok'
      : counters.capturesCreated === 0 && counters.messagesSeen > 0
        ? 'failed'
        : 'partial';

  const summary = {
    ...base,
    ...counters,
    status,
    ...(counters.failedMessages > 0
      ? { error: 'Some Gmail messages could not be processed' }
      : {}),
    ...(counters.failedMessages > 0
      ? { errorCode: 'GMAIL_MESSAGE_FAILED' }
      : {}),
  };

  return { ...summary, summary: summaryLine(summary) };
}
