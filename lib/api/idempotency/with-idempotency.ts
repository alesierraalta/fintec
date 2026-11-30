import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api-response';
import { AppError } from '@/lib/errors/app-error';
import { ValidationError } from '@/lib/errors/validation-error';
import {
  SupabaseIdempotencyRepository,
  type BeginIdempotencyInput,
  type BeginIdempotencyResult,
  type IdempotencyKeyRow,
} from '@/repositories/supabase/idempotency-repository';
import { IdempotencyConflictError, IdempotencyInProgressError } from './errors';

/**
 * Idempotent protection for external writes (spec T2 / S2b).
 *
 * A client outside the app retries on timeouts. The rule this module enforces:
 *
 * | same key | same body | stored status  | outcome                          |
 * | -------- | --------- | -------------- | -------------------------------- |
 * | no       | —         | —              | 400 VALIDATION_ERROR (write)     |
 * | yes      | yes       | completed      | replay stored status + body      |
 * | yes      | no        | any            | 409 IDEMPOTENCY_KEY_CONFLICT     |
 * | yes      | yes       | in_progress    | 409 IDEMPOTENCY_KEY_IN_PROGRESS  |
 * | yes      | yes       | new claim      | run the handler exactly once     |
 *
 * The claim itself is the unique `(user_id, key)` index in
 * `public.idempotency_keys` (see `SupabaseIdempotencyRepository.begin`), so the
 * guarantee survives concurrency and process restarts — there is no in-memory
 * dedupe to lose.
 */

export const IDEMPOTENCY_HEADER = 'idempotency-key';
export const IDEMPOTENCY_KEY_MIN_LENGTH = 8;
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;

/** 8-128 printable ASCII characters (no whitespace-only, no control bytes). */
const IDEMPOTENCY_KEY_PATTERN = /^[\x20-\x7e]{8,128}$/;

/** The storage contract the wrapper needs; injected in tests. */
export interface IdempotencyStore {
  begin(input: BeginIdempotencyInput): Promise<BeginIdempotencyResult>;
  complete(
    id: string,
    responseStatus: number,
    responseBody: unknown
  ): Promise<void>;
  findByUserAndKey(
    userId: string,
    key: string
  ): Promise<IdempotencyKeyRow | null>;
}

/** What a wrapped write handler receives. */
export interface IdempotencyContext {
  /** Owner resolved from the bearer token (never a browser session). */
  userId: string;
  key: string;
  requestHash: string;
  /** Parsed request body; the wrapper already consumed the stream. */
  body: Record<string, unknown>;
}

/** What a wrapped write handler returns, instead of a `NextResponse`. */
export interface IdempotentResult {
  status: number;
  body: unknown;
}

export interface WithIdempotencyOptions {
  /**
   * Resolves the owner of the write. Runs before the key is claimed, so a
   * rejected credential never leaves a claimed key behind.
   */
  authenticate: (request: NextRequest) => Promise<{ userId: string }>;
  /** Injected in tests; production resolves the Supabase adapter lazily. */
  store?: IdempotencyStore;
}

export type IdempotentWriteHandler = (
  request: NextRequest,
  context: IdempotencyContext
) => Promise<IdempotentResult>;

/**
 * Stable JSON serialisation: object keys sorted at every depth, so a retried
 * body is the same request even when the client serialises it in another key
 * order. `undefined` members are dropped, matching JSON semantics.
 */
export function canonicalize(value: unknown): string {
  if (value === null || value === undefined) return 'null';

  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .filter((name) => record[name] !== undefined)
      .sort()
      .map((name) => `${JSON.stringify(name)}:${canonicalize(record[name])}`);

    return `{${members.join(',')}}`;
  }

  return JSON.stringify(value) ?? 'null';
}

/** SHA-256 hex digest of the canonical body: what `request_hash` stores. */
export function hashRequestBody(body: unknown): string {
  return createHash('sha256').update(canonicalize(body)).digest('hex');
}

function readIdempotencyKey(request: NextRequest): string {
  const key = request.headers.get(IDEMPOTENCY_HEADER);

  if (key === null) {
    throw new ValidationError(
      `The ${IDEMPOTENCY_HEADER} header is required on writes`,
      {
        header: IDEMPOTENCY_HEADER,
        minLength: IDEMPOTENCY_KEY_MIN_LENGTH,
        maxLength: IDEMPOTENCY_KEY_MAX_LENGTH,
      }
    );
  }

  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new ValidationError(
      `${IDEMPOTENCY_HEADER} must be ${IDEMPOTENCY_KEY_MIN_LENGTH}-${IDEMPOTENCY_KEY_MAX_LENGTH} printable characters`,
      { header: IDEMPOTENCY_HEADER, length: key.length }
    );
  }

  return key;
}

async function readJsonBody(
  request: NextRequest
): Promise<Record<string, unknown>> {
  const raw = await request.text();

  if (!raw.trim()) {
    throw new ValidationError('A JSON object body is required on writes');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ValidationError('Request body must be valid JSON');
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ValidationError('Request body must be a JSON object');
  }

  return parsed as Record<string, unknown>;
}

function replayResponse(
  row: IdempotencyKeyRow,
  key: string,
  requestHash: string
): NextResponse {
  if (row.request_hash !== requestHash) {
    // Same key, different payload: refuse instead of applying half a request.
    return conflictResponse(new IdempotencyConflictError(key));
  }

  if (row.status === 'completed' && row.response_status !== null) {
    return NextResponse.json(row.response_body, {
      status: row.response_status,
    });
  }

  // The original request has not finished storing its answer. Running the
  // handler again is exactly what idempotency forbids.
  return conflictResponse(new IdempotencyInProgressError(key));
}

function conflictResponse(error: AppError): NextResponse {
  return NextResponse.json(errorResponse(error), {
    status: error.statusCode,
  });
}

/**
 * Wraps a write handler so it runs at most once per `(user, Idempotency-Key)`.
 *
 * The handler returns `{ status, body }` rather than a `NextResponse` so the
 * exact payload that is sent is also the payload that gets stored for replay.
 */
export function withIdempotency(
  options: WithIdempotencyOptions,
  handler: IdempotentWriteHandler
): (request: NextRequest) => Promise<NextResponse> {
  return async (request: NextRequest) => {
    const auth = await options.authenticate(request);
    const key = readIdempotencyKey(request);
    const body = await readJsonBody(request);
    const requestHash = hashRequestBody(body);
    const store = options.store ?? new SupabaseIdempotencyRepository();

    const claim = await store.begin({
      userId: auth.userId,
      key,
      requestHash,
    });

    if (!claim.created) {
      return replayResponse(claim.row, key, requestHash);
    }

    let result: IdempotentResult;
    try {
      result = await handler(request, {
        userId: auth.userId,
        key,
        requestHash,
        body,
      });
    } catch (error) {
      if (error instanceof AppError) {
        // A deterministic rejection is part of this key's answer: store it so
        // the retry replays the same status and body instead of re-running the
        // handler against data that may have changed.
        const stored = errorResponse(error);
        await store.complete(claim.row.id, error.statusCode, stored);
        return NextResponse.json(stored, { status: error.statusCode });
      }

      // Unknown failure: the write may or may not have landed. The row stays
      // `in_progress`, so a retry gets 409 instead of risking a duplicate.
      throw error;
    }

    await store.complete(claim.row.id, result.status, result.body);

    return NextResponse.json(result.body, { status: result.status });
  };
}
