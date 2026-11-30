import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/admin';

/**
 * Adapter for `public.idempotency_keys` — the only owner of that table.
 *
 * The dedupe guarantee is the UNIQUE `(user_id, key)` index created by
 * `supabase/migrations/20261202120000_idempotency_keys.sql`, not anything in
 * this process: `begin()` inserts and, when the index rejects the duplicate,
 * re-reads the winning row so the caller can decide replay vs conflict. Two
 * concurrent requests can therefore never both "own" the same key.
 *
 * Like `api_tokens`, this table is reached through the service role: external
 * writes are authenticated by a bearer token, so there is no `auth.uid()`
 * session to lean on. Every statement is filtered by an explicit `user_id`,
 * which is the same ownership guarantee the RLS policies express.
 */

export type IdempotencyStatus = 'in_progress' | 'completed';

export interface IdempotencyKeyRow {
  id: string;
  user_id: string;
  key: string;
  request_hash: string;
  status: IdempotencyStatus;
  response_status: number | null;
  response_body: unknown;
  created_at: string;
  completed_at: string | null;
}

export interface BeginIdempotencyInput {
  userId: string;
  key: string;
  requestHash: string;
}

/**
 * `created` is true only for the request that won the insert. When false the
 * row belongs to an earlier request with the same key and the caller decides
 * whether that is a replay (same hash) or a conflict (different hash).
 */
export interface BeginIdempotencyResult {
  created: boolean;
  row: IdempotencyKeyRow;
}

const UNIQUE_VIOLATION_CODE = '23505';

interface SupabaseErrorLike {
  code?: string | null;
  message?: string | null;
}

function isUniqueViolation(error: SupabaseErrorLike | null): boolean {
  if (!error) return false;
  if (error.code === UNIQUE_VIOLATION_CODE) return true;
  return /duplicate key value/i.test(error.message ?? '');
}

/**
 * SAFETY: `idempotency_keys` is not declared on the hand-maintained `Database`
 * type, so rows arrive untyped and shaped by the migration above. This mapper
 * is the only place that trusts that shape.
 */
function mapIdempotencyRow(row: IdempotencyKeyRow): IdempotencyKeyRow {
  return {
    id: row.id,
    user_id: row.user_id,
    key: row.key,
    request_hash: row.request_hash,
    status: row.status === 'completed' ? 'completed' : 'in_progress',
    response_status: row.response_status ?? null,
    response_body: row.response_body ?? null,
    created_at: row.created_at,
    completed_at: row.completed_at ?? null,
  };
}

export class SupabaseIdempotencyRepository {
  private readonly client: SupabaseClient;

  constructor(client?: SupabaseClient) {
    // SAFETY: untyped client is required to address `idempotency_keys`; same
    // cast as repositories/supabase/api-tokens-repository.ts.
    this.client =
      client || (createServiceClient() as unknown as SupabaseClient);
  }

  /**
   * Claims `(userId, key)` atomically.
   *
   * The insert is the arbiter: on a unique violation the row already exists,
   * so it is re-read and returned with `created: false`. Any other failure is
   * surfaced — silently treating an unrelated error as "already handled"
   * would swallow writes.
   */
  async begin(input: BeginIdempotencyInput): Promise<BeginIdempotencyResult> {
    const { data, error } = await this.client
      .from('idempotency_keys')
      .insert({
        user_id: input.userId,
        key: input.key,
        request_hash: input.requestHash,
      })
      .select('*')
      .single();

    if (!error && data) {
      return { created: true, row: mapIdempotencyRow(data) };
    }

    if (isUniqueViolation(error)) {
      const existing = await this.findByUserAndKey(input.userId, input.key);
      if (existing) {
        return { created: false, row: existing };
      }
    }

    throw new Error(
      `Failed to claim idempotency key: ${error?.message ?? 'no row returned'}`
    );
  }

  /**
   * Stores the response to replay. Only an `in_progress` row can be completed
   * (`.is('completed_at', null)`), so the first writer wins and a stray second
   * completion fails loudly instead of overwriting the replayable answer.
   */
  async complete(
    id: string,
    responseStatus: number,
    responseBody: unknown
  ): Promise<void> {
    const { data, error } = await this.client
      .from('idempotency_keys')
      .update({
        status: 'completed',
        response_status: responseStatus,
        response_body: responseBody,
        completed_at: new Date().toISOString(),
      })
      .eq('id', id)
      .is('completed_at', null)
      .select('id')
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to complete idempotency key: ${error?.message ?? 'no row returned'}`
      );
    }
  }

  /** Owner-scoped lookup so the caller can decide replay vs conflict. */
  async findByUserAndKey(
    userId: string,
    key: string
  ): Promise<IdempotencyKeyRow | null> {
    const { data, error } = await this.client
      .from('idempotency_keys')
      .select('*')
      .eq('user_id', userId)
      .eq('key', key)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to look up idempotency key: ${error.message}`);
    }

    return data ? mapIdempotencyRow(data) : null;
  }
}
