import { createHash, randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  SupabaseApiTokensRepository,
  type ApiTokenRow,
} from '@/repositories/supabase/api-tokens-repository';
import { NotFoundError } from '@/lib/errors/not-found-error';
import { ValidationError } from '@/lib/errors/validation-error';

/**
 * Personal access tokens for external clients (Pi/MCP, Gmail, phone).
 *
 * Route A (spec L6): a bearer token resolves to a `user_id` plus scopes and the
 * request then runs through the repository layer with that explicit `user_id`.
 * Persistence lives in `repositories/supabase/api-tokens-repository.ts`; this
 * module owns only the token semantics — generation, hashing, scope
 * normalisation and the "unknown vs revoked" outcome.
 *
 * Raw tokens are returned once, at creation. Only the SHA-256 hex digest is
 * persisted, so a token can never be recovered from the database.
 */

export const API_TOKEN_PREFIX = 'ftk_';
export const API_TOKEN_SCOPES = ['read', 'write', 'capture'] as const;
export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];
export const DEFAULT_API_TOKEN_SCOPES: readonly ApiTokenScope[] = ['read'];

const TOKEN_RANDOM_BYTES = 32;
const LABEL_MAX_LENGTH = 100;

/** Token metadata as exposed to callers. Never carries the hash. */
export interface ApiTokenRecord {
  id: string;
  userId: string;
  label: string;
  scopes: ApiTokenScope[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface CreatedApiToken {
  /** Raw bearer token. Shown once, never persisted in this form. */
  token: string;
  row: ApiTokenRecord;
}

export interface ResolvedApiToken {
  tokenId: string;
  userId: string;
  scopes: ApiTokenScope[];
}

export interface TokenServiceOptions {
  /** Injected client for tests; production resolves the service client. */
  supabase?: SupabaseClient;
}

function getRepository(
  options: TokenServiceOptions = {}
): SupabaseApiTokensRepository {
  return new SupabaseApiTokensRepository(options.supabase);
}

function isApiTokenScope(value: unknown): value is ApiTokenScope {
  return (
    typeof value === 'string' &&
    (API_TOKEN_SCOPES as readonly string[]).includes(value)
  );
}

/** Keeps only known scopes, so a hand-edited row cannot widen access. */
function toKnownScopes(
  values: readonly string[] | null | undefined
): ApiTokenScope[] {
  return (values ?? []).filter(isApiTokenScope);
}

function mapRow(row: ApiTokenRow): ApiTokenRecord {
  return {
    id: row.id,
    userId: row.user_id,
    label: row.label,
    scopes: toKnownScopes(row.scopes),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? null,
    revokedAt: row.revoked_at ?? null,
  };
}

/** `ftk_` + 32 random bytes, base64url encoded. */
export function generateRawToken(): string {
  return `${API_TOKEN_PREFIX}${randomBytes(TOKEN_RANDOM_BYTES).toString('base64url')}`;
}

/** SHA-256 hex digest of the raw token; the only form ever stored. */
export function hashToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

/**
 * Validates a requested scope list. Missing scopes default to `read`.
 */
export function normalizeScopes(input?: unknown): ApiTokenScope[] {
  if (input === undefined || input === null) {
    return [...DEFAULT_API_TOKEN_SCOPES];
  }

  if (!Array.isArray(input) || input.length === 0) {
    throw new ValidationError('scopes must be a non-empty array', {
      allowedScopes: [...API_TOKEN_SCOPES],
    });
  }

  const scopes: ApiTokenScope[] = [];
  for (const scope of input) {
    if (!isApiTokenScope(scope)) {
      throw new ValidationError(`Unknown API token scope: ${String(scope)}`, {
        allowedScopes: [...API_TOKEN_SCOPES],
      });
    }
    if (!scopes.includes(scope)) {
      scopes.push(scope);
    }
  }

  return scopes;
}

/**
 * Literal scope membership. `write` does not imply `read`: a client asks for
 * exactly the scopes it needs and a token grants exactly what it was issued.
 */
export function hasScope(
  scopes: readonly string[],
  required: ApiTokenScope
): boolean {
  return scopes.includes(required);
}

export async function createToken(
  input: { userId: string; label: string; scopes?: unknown },
  options: TokenServiceOptions = {}
): Promise<CreatedApiToken> {
  const userId = typeof input.userId === 'string' ? input.userId.trim() : '';
  if (!userId) {
    throw new ValidationError('userId is required');
  }

  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (!label) {
    throw new ValidationError('label is required');
  }
  if (label.length > LABEL_MAX_LENGTH) {
    throw new ValidationError(
      `label must be at most ${LABEL_MAX_LENGTH} characters`
    );
  }

  const scopes = normalizeScopes(input.scopes);
  const token = generateRawToken();

  const created = await getRepository(options).create({
    userId,
    label,
    tokenHash: hashToken(token),
    scopes,
  });

  return { token, row: mapRow(created) };
}

/**
 * Resolves a raw bearer token to its owner and scopes.
 *
 * Returns `null` for malformed, unknown and revoked tokens alike, so callers
 * cannot distinguish "never existed" from "revoked". A successful resolution
 * records `last_used_at` (the token's own audit trail).
 */
export async function resolveToken(
  rawToken: string,
  options: TokenServiceOptions = {}
): Promise<ResolvedApiToken | null> {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!token.startsWith(API_TOKEN_PREFIX)) {
    return null;
  }

  const repository = getRepository(options);

  const row = await repository.findByHash(hashToken(token));
  if (!row) {
    return null;
  }
  if (row.revoked_at) {
    return null;
  }

  await repository.touchLastUsed(row.id, row.user_id, new Date().toISOString());

  return {
    tokenId: row.id,
    userId: row.user_id,
    scopes: toKnownScopes(row.scopes),
  };
}

/**
 * Revokes a token by timestamp. Idempotent: revoking an already-revoked token
 * keeps the original timestamp instead of failing or moving it.
 */
export async function revokeToken(
  input: { tokenId: string; userId: string },
  options: TokenServiceOptions = {}
): Promise<ApiTokenRecord> {
  const tokenId = typeof input.tokenId === 'string' ? input.tokenId.trim() : '';
  const userId = typeof input.userId === 'string' ? input.userId.trim() : '';

  if (!tokenId) {
    throw new ValidationError('tokenId is required');
  }
  if (!userId) {
    throw new ValidationError('userId is required');
  }

  const repository = getRepository(options);

  const row = await repository.findByIdForUser(tokenId, userId);
  if (!row) {
    // Another user's token is indistinguishable from a missing one.
    throw new NotFoundError('API token not found');
  }

  if (row.revoked_at) {
    return mapRow(row);
  }

  const revoked = await repository.revoke(
    tokenId,
    userId,
    new Date().toISOString()
  );

  return mapRow(revoked);
}
