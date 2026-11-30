import { AppError } from '@/lib/errors/app-error';

/**
 * Error thrown when a personal access token is valid but does not grant the
 * scope an external endpoint requires. Distinct from `AuthError` (401) so a
 * client can tell "no credential" from "credential too narrow".
 */
export class InsufficientScopeError extends AppError {
  constructor(requiredScope: string, grantedScopes: readonly string[] = []) {
    super(
      `API token is missing the required scope: ${requiredScope}`,
      'INSUFFICIENT_SCOPE',
      403,
      { requiredScope, grantedScopes: [...grantedScopes] }
    );
    this.name = 'InsufficientScopeError';
  }
}
