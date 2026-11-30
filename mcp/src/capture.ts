import { openAsBlob } from 'node:fs';
import { extname } from 'node:path';

import { InvalidArgumentError } from './args';

/**
 * The byte-carrying capture tool (spec T4 / S1, S2c).
 *
 * `POST /api/v1/captures` accepts two transports, and both are supported here:
 *  - multipart, for a file path (`fintec capture ./recibo.png`): the file is
 *    opened as a `Blob`, so fetch streams it and carries its content type
 *    instead of buffering the whole image into a JSON string;
 *  - JSON with a base64 data URL, for callers that already hold bytes.
 *
 * The mime type decides the form field (`image` or `audio`) because the API
 * accepts exactly one kind per capture.
 */

export type OpenCaptureFile = (path: string, mimeType: string) => Promise<Blob>;

const IMAGE_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
};

const AUDIO_MIME_TYPES: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.aac': 'audio/aac',
};

export type CaptureField = 'image' | 'audio';

export interface CaptureTarget {
  mimeType: string;
  field: CaptureField;
}

export const SUPPORTED_CAPTURE_EXTENSIONS = [
  ...Object.keys(IMAGE_MIME_TYPES),
  ...Object.keys(AUDIO_MIME_TYPES),
].join(', ');

function fieldForMimeType(mimeType: string): CaptureField | null {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('audio/')) return 'audio';
  return null;
}

/** Resolves the content type and target field for a capture file. */
export function detectCaptureTarget(
  path: string,
  override?: string
): CaptureTarget {
  if (override) {
    const mimeType = override.trim().toLowerCase();
    const field = fieldForMimeType(mimeType);
    if (!field) {
      throw new InvalidArgumentError(
        `mimeType must be image/* or audio/*: ${override}`
      );
    }
    return { mimeType, field };
  }

  const extension = extname(path).toLowerCase();
  const fromImage = IMAGE_MIME_TYPES[extension];
  if (fromImage) return { mimeType: fromImage, field: 'image' };

  const fromAudio = AUDIO_MIME_TYPES[extension];
  if (fromAudio) return { mimeType: fromAudio, field: 'audio' };

  throw new InvalidArgumentError(
    `Unsupported capture file type${extension ? `: ${extension}` : ''}. Supported: ${SUPPORTED_CAPTURE_EXTENSIONS}`
  );
}

/**
 * Default file opener: `openAsBlob` keeps the bytes on disk and lets fetch read
 * them lazily, so a 10 MB screenshot is never fully loaded into memory here.
 */
export const defaultOpenCaptureFile: OpenCaptureFile = (path, mimeType) =>
  openAsBlob(path, { type: mimeType });

export interface CaptureFormInput {
  blob: Blob;
  filename: string;
  field: CaptureField;
  note?: string;
  source?: string;
}

/** Builds the multipart body the capture endpoint expects. */
export function buildCaptureForm(input: CaptureFormInput): FormData {
  const form = new FormData();
  form.append(input.field, input.blob, input.filename);

  if (input.note) form.append('note', input.note);
  if (input.source) form.append('source', input.source);

  return form;
}

/** Wraps raw base64 into the data URL the JSON transport requires. */
export function toDataUrl(base64: string, mimeType: string): string {
  const payload = base64
    .trim()
    .replace(/^data:[^;]+;base64,/, '')
    .replace(/\s+/g, '');

  return `data:${mimeType};base64,${payload}`;
}
