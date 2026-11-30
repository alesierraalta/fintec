import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/admin';

/**
 * Adapter for `public.api_tokens` (personal access tokens for external
 * clients).
 *
 * This table is reached ONLY through the service role: bearer tokens are
 * resolved before any user session exists, so there is no `auth.uid()` to rely
 * on. Every statement below is therefore filtered by an explicit `user_id`
 * (or by the unique `token_hash` digest at lookup time), which is the same
 * ownership guarantee the RLS policies express for session-bound clients.
 *
 * Service-client handling mirrors the other adapters
 * (repositories/supabase/orders-repository-impl.ts): the client is injected in
 * tests and falls back to `createServiceClient()` in production.
 */

export interface ApiTokenRow {
  id: string;
  user_id: string;
  label: string;
  scopes: string[] | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface CreateApiTokenRowInput {
  userId: string;
  label: string;
  tokenHash: string;
  scopes: readonly string[];
}

/**
 * SAFETY: `api_tokens` is not declared on the hand-maintained `Database` type,
 * so rows arrive as untyped values shaped by
 * `supabase/migrations/20261201120000_api_tokens.sql`. This mapper is the only
 * place that trusts that shape, and it normalizes the nullable timestamps.
 */
function mapApiTokenRow(row: ApiTokenRow): ApiTokenRow {
  return {
    id: row.id,
    user_id: row.user_id,
    label: row.label,
    scopes: row.scopes ?? null,
    created_at: row.created_at,
    last_used_at: row.last_used_at ?? null,
    revoked_at: row.revoked_at ?? null,
  };
}

export class SupabaseApiTokensRepository {
  private readonly client: SupabaseClient;

  constructor(client?: SupabaseClient) {
    // SAFETY: untyped client is required to address `api_tokens`; same cast as
    // repositories/supabase/orders-repository-impl.ts.
    this.client =
      client || (createServiceClient() as unknown as SupabaseClient);
  }

  async create(input: CreateApiTokenRowInput): Promise<ApiTokenRow> {
    const { data, error } = await this.client
      .from('api_tokens')
      .insert({
        user_id: input.userId,
        label: input.label,
        token_hash: input.tokenHash,
        scopes: [...input.scopes],
      })
      .select('*')
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to create API token: ${error?.message ?? 'no row returned'}`
      );
    }

    return mapApiTokenRow(data);
  }

  /**
   * Bearer lookup by SHA-256 digest. The digest is unique, so no `user_id`
   * filter is needed (or possible) before the owner is known.
   */
  async findByHash(tokenHash: string): Promise<ApiTokenRow | null> {
    const { data, error } = await this.client
      .from('api_tokens')
      .select('*')
      .eq('token_hash', tokenHash)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to resolve API token: ${error.message}`);
    }

    return data ? mapApiTokenRow(data) : null;
  }

  async findByIdForUser(
    tokenId: string,
    userId: string
  ): Promise<ApiTokenRow | null> {
    const { data, error } = await this.client
      .from('api_tokens')
      .select('*')
      .eq('id', tokenId)
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to look up API token: ${error.message}`);
    }

    return data ? mapApiTokenRow(data) : null;
  }

  /** Audit stamp: the token's own last successful use. */
  async touchLastUsed(
    tokenId: string,
    userId: string,
    usedAt: string
  ): Promise<void> {
    const { error } = await this.client
      .from('api_tokens')
      .update({ last_used_at: usedAt })
      .eq('id', tokenId)
      .eq('user_id', userId)
      .select('id')
      .single();

    if (error) {
      throw new Error(`Failed to record API token usage: ${error.message}`);
    }
  }

  /** Revocation by timestamp; the row is never deleted so the audit survives. */
  async revoke(
    tokenId: string,
    userId: string,
    revokedAt: string
  ): Promise<ApiTokenRow> {
    const { data, error } = await this.client
      .from('api_tokens')
      .update({ revoked_at: revokedAt })
      .eq('id', tokenId)
      .eq('user_id', userId)
      .select('*')
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to revoke API token: ${error?.message ?? 'no row returned'}`
      );
    }

    return mapApiTokenRow(data);
  }
}
