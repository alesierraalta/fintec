/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';
import { DELETE } from '@/app/api/tokens/[id]/route';
import { POST } from '@/app/api/tokens/route';
import { createClient } from '@/lib/supabase/server';
import { createToken, revokeToken } from '@/lib/api/tokens/token-service';
import { NotFoundError } from '@/lib/errors/not-found-error';
import { ValidationError } from '@/lib/errors/validation-error';

jest.mock('@/lib/supabase/server', () => ({
  createClient: jest.fn(),
}));

jest.mock('@/lib/api/tokens/token-service', () => ({
  createToken: jest.fn(),
  revokeToken: jest.fn(),
}));

const mockCreateClient = createClient as jest.MockedFunction<
  typeof createClient
>;
const mockCreateToken = createToken as jest.MockedFunction<typeof createToken>;
const mockRevokeToken = revokeToken as jest.MockedFunction<typeof revokeToken>;

function jsonRequest(body: unknown): NextRequest {
  return {
    json: async () => body,
    headers: { get: () => null },
  } as unknown as NextRequest;
}

function requestWithoutSession(): NextRequest {
  return {
    json: async () => ({}),
    headers: { get: () => null },
  } as unknown as NextRequest;
}

const createdToken = {
  token: 'ftk_raw_token_value',
  row: {
    id: 'token-1',
    userId: 'user-a',
    label: 'laptop',
    scopes: ['read'] as ('read' | 'write' | 'capture')[],
    createdAt: '2026-12-01T12:00:00.000Z',
    lastUsedAt: null,
    revokedAt: null,
  },
};

describe('POST /api/tokens', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockCreateClient.mockResolvedValue({
      auth: {
        getUser: jest.fn().mockResolvedValue({
          data: { user: { id: 'user-a' } },
          error: null,
        }),
      },
    } as never);
  });

  it('requires a browser session', async () => {
    mockCreateClient.mockResolvedValue({
      auth: {
        getUser: jest.fn().mockResolvedValue({
          data: { user: null },
          error: { message: 'not authenticated' },
        }),
      },
    } as never);

    const response = await POST(jsonRequest({ label: 'laptop' }));

    expect(response.status).toBe(401);
    expect(mockCreateToken).not.toHaveBeenCalled();
  });

  it('creates a token and returns the raw value exactly once without the hash', async () => {
    mockCreateToken.mockResolvedValue(createdToken);

    const response = await POST(jsonRequest({ label: 'laptop' }));
    const payload = await response.json();
    const serialized = JSON.stringify(payload);

    expect(response.status).toBe(201);
    expect(payload.data).toMatchObject({
      id: 'token-1',
      label: 'laptop',
      scopes: ['read'],
      token: 'ftk_raw_token_value',
    });
    expect(serialized).not.toContain('tokenHash');
    expect(serialized).not.toContain('token_hash');
    expect(mockCreateToken).toHaveBeenCalledWith({
      userId: 'user-a',
      label: 'laptop',
      // Scope defaulting is owned by the token service, not the route.
      scopes: undefined,
    });
  });

  it('rejects a body without a label', async () => {
    const response = await POST(jsonRequest({ scopes: ['read'] }));

    expect(response.status).toBe(400);
    expect(mockCreateToken).not.toHaveBeenCalled();
  });

  it('surfaces scope validation failures as 400', async () => {
    mockCreateToken.mockRejectedValue(
      new ValidationError('Unknown scope: admin')
    );

    const response = await POST(
      jsonRequest({ label: 'laptop', scopes: ['admin'] })
    );

    expect(response.status).toBe(400);
  });

  it('rejects unparsable JSON bodies instead of failing with a 500', async () => {
    const response = await POST({
      json: async () => {
        throw new SyntaxError('Unexpected token');
      },
      headers: { get: () => null },
    } as unknown as NextRequest);

    expect(response.status).toBe(400);
    expect(mockCreateToken).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/tokens/[id]', () => {
  const deleteContext = (id: string) => [{ params: Promise.resolve({ id }) }];

  beforeEach(() => {
    jest.clearAllMocks();

    mockCreateClient.mockResolvedValue({
      auth: {
        getUser: jest.fn().mockResolvedValue({
          data: { user: { id: 'user-a' } },
          error: null,
        }),
      },
    } as never);

    mockRevokeToken.mockResolvedValue({
      ...createdToken.row,
      revokedAt: '2026-12-02T12:00:00.000Z',
    });
  });

  it('requires a browser session', async () => {
    mockCreateClient.mockResolvedValue({
      auth: {
        getUser: jest.fn().mockResolvedValue({
          data: { user: null },
          error: { message: 'not authenticated' },
        }),
      },
    } as never);

    const response = await DELETE(
      requestWithoutSession(),
      ...(deleteContext('token-1') as never[])
    );

    expect(response.status).toBe(401);
    expect(mockRevokeToken).not.toHaveBeenCalled();
  });

  it('revokes the token for the session user', async () => {
    const response = await DELETE(
      requestWithoutSession(),
      ...(deleteContext('token-1') as never[])
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.data).toMatchObject({
      id: 'token-1',
      revokedAt: '2026-12-02T12:00:00.000Z',
    });
    expect(mockRevokeToken).toHaveBeenCalledWith({
      tokenId: 'token-1',
      userId: 'user-a',
    });
  });

  it('is idempotent when the token was already revoked', async () => {
    const first = await DELETE(
      requestWithoutSession(),
      ...(deleteContext('token-1') as never[])
    );
    const second = await DELETE(
      requestWithoutSession(),
      ...(deleteContext('token-1') as never[])
    );

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(mockRevokeToken).toHaveBeenCalledTimes(2);
  });

  it('returns 404 for a token owned by another user', async () => {
    mockRevokeToken.mockRejectedValue(new NotFoundError('Token not found'));

    const response = await DELETE(
      requestWithoutSession(),
      ...(deleteContext('someone-elses-token') as never[])
    );

    expect(response.status).toBe(404);
  });
});
