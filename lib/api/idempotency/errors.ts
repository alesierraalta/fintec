import { AppError } from '@/lib/errors/app-error';

/**
 * The same `Idempotency-Key` arrived with a different request body.
 *
 * Distinct from `IdempotencyInProgressError` so a client can tell "my retry
 * changed the payload" (a bug on its side) from "my retry raced the original"
 * (retry later, do not resend the write with a new key).
 */
export class IdempotencyConflictError extends AppError {
  constructor(key: string) {
    super(
      'This Idempotency-Key was already used with a different request body',
      'IDEMPOTENCY_KEY_CONFLICT',
      409,
      { key }
    );
    this.name = 'IdempotencyConflictError';
  }
}

/**
 * The key is claimed and its handler has not finished. Retrying must not run
 * the handler a second time; the client polls again once the first attempt
 * stores its response.
 */
export class IdempotencyInProgressError extends AppError {
  constructor(key: string) {
    super(
      'A request with this Idempotency-Key is still in progress',
      'IDEMPOTENCY_KEY_IN_PROGRESS',
      409,
      { key }
    );
    this.name = 'IdempotencyInProgressError';
  }
}
