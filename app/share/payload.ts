import {
  MAX_AUDIO_BYTES,
  MAX_IMAGE_BYTES,
  MAX_NOTE_LENGTH,
  MAX_TEXT_LENGTH,
} from '@/lib/api/capture-inbox/payload';
import { AppError } from '@/lib/errors/app-error';
import { ValidationError } from '@/lib/errors/validation-error';

/**
 * Input handling for the phone share target (`POST /share`).
 *
 * A PWA share sheet always posts `multipart/form-data` with the fields
 * declared in `share_target.params` (see `public/manifest.json`): `title`,
 * `text` and `files`. This module turns that form into the ONE canonical body
 * `receiveCapture` already understands, so the share channel adds no second
 * capture pipeline (spec S2c) and no money-moving path.
 *
 * Caps are the inbox caps, imported rather than re-declared: an image above
 * 10 MB or an audio note above 4 MB is refused here, before any byte is
 * uploaded, with the same `PAYLOAD_TOO_LARGE` envelope `/api/v1/captures`
 * returns.
 *
 * Ownership is never read from the form. `source`, `user_id` and `userId` are
 * ignored on purpose: the capture belongs to the session user resolved by the
 * route (spec: the route must never accept another user's session).
 */

/** The `params.files[].name` declared by the share target. */
export const SHARE_FILE_FIELD = 'files';

/** The inbox stores ONE kind per capture, so one file per share. */
export const MAX_SHARE_FILES = 1;

/** What the manifest advertises to the share sheet. */
export const SHARE_ACCEPT = ['image/*', 'audio/*'] as const;

/**
 * The exact image and audio mime types the private `captures` bucket stores
 * (migration `20261204120000_capture_inbox.sql`). Anything else would be
 * rejected by storage AFTER the upload started, so it is refused here as a
 * typed 415 instead of surfacing as a server error.
 */
export const SUPPORTED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
  'image/gif',
] as const;

export const SUPPORTED_AUDIO_MIME_TYPES = [
  'audio/webm',
  'audio/mpeg',
  'audio/mp4',
  'audio/ogg',
  'audio/wav',
  'audio/x-m4a',
] as const;

type ShareMediaKind = 'image' | 'audio';

function unsupportedType(mimeType: string, field: string): AppError {
  return new AppError(
    `FinTec cannot read ${mimeType || 'this file'}; share a screenshot or an audio note`,
    'UNSUPPORTED_MEDIA_TYPE',
    415,
    { field, mimeType, accepted: [...SHARE_ACCEPT] }
  );
}

function payloadTooLarge(
  field: string,
  bytes: number,
  maxBytes: number,
  mimeType: string
): AppError {
  return new AppError(
    `${field} exceeds the ${maxBytes} byte limit`,
    'PAYLOAD_TOO_LARGE',
    413,
    { field, bytes, maxBytes, mimeType }
  );
}

function textField(form: FormData, field: string): string | undefined {
  const value = form.get(field);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function firstNonEmpty(...values: (string | undefined)[]): string | undefined {
  return values.find((value) => value !== undefined);
}

function base64DataUrl(bytes: Uint8Array, mimeType: string): string {
  return `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`;
}

function kindForMimeType(mimeType: string, field: string): ShareMediaKind {
  if ((SUPPORTED_IMAGE_MIME_TYPES as readonly string[]).includes(mimeType)) {
    return 'image';
  }
  if ((SUPPORTED_AUDIO_MIME_TYPES as readonly string[]).includes(mimeType)) {
    return 'audio';
  }
  throw unsupportedType(mimeType, field);
}

async function mediaBody(
  file: File,
  form: FormData
): Promise<Record<string, unknown>> {
  // `File.type` may carry parameters (`image/png;charset=...`); the bucket
  // matches on the bare type.
  const mimeType = (file.type || '').split(';')[0].trim().toLowerCase();
  if (!mimeType) throw unsupportedType('', SHARE_FILE_FIELD);

  const kind = kindForMimeType(mimeType, SHARE_FILE_FIELD);
  const maxBytes = kind === 'image' ? MAX_IMAGE_BYTES : MAX_AUDIO_BYTES;

  if (file.size === 0) {
    throw new ValidationError('The shared file is empty', {
      field: SHARE_FILE_FIELD,
      bytes: 0,
      mimeType,
    });
  }
  if (file.size > maxBytes) {
    throw payloadTooLarge(kind, file.size, maxBytes, mimeType);
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  // Re-check the real size: `File.size` is metadata a client controls.
  if (bytes.byteLength > maxBytes) {
    throw payloadTooLarge(kind, bytes.byteLength, maxBytes, mimeType);
  }

  // The note is secondary context for the extraction prompt, never the
  // payload: a long share text is trimmed instead of failing the share.
  const note = firstNonEmpty(
    textField(form, 'title'),
    textField(form, 'text')
  )?.slice(0, MAX_NOTE_LENGTH);

  return {
    source: 'share',
    [kind]: base64DataUrl(bytes, mimeType),
    ...(note ? { note } : {}),
  };
}

/**
 * Turns one share-sheet POST into the canonical capture body.
 *
 * Media wins over text (a screenshot plus its caption is one image capture
 * with a note); a share with no file is a text capture.
 */
export async function toShareCaptureBody(
  form: FormData
): Promise<Record<string, unknown>> {
  const files = form
    .getAll(SHARE_FILE_FIELD)
    .filter((value): value is File => value instanceof File);

  if (files.length > MAX_SHARE_FILES) {
    throw new ValidationError(
      `Share one file at a time (got ${files.length})`,
      {
        field: SHARE_FILE_FIELD,
        files: files.length,
        maxFiles: MAX_SHARE_FILES,
      }
    );
  }

  if (files.length === 1) {
    return mediaBody(files[0], form);
  }

  const text = firstNonEmpty(textField(form, 'text'), textField(form, 'title'));
  if (!text) {
    throw new ValidationError(
      'Share a screenshot, an audio note or some text',
      { fields: [SHARE_FILE_FIELD, 'text', 'title'] }
    );
  }
  if (text.length > MAX_TEXT_LENGTH) {
    throw new ValidationError(
      `text must be at most ${MAX_TEXT_LENGTH} characters`,
      { field: 'text', maxLength: MAX_TEXT_LENGTH, length: text.length }
    );
  }

  return { source: 'share', text };
}

/** A share target is always a multipart form; anything else cannot arrive. */
export function assertMultipartShare(contentType: string | null): void {
  if ((contentType ?? '').toLowerCase().includes('multipart/form-data')) {
    return;
  }
  throw new AppError(
    'A share must be posted as multipart/form-data',
    'UNSUPPORTED_MEDIA_TYPE',
    415,
    { contentType: contentType ?? null, expected: 'multipart/form-data' }
  );
}
