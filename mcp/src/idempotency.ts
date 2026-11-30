import { randomUUID } from 'node:crypto';

/**
 * Idempotency for external writes (spec T2 / S2b, used by T4).
 *
 * Every write tool mints a fresh UUID v4 key so an agent can retry a call it
 * believes failed without moving money twice: the API replays the original
 * response for a repeated key and rejects a reused key with a different body.
 *
 * A caller-supplied key always wins, which is what makes an explicit retry
 * (after a timeout, or after asking the user for approval) replay instead of
 * creating a second movement.
 */
export function newIdempotencyKey(): string {
  return randomUUID();
}

/** Returns the caller's key, or a fresh UUID v4 when none was supplied. */
export function resolveIdempotencyKey(supplied?: string | null): string {
  const trimmed = typeof supplied === 'string' ? supplied.trim() : '';
  return trimmed.length > 0 ? trimmed : newIdempotencyKey();
}
