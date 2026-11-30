/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/v1/accounts/route';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { createClient } from '@/lib/supabase/server';
import { createServerAppRepository } from '@/repositories/factory';
import { AuthError } from '@/lib/errors/auth-error';
import { InsufficientScopeError } from '@/lib/api/tokens/errors';

jest.mock('@/lib/api/tokens/require-token', () => ({
  requireToken: jest.fn(),
}));

jest.mock('@/lib/api/tokens/service-client', () => ({
  getExternalApiServiceClient: jest.fn(),
}));

jest.mock('@/lib/supabase/server', () => ({
  createClient: jest.fn(),
}));

jest.mock('@/repositories/factory', () => ({
  createServerAppRepository: jest.fn(),
}));

const mockRequireToken = requireToken as jest.MockedFunction<
  typeof requireToken
>;
const mockGetServiceClient = getExternalApiServiceClient as jest.MockedFunction<
  typeof getExternalApiServiceClient
>;
const mockCreateClient = createClient as jest.MockedFunction<
  typeof createClient
>;
const mockCreateServerAppRepository =
  createServerAppRepository as jest.MockedFunction<
    typeof createServerAppRepository
  >;

const accounts = {
  findByUserId: jest.fn(),
};

function bearerRequest(): NextRequest {
  return {
    headers: {
      get: (key: string) =>
        key.toLowerCase() === 'authorization' ? 'Bearer ftk_valid' : null,
    },
    url: 'http://localhost/api/v1/accounts',
  } as unknown as NextRequest;
}

describe('GET /api/v1/accounts', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockRequireToken.mockResolvedValue({
      tokenId: 'token-1',
      userId: 'user-a',
      scopes: ['read'],
    });
    mockGetServiceClient.mockReturnValue({ from: jest.fn() } as never);
    mockCreateServerAppRepository.mockReturnValue({ accounts } as never);
    accounts.findByUserId.mockResolvedValue([
      {
        id: 'account-1',
        name: 'Wallet',
        currencyCode: 'USD',
        balance: 12345,
        active: true,
      },
      {
        id: 'account-2',
        name: 'Ahorros',
        currencyCode: 'VES',
        balance: 5000,
        active: true,
      },
    ]);
  });

  it('returns the token owner accounts with minor and major balances', async () => {
    const response = await GET(bearerRequest());
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(mockRequireToken).toHaveBeenCalledWith(expect.anything(), 'read');
    expect(payload.data.accounts).toEqual([
      {
        id: 'account-1',
        name: 'Wallet',
        currencyCode: 'USD',
        balanceMinor: 12345,
        balance: 123.45,
      },
      {
        id: 'account-2',
        name: 'Ahorros',
        currencyCode: 'VES',
        balanceMinor: 5000,
        balance: 50,
      },
    ]);
    expect(payload.data.count).toBe(2);
  });

  it('reads through the service client with the explicit token user id', async () => {
    await GET(bearerRequest());

    expect(mockCreateServerAppRepository).toHaveBeenCalledWith({
      supabase: expect.anything(),
    });
    expect(accounts.findByUserId).toHaveBeenCalledWith('user-a');
    // Route A: the request never runs through a browser session.
    expect(mockCreateClient).not.toHaveBeenCalled();
  });

  it('never returns another user accounts', async () => {
    mockRequireToken.mockResolvedValue({
      tokenId: 'token-b',
      userId: 'user-b',
      scopes: ['read'],
    });
    accounts.findByUserId.mockResolvedValue([
      {
        id: 'account-b',
        name: 'Other wallet',
        currencyCode: 'USD',
        balance: 100,
        active: true,
      },
    ]);

    const response = await GET(bearerRequest());
    const payload = await response.json();

    expect(accounts.findByUserId).toHaveBeenCalledWith('user-b');
    expect(
      payload.data.accounts.map((account: { id: string }) => account.id)
    ).toEqual(['account-b']);
  });

  it('returns 401 for an invalid or revoked token', async () => {
    mockRequireToken.mockRejectedValue(
      new AuthError('Invalid or revoked API token')
    );

    const response = await GET(bearerRequest());

    expect(response.status).toBe(401);
    expect(mockGetServiceClient).not.toHaveBeenCalled();
    expect(accounts.findByUserId).not.toHaveBeenCalled();
  });

  it('returns 403 when the token lacks the read scope', async () => {
    mockRequireToken.mockRejectedValue(
      new InsufficientScopeError('read', ['capture'])
    );

    const response = await GET(bearerRequest());
    const payload = await response.json();

    expect(response.status).toBe(403);
    expect(payload.error.code).toBe('INSUFFICIENT_SCOPE');
    expect(accounts.findByUserId).not.toHaveBeenCalled();
  });
});
