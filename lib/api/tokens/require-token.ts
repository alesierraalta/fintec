import { AuthError } from '@/lib/errors/auth-error';
import { InsufficientScopeError } from './errors';
import {
  hasScope,
  resolveToken,
  type ApiTokenScope,
  type ResolvedApiToken,
  type TokenServiceOptions,
} from './token-service';

/**
 * Bearer authentication for external clients.
 *
 * Reads `Authorization: Bearer <token>`, resolves it against `api_tokens`,
 * enforces the required scope and returns the resolved identity. Callers then
 * query the repository layer with `userId` explicitly (spec L6, route A) —
 * never through a browser session.
 */
export interface TokenAuthContext {
  tokenId: string;
  userId: string;
  scopes: ApiTokenScope[];
}

const BEARER_PATTERN = /^Bearer\s+(\S+)$/i;

function readBearerToken(request: Request): string {
  const header = request.headers.get('authorization');

  if (!header) {
    throw new AuthError('Missing Authorization header', {
      expectedScheme: 'Bearer',
    });
  }

  const match = BEARER_PATTERN.exec(header.trim());
  if (!match) {
    throw new AuthError('Malformed Authorization header', {
      expectedScheme: 'Bearer',
    });
  }

  return match[1];
}

export async function requireToken(
  request: Request,
  requiredScope?: ApiTokenScope,
  options: TokenServiceOptions = {}
): Promise<TokenAuthContext> {
  const rawToken = readBearerToken(request);
  const resolved: ResolvedApiToken | null = await resolveToken(
    rawToken,
    options
  );

  if (!resolved) {
    throw new AuthError('Invalid or revoked API token');
  }

  if (requiredScope && !hasScope(resolved.scopes, requiredScope)) {
    throw new InsufficientScopeError(requiredScope, resolved.scopes);
  }

  return {
    tokenId: resolved.tokenId,
    userId: resolved.userId,
    scopes: resolved.scopes,
  };
}
