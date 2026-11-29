import { requireToken } from '@/lib/api/tokens/require-token';
import { resolveToken } from '@/lib/api/tokens/token-service';
import { AuthError } from '@/lib/errors/auth-error';
import { InsufficientScopeError } from '@/lib/api/tokens/errors';

jest.mock('@/lib/api/tokens/token-service', () => {
  const actual = jest.requireActual('@/lib/api/tokens/token-service');
  return { ...actual, resolveToken: jest.fn() };
});

const mockResolveToken = resolveToken as jest.MockedFunction<
  typeof resolveToken
>;

function bearerRequest(header?: string): Request {
  return new Request('http://localhost/api/v1/accounts', {
    headers: header ? { authorization: header } : {},
  });
}

describe('requireToken', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns the token context for a valid bearer token', async () => {
    mockResolveToken.mockResolvedValue({
      tokenId: 'token-1',
      userId: 'user-a',
      scopes: ['read'],
    });

    await expect(
      requireToken(bearerRequest('Bearer ftk_valid'), 'read')
    ).resolves.toEqual({
      tokenId: 'token-1',
      userId: 'user-a',
      scopes: ['read'],
    });
    expect(mockResolveToken).toHaveBeenCalledWith(
      'ftk_valid',
      expect.anything()
    );
  });

  it('rejects a missing Authorization header', async () => {
    await expect(requireToken(bearerRequest(), 'read')).rejects.toBeInstanceOf(
      AuthError
    );
    expect(mockResolveToken).not.toHaveBeenCalled();
  });

  it('rejects a non-bearer Authorization header', async () => {
    await expect(
      requireToken(bearerRequest('Basic dXNlcjpwYXNz'), 'read')
    ).rejects.toBeInstanceOf(AuthError);
    expect(mockResolveToken).not.toHaveBeenCalled();
  });

  it('rejects an unknown token', async () => {
    mockResolveToken.mockResolvedValue(null);

    await expect(
      requireToken(bearerRequest('Bearer ftk_unknown'), 'read')
    ).rejects.toBeInstanceOf(AuthError);
  });

  it('refuses a token that lacks the required scope', async () => {
    mockResolveToken.mockResolvedValue({
      tokenId: 'token-1',
      userId: 'user-a',
      scopes: ['capture'],
    });

    const error = await requireToken(
      bearerRequest('Bearer ftk_capture_only'),
      'read'
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(InsufficientScopeError);
    expect(error).toBeInstanceOf(Error);
    expect((error as InsufficientScopeError).statusCode).toBe(403);
    expect((error as InsufficientScopeError).code).toBe('INSUFFICIENT_SCOPE');
    expect((error as InsufficientScopeError).details).toMatchObject({
      requiredScope: 'read',
      grantedScopes: ['capture'],
    });
  });

  it('accepts any scope when no scope is required', async () => {
    mockResolveToken.mockResolvedValue({
      tokenId: 'token-1',
      userId: 'user-a',
      scopes: ['capture'],
    });

    await expect(
      requireToken(bearerRequest('Bearer ftk_capture_only'))
    ).resolves.toMatchObject({ userId: 'user-a' });
  });
});
