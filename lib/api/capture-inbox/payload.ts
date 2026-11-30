import type { NextRequest } from 'next/server';
import { AppError } from '@/lib/errors/app-error';
import { ValidationError } from '@/lib/errors/validation-error';
import type { ParsedCapture } from './types';

/**
 * Input handling for the external capture inbox.
 *
 * Two transports, one canonical body:
 * - `multipart/form-data` (a file from a terminal/PHONE share sheet)
 * - JSON with `{ image | audio | text, note?, source }`, where media is a
 *   base64 data URL so the mime type travels with the bytes.
 *
 * Both are normalised to the JSON body BEFORE idempotency runs, so the same
 * upload retried as multipart or as JSON still maps to one request hash.
 */

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 4 * 1024 * 1024;
export const MAX_TEXT_LENGTH = 4000;
export const MAX_NOTE_LENGTH = 4000;

export const CAPTURE_SOURCES = ['terminal', 'gmail', 'share'] as const;

const DATA_URL_PATTERN = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/;

function hasValue(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function optionalText(
  value: unknown,
  field: string,
  maxLength: number
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new ValidationError(`${field} must be a string`, { field });
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength) {
    throw new ValidationError(
      `${field} must be at most ${maxLength} characters`,
      {
        field,
        maxLength,
      }
    );
  }
  return trimmed;
}

function payloadTooLarge(
  field: string,
  bytes: number,
  maxBytes: number
): AppError {
  return new AppError(
    `${field} exceeds the ${maxBytes} byte limit`,
    'PAYLOAD_TOO_LARGE',
    413,
    { field, bytes, maxBytes }
  );
}

function parseMediaDataUrl(
  value: unknown,
  field: 'image' | 'audio'
): { data: Uint8Array; mimeType: string } {
  if (!hasValue(value)) {
    throw new ValidationError(`${field} must be a base64 data URL`, { field });
  }

  const match = DATA_URL_PATTERN.exec((value as string).trim());
  if (!match) {
    throw new ValidationError(
      `${field} must be a base64 data URL: data:<mime>;base64,<data>`,
      { field }
    );
  }

  const mimeType = match[1].toLowerCase();
  const expectedPrefix = field === 'image' ? 'image/' : 'audio/';
  if (!mimeType.startsWith(expectedPrefix)) {
    throw new ValidationError(
      `${field} must have a ${expectedPrefix}* mime type`,
      {
        field,
        mimeType,
      }
    );
  }

  const data = new Uint8Array(Buffer.from(match[2], 'base64'));
  const maxBytes = field === 'image' ? MAX_IMAGE_BYTES : MAX_AUDIO_BYTES;
  if (data.byteLength > maxBytes) {
    throw payloadTooLarge(field, data.byteLength, maxBytes);
  }

  return { data, mimeType };
}

/**
 * Validates one canonical capture body. Exactly one of image, audio or text
 * is accepted: the inbox row has one kind, and mixing them would make the
 * extraction prompt ambiguous.
 */
export function parseCaptureBody(body: Record<string, unknown>): ParsedCapture {
  const rawSource = body.source;
  const source =
    rawSource === undefined || rawSource === null ? 'terminal' : rawSource;
  if (
    typeof source !== 'string' ||
    !(CAPTURE_SOURCES as readonly string[]).includes(source)
  ) {
    throw new ValidationError(
      `source must be one of: ${CAPTURE_SOURCES.join(', ')}`,
      { field: 'source', allowed: [...CAPTURE_SOURCES] }
    );
  }

  const note = optionalText(body.note, 'note', MAX_NOTE_LENGTH);
  const present = (['image', 'audio', 'text'] as const).filter((field) =>
    hasValue(body[field])
  );

  if (present.length !== 1) {
    throw new ValidationError('Send exactly one of image, audio or text', {
      fields: present,
    });
  }

  const field = present[0];

  if (field === 'image' || field === 'audio') {
    const media = parseMediaDataUrl(body[field], field);
    return {
      source: source as ParsedCapture['source'],
      kind: field,
      media,
      note,
    };
  }

  const text = optionalText(body.text, 'text', MAX_TEXT_LENGTH);
  if (!text) {
    throw new ValidationError('text must be a non-empty string', {
      field: 'text',
    });
  }

  return {
    source: source as ParsedCapture['source'],
    kind: 'text',
    text,
    note,
  };
}

function asJsonRequest(
  request: NextRequest,
  body: Record<string, unknown>
): NextRequest {
  // `withIdempotency` only reads headers and the body text, so a lightweight
  // request-shaped object is enough to reuse it for the multipart transport.
  const headers = new Headers(request.headers);
  headers.set('content-type', 'application/json');

  // SAFETY: `withIdempotency` only needs `headers.get` and `text()`, which is
  // the entire contract this object provides. It is not used as a real route
  // request, so the missing NextRequest members are never reached.
  return {
    headers,
    text: async () => JSON.stringify(body),
  } as unknown as NextRequest;
}

/**
 * Turns a multipart upload into the same JSON body the idempotency wrapper
 * hashes and the handler parses. A JSON request is returned untouched so its
 * stream is read exactly once, by the wrapper.
 */
export async function toIdempotentCaptureRequest(
  request: NextRequest
): Promise<NextRequest> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return request;
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw new ValidationError(
      'Expected a multipart form with one of image, audio or text'
    );
  }

  const body: Record<string, unknown> = {};

  for (const field of ['image', 'audio'] as const) {
    const value = form.get(field);
    if (value instanceof File) {
      const bytes = new Uint8Array(await value.arrayBuffer());
      const mimeType =
        value.type.split(';')[0].trim() || 'application/octet-stream';
      body[field] =
        `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`;
    } else if (typeof value === 'string' && value.trim()) {
      body[field] = value;
    }
  }

  for (const field of ['text', 'note', 'source'] as const) {
    const value = form.get(field);
    if (typeof value === 'string') body[field] = value;
  }

  return asJsonRequest(request, body);
}

export function todayInCaracas(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Caracas',
  }).format(new Date());
}

export { toCaptureView } from './view';
