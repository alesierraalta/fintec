import type { CapturedTransaction } from '@/lib/ai/voice-capture/normalize';
import type {
  CaptureExtractionRecord,
  CaptureInboxItem,
  CaptureView,
} from './types';

/**
 * Reads the jsonb payload defensively. The column is written only by this
 * feature, but it is still database data: a malformed or older shape must not
 * crash the inbox or the external API.
 */
export function readExtraction(value: unknown): CaptureExtractionRecord | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  const record = value as Record<string, unknown>;
  const movements = Array.isArray(record.movements)
    ? (record.movements as CapturedTransaction[])
    : [];
  const pendingItemIds = Array.isArray(record.pendingItemIds)
    ? record.pendingItemIds.filter((id): id is string => typeof id === 'string')
    : [];

  return {
    movements,
    pendingItemIds,
    extractedAt:
      typeof record.extractedAt === 'string' ? record.extractedAt : '',
    error: typeof record.error === 'string' ? record.error : undefined,
    text: typeof record.text === 'string' ? record.text : undefined,
    note: typeof record.note === 'string' ? record.note : undefined,
  };
}

export function toCaptureView(item: CaptureInboxItem): CaptureView {
  const extraction = readExtraction(item.extraction);

  return {
    id: item.id,
    userId: item.userId,
    source: item.source,
    kind: item.kind,
    status: item.status,
    mimeType: item.mimeType,
    storagePath: item.storagePath,
    pendingItemId: item.pendingItemId,
    pendingItemIds: extraction?.pendingItemIds ?? [],
    proposal: extraction?.movements ?? [],
    error: extraction?.error ?? null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}
