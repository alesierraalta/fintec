import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Adapter for the Gmail channel tables (T6, #151).
 *
 * This file is the ONLY owner of `.from('gmail_credentials')` and
 * `.from('gmail_processed_messages')`; the direct-DB guardrail requires it.
 *
 * Who calls it:
 * - `app/api/cron/gmail` through the service-role client, obtained outside
 *   `app/api/**` (see `lib/api/gmail/dependencies.ts`), always with an explicit
 *   `user_id`.
 * - A follow-up OAuth callback route, which is the only writer of the encrypted
 *   refresh token (see `lib/api/gmail/index.ts`).
 *
 * OWNERSHIP
 * ---------
 * Every statement that touches one user's data is filtered by an explicit
 * `user_id`, because the service role bypasses RLS. The single documented
 * exception is `listSyncTargets()`, which must discover the connected users
 * before any owner is known; it returns ciphertext only for the cron, and it is
 * never used to read or write a specific user's row.
 *
 * SECRETS
 * -------
 * `refresh_token_encrypted` holds the AES-256-GCM envelope produced by
 * `lib/api/gmail/crypto.ts`; this adapter never encrypts, decrypts or logs it.
 * Two projections exist on purpose: `GMAIL_CONNECTION_PROJECTION` (safe, used
 * by every read that leaves the process) and `GMAIL_SYNC_PROJECTION` (includes
 * the envelope, used only to build a sync target that is decrypted in memory).
 */

export const GMAIL_CREDENTIALS_TABLE = 'gmail_credentials';
export const GMAIL_PROCESSED_MESSAGES_TABLE = 'gmail_processed_messages';

/** A connection as the app may see it: never carries the refresh token. */
export interface GmailConnection {
  userId: string;
  email: string;
  label: string;
  lastHistoryId: string | null;
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A connection the cron may sync: carries the encrypted token envelope. */
export interface GmailSyncConnection extends GmailConnection {
  encryptedRefreshToken: string;
}

export interface UpsertGmailConnectionInput {
  userId: string;
  email: string;
  encryptedRefreshToken: string;
  label?: string;
}

export interface GmailSyncStatePatch {
  lastHistoryId?: string | null;
  lastSyncedAt?: string | null;
}

export interface GmailSyncStateStore {
  claimMessage(userId: string, messageId: string): Promise<boolean>;
  attachCaptureToMessage(
    userId: string,
    messageId: string,
    captureId: string
  ): Promise<void>;
  releaseMessageClaim(userId: string, messageId: string): Promise<void>;
  updateSyncState(userId: string, patch: GmailSyncStatePatch): Promise<void>;
  updateEncryptedRefreshToken?(
    userId: string,
    encryptedRefreshToken: string
  ): Promise<void>;
}

interface GmailConnectionRow {
  user_id: string;
  email: string;
  label: string;
  last_history_id: string | null;
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
  refresh_token_encrypted?: string | null;
}

const GMAIL_CONNECTION_PROJECTION =
  'user_id, email, label, last_history_id, last_synced_at, created_at, updated_at';

const GMAIL_SYNC_PROJECTION = `${GMAIL_CONNECTION_PROJECTION}, refresh_token_encrypted`;

/** Unique-violation code raised by PostgreSQL/PostgREST. */
const UNIQUE_VIOLATION = '23505';

function mapConnection(row: GmailConnectionRow): GmailConnection {
  return {
    userId: row.user_id,
    email: row.email,
    label: row.label,
    lastHistoryId: row.last_history_id ?? null,
    lastSyncedAt: row.last_synced_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSyncConnection(row: GmailConnectionRow): GmailSyncConnection {
  const encrypted = row.refresh_token_encrypted;
  if (typeof encrypted !== 'string' || !encrypted) {
    // The column is NOT NULL, so this only happens if the projection is wrong.
    throw new Error('Gmail connection has no stored refresh token envelope');
  }
  return { ...mapConnection(row), encryptedRefreshToken: encrypted };
}

export class SupabaseGmailCredentialsRepository implements GmailSyncStateStore {
  private readonly client: SupabaseClient;

  constructor(client: SupabaseClient) {
    this.client = client;
  }

  /**
   * Connects (or reconnects) one user's mailbox. `user_id` is unique, so this is
   * an upsert on the owner and can never create a second connection.
   */
  async upsertConnection(
    input: UpsertGmailConnectionInput
  ): Promise<GmailConnection> {
    if (!input.userId) throw new Error('Gmail connection owner is required');
    if (!input.encryptedRefreshToken.startsWith('v1.')) {
      throw new Error('Gmail refresh token must be stored encrypted');
    }

    const { data, error } = await this.client
      .from(GMAIL_CREDENTIALS_TABLE)
      .upsert(
        {
          user_id: input.userId,
          email: input.email,
          refresh_token_encrypted: input.encryptedRefreshToken,
          ...(input.label === undefined ? {} : { label: input.label }),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' }
      )
      .select(GMAIL_CONNECTION_PROJECTION)
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to store Gmail connection: ${error?.message ?? 'no row returned'}`
      );
    }

    return mapConnection(data as GmailConnectionRow);
  }

  /** The owner-facing read: no ciphertext ever crosses this boundary. */
  async findForUser(userId: string): Promise<GmailConnection | null> {
    if (!userId) throw new Error('Gmail connection owner is required');

    const { data, error } = await this.client
      .from(GMAIL_CREDENTIALS_TABLE)
      .select(GMAIL_CONNECTION_PROJECTION)
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to read Gmail connection: ${error.message}`);
    }

    return data ? mapConnection(data as GmailConnectionRow) : null;
  }

  /**
   * Every connection with its encrypted token, for the cron loop.
   *
   * This is the one statement in the file without a `user_id` filter: the cron
   * must discover the connected users before any owner is known. It is
   * service-role only and its result is never returned by an API route.
   */
  async listSyncTargets(): Promise<GmailSyncConnection[]> {
    const { data, error } = await this.client
      .from(GMAIL_CREDENTIALS_TABLE)
      .select(GMAIL_SYNC_PROJECTION)
      .order('last_synced_at', { ascending: true, nullsFirst: true });

    if (error) {
      throw new Error(`Failed to list Gmail connections: ${error.message}`);
    }

    return ((data ?? []) as GmailConnectionRow[]).map(mapSyncConnection);
  }

  /** Advances the incremental cursor for one owner. */
  async updateSyncState(
    userId: string,
    patch: GmailSyncStatePatch
  ): Promise<void> {
    if (!userId) throw new Error('Gmail connection owner is required');

    const values: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };
    if (patch.lastHistoryId !== undefined) {
      values.last_history_id = patch.lastHistoryId;
    }
    if (patch.lastSyncedAt !== undefined) {
      values.last_synced_at = patch.lastSyncedAt;
    }

    const { error } = await this.client
      .from(GMAIL_CREDENTIALS_TABLE)
      .update(values)
      .eq('user_id', userId)
      .select('user_id')
      .single();

    if (error) {
      throw new Error(`Failed to update Gmail sync state: ${error.message}`);
    }
  }

  /** Stores a rotated refresh token (Google may re-issue one on refresh). */
  async updateEncryptedRefreshToken(
    userId: string,
    encryptedRefreshToken: string
  ): Promise<void> {
    if (!userId) throw new Error('Gmail connection owner is required');
    if (!encryptedRefreshToken.startsWith('v1.')) {
      throw new Error('Gmail refresh token must be stored encrypted');
    }

    const { error } = await this.client
      .from(GMAIL_CREDENTIALS_TABLE)
      .update({
        refresh_token_encrypted: encryptedRefreshToken,
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', userId)
      .select('user_id')
      .single();

    if (error) {
      throw new Error(`Failed to update Gmail refresh token: ${error.message}`);
    }
  }

  /**
   * Claims one Gmail message for one user.
   *
   * Returns `true` only for the caller that inserted the row: the composite
   * primary key `(user_id, message_id)` turns a duplicate delivery into a
   * unique violation, which is reported as "already processed" instead of an
   * error. That is what makes the channel idempotent by construction.
   */
  async claimMessage(userId: string, messageId: string): Promise<boolean> {
    if (!userId) throw new Error('Gmail message owner is required');
    if (!messageId) throw new Error('Gmail message id is required');

    const { error } = await this.client
      .from(GMAIL_PROCESSED_MESSAGES_TABLE)
      .insert({ user_id: userId, message_id: messageId });

    if (!error) return true;
    if (error.code === UNIQUE_VIOLATION) return false;

    throw new Error(`Failed to claim Gmail message: ${error.message}`);
  }

  /**
   * Links the message claim to the first capture it produced. Later captures of
   * the same message (one email may carry several screenshots) keep the first
   * id; the row itself is never rewritten.
   */
  async attachCaptureToMessage(
    userId: string,
    messageId: string,
    captureId: string
  ): Promise<void> {
    if (!userId) throw new Error('Gmail message owner is required');

    const { error } = await this.client
      .from(GMAIL_PROCESSED_MESSAGES_TABLE)
      .update({ capture_id: captureId })
      .eq('user_id', userId)
      .eq('message_id', messageId)
      .is('capture_id', null);

    if (error) {
      throw new Error(
        `Failed to link Gmail message to its capture: ${error.message}`
      );
    }
  }

  /**
   * Gives the claim back so the next run retries the message.
   *
   * Only called when the message produced NO capture at all: releasing a claim
   * whose capture already exists would recreate that capture on the next run,
   * which is the duplicate this feature must never produce. It never touches
   * `capture_inbox`, so a failure cannot delete an existing capture either.
   */
  async releaseMessageClaim(userId: string, messageId: string): Promise<void> {
    if (!userId) throw new Error('Gmail message owner is required');

    const { error } = await this.client
      .from(GMAIL_PROCESSED_MESSAGES_TABLE)
      .delete()
      .eq('user_id', userId)
      .eq('message_id', messageId)
      .is('capture_id', null);

    if (error) {
      throw new Error(
        `Failed to release Gmail message claim: ${error.message}`
      );
    }
  }
}
