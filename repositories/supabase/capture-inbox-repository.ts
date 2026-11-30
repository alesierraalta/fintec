import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Adapter for `public.capture_inbox` and the private `captures` bucket.
 *
 * This file is the ONLY owner of `.from('capture_inbox')` (the direct-DB
 * guardrail requires it) and of the bucket writes.
 *
 * Who calls it:
 * - `app/api/v1/captures` through the service-role client (external bearer
 *   token; spec L6 route A), always with the token's explicit `user_id`.
 * - `components/captures` through the browser client (the app confirmation
 *   surface), where RLS additionally enforces `auth.uid() = user_id`.
 *
 * The client is injected on purpose: the service role and the browser session
 * must never be confused, and the adapter stays importable without env vars.
 * Every statement below is filtered by an explicit `user_id`, and every object
 * is written under `<user_id>/...`, so ownership does not depend on RLS.
 */

export const CAPTURES_BUCKET = 'captures';

export type CaptureSource = 'terminal' | 'gmail' | 'share';
export type CaptureKind = 'image' | 'audio' | 'text';
export type CaptureStatus = 'received' | 'extracted' | 'failed' | 'confirmed';

export interface CaptureInboxItem {
  id: string;
  userId: string;
  source: CaptureSource;
  kind: CaptureKind;
  storagePath: string | null;
  mimeType: string | null;
  status: CaptureStatus;
  /** Shape documented by `lib/api/capture-inbox/types.ts`; stored as JSON. */
  extraction: unknown;
  pendingItemId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateCaptureInput {
  userId: string;
  source: CaptureSource;
  kind: CaptureKind;
  mimeType?: string | null;
}

export interface UpdateCaptureInput {
  status?: CaptureStatus;
  extraction?: unknown;
  pendingItemId?: string | null;
}

export interface UploadCaptureObjectInput {
  userId: string;
  path: string;
  data: Uint8Array;
  mimeType: string;
}

const CAPTURE_PROJECTION =
  'id, user_id, source, kind, storage_path, mime_type, status, extraction, pending_item_id, created_at, updated_at';

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/gif': 'gif',
  'audio/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-m4a': 'm4a',
};

interface CaptureRow {
  id: string;
  user_id: string;
  source: CaptureSource;
  kind: CaptureKind;
  storage_path: string | null;
  mime_type: string | null;
  status: CaptureStatus;
  extraction: unknown;
  pending_item_id: string | null;
  created_at: string;
  updated_at: string;
}

function newId(): string {
  return globalThis.crypto.randomUUID();
}

function extensionFor(mimeType: string): string {
  return EXTENSIONS[mimeType.toLowerCase()] ?? 'bin';
}

function buildStoragePath(
  userId: string,
  kind: Exclude<CaptureKind, 'text'>,
  mimeType: string
): string {
  return `${userId}/${kind}/${newId()}.${extensionFor(mimeType)}`;
}

function toDomain(row: CaptureRow): CaptureInboxItem {
  return {
    id: row.id,
    userId: row.user_id,
    source: row.source,
    kind: row.kind,
    storagePath: row.storage_path ?? null,
    mimeType: row.mime_type ?? null,
    status: row.status,
    extraction: row.extraction ?? null,
    pendingItemId: row.pending_item_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SupabaseCaptureInboxRepository {
  private readonly client: SupabaseClient;

  constructor(client: SupabaseClient) {
    this.client = client;
  }

  /**
   * Inserts the inbox row as `received`. The storage path is generated here so
   * it can never escape the owner's prefix, even if a caller supplies a kind.
   */
  async create(input: CreateCaptureInput): Promise<CaptureInboxItem> {
    if (!input.userId) throw new Error('Capture owner is required');

    const mimeType = input.kind === 'text' ? null : (input.mimeType ?? null);
    if (input.kind !== 'text' && !mimeType) {
      throw new Error('A mime type is required for image and audio captures');
    }

    const storagePath =
      input.kind === 'text'
        ? null
        : buildStoragePath(input.userId, input.kind, mimeType as string);

    const { data, error } = await this.client
      .from('capture_inbox')
      .insert({
        user_id: input.userId,
        source: input.source,
        kind: input.kind,
        storage_path: storagePath,
        mime_type: mimeType,
        status: 'received',
        pending_item_id: null,
      })
      .select(CAPTURE_PROJECTION)
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to create capture: ${error?.message ?? 'no row returned'}`
      );
    }

    return toDomain(data as CaptureRow);
  }

  async findByUser(userId: string): Promise<CaptureInboxItem[]> {
    if (!userId) throw new Error('Capture owner is required');

    const { data, error } = await this.client
      .from('capture_inbox')
      .select(CAPTURE_PROJECTION)
      .eq('user_id', userId)
      .order('created_at', { ascending: false });

    if (error) {
      throw new Error(`Failed to list captures: ${error.message}`);
    }

    return ((data ?? []) as CaptureRow[]).map(toDomain);
  }

  async findByIdForUser(
    id: string,
    userId: string
  ): Promise<CaptureInboxItem | null> {
    if (!userId) throw new Error('Capture owner is required');

    const { data, error } = await this.client
      .from('capture_inbox')
      .select(CAPTURE_PROJECTION)
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to fetch capture: ${error.message}`);
    }

    return data ? toDomain(data as CaptureRow) : null;
  }

  async update(
    id: string,
    userId: string,
    patch: UpdateCaptureInput
  ): Promise<CaptureInboxItem> {
    if (!userId) throw new Error('Capture owner is required');

    const values: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.extraction !== undefined) values.extraction = patch.extraction;
    if (patch.pendingItemId !== undefined) {
      values.pending_item_id = patch.pendingItemId;
    }

    const { data, error } = await this.client
      .from('capture_inbox')
      .update(values)
      .eq('id', id)
      .eq('user_id', userId)
      .select(CAPTURE_PROJECTION)
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to update capture: ${error?.message ?? 'no row returned'}`
      );
    }

    return toDomain(data as CaptureRow);
  }

  /**
   * Writes the object into the private bucket. The owner prefix check is the
   * code-level equivalent of the storage RLS policy: a caller can never write
   * into another user's folder even with the service role.
   */
  async upload(input: UploadCaptureObjectInput): Promise<void> {
    if (!input.userId) throw new Error('Capture owner is required');
    if (!input.path.startsWith(`${input.userId}/`)) {
      throw new Error('Capture object path must be under the owner prefix');
    }

    const { error } = await this.client.storage
      .from(CAPTURES_BUCKET)
      .upload(input.path, input.data, {
        contentType: input.mimeType,
        upsert: false,
      });

    if (error) {
      throw new Error(`Failed to store capture object: ${error.message}`);
    }
  }
}
