/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/v1/rates/route';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { createServerAppRepository } from '@/repositories/factory';
import { AuthError } from '@/lib/errors/auth-error';
import { InsufficientScopeError } from '@/lib/api/tokens/errors';

/**
 * T3 read surface (#148, S1b/S4): `GET /api/v1/rates` answers the BCV and
 * Binance USD/VES quotes as structured JSON with their timestamps, and says
 * "unavailable" explicitly instead of reporting a rate of 0.
 */

jest.mock('@/lib/api/tokens/require-token', () => ({
  requireToken: jest.fn(),
}));

jest.mock('@/lib/api/tokens/service-client', () => ({
  getExternalApiServiceClient: jest.fn(),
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
const mockCreateServerAppRepository =
  createServerAppRepository as jest.MockedFunction<
    typeof createServerAppRepository
  >;

const ratesHistory = {
  getLatestBCVRate: jest.fn(),
  getLatestBinanceRate: jest.fn(),
};

const BCV = {
  date: '2026-12-02',
  usd: 36.54,
  eur: 39.81,
  source: 'bcv',
  timestamp: '2026-12-02T13:05:00.000Z',
};

const BINANCE = {
  date: '2026-12-02',
  usd: 41.2,
  source: 'binance-p2p',
  timestamp: '2026-12-02T14:00:00.000Z',
};

function readRequest(): NextRequest {
  return new NextRequest('http://localhost/api/v1/rates', {
    method: 'GET',
    headers: new Headers({ authorization: 'Bearer ftk_valid' }),
  });
}

describe('GET /api/v1/rates', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockRequireToken.mockResolvedValue({
      tokenId: 'token-1',
      userId: 'user-a',
      scopes: ['read'],
    });
    mockGetServiceClient.mockReturnValue({ from: jest.fn() } as never);
    mockCreateServerAppRepository.mockReturnValue({ ratesHistory } as never);
    ratesHistory.getLatestBCVRate.mockResolvedValue(BCV);
    ratesHistory.getLatestBinanceRate.mockResolvedValue(BINANCE);
  });

  it('returns both USD/VES quotes with their timestamps', async () => {
    const response = await GET(readRequest());
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.error).toBeNull();
    expect(payload.data.pair).toBe('USD/VES');
    expect(payload.data.rates).toEqual({
      bcv: {
        provider: 'bcv',
        pair: 'USD/VES',
        status: 'available',
        rate: 36.54,
        quotedAt: '2026-12-02T13:05:00.000Z',
        date: '2026-12-02',
        source: 'bcv',
        reason: null,
      },
      binance: {
        provider: 'binance',
        pair: 'USD/VES',
        status: 'available',
        rate: 41.2,
        quotedAt: '2026-12-02T14:00:00.000Z',
        date: '2026-12-02',
        source: 'binance-p2p',
        reason: null,
      },
    });
    expect(payload.data.unavailableProviders).toEqual([]);
    expect(payload.data.availableCount).toBe(2);
  });

  it('says unavailable explicitly instead of reporting a rate of zero', async () => {
    ratesHistory.getLatestBCVRate.mockResolvedValue(null);

    const response = await GET(readRequest());
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.data.rates.bcv).toEqual({
      provider: 'bcv',
      pair: 'USD/VES',
      status: 'unavailable',
      rate: null,
      quotedAt: null,
      date: null,
      source: null,
      reason: 'no_rate_recorded',
    });
    expect(payload.data.rates.bcv.rate).not.toBe(0);
    expect(payload.data.unavailableProviders).toEqual(['bcv']);
    expect(payload.data.availableCount).toBe(1);
  });

  it('treats a zero or non-finite stored rate as unavailable', async () => {
    ratesHistory.getLatestBCVRate.mockResolvedValue({ ...BCV, usd: 0 });
    ratesHistory.getLatestBinanceRate.mockResolvedValue({
      ...BINANCE,
      usd: Number.NaN,
    });

    const response = await GET(readRequest());
    const payload = await response.json();

    expect(payload.data.rates.bcv.status).toBe('unavailable');
    expect(payload.data.rates.bcv.reason).toBe('invalid_rate');
    expect(payload.data.rates.binance.status).toBe('unavailable');
    expect(payload.data.rates.binance.reason).toBe('invalid_rate');
    expect(payload.data.unavailableProviders).toEqual(['bcv', 'binance']);
    expect(payload.data.availableCount).toBe(0);
  });

  it('reads the quotes through the service client, never a browser session', async () => {
    await GET(readRequest());

    const arg = mockCreateServerAppRepository.mock.calls[0][0] as {
      supabase: unknown;
      requestContext?: { userId: string };
    };

    expect(arg.supabase).toBeDefined();
    // Route A (spec L6): the token identity, never a browser session.
    expect(arg.requestContext?.userId).toBe('user-a');
    expect(ratesHistory.getLatestBCVRate).toHaveBeenCalledTimes(1);
    expect(ratesHistory.getLatestBinanceRate).toHaveBeenCalledTimes(1);
  });

  it('returns 401 for an invalid or revoked token', async () => {
    mockRequireToken.mockRejectedValue(
      new AuthError('Invalid or revoked API token')
    );

    const response = await GET(readRequest());

    expect(response.status).toBe(401);
    expect(ratesHistory.getLatestBCVRate).not.toHaveBeenCalled();
  });

  it('returns 403 when the token lacks the read scope', async () => {
    mockRequireToken.mockRejectedValue(
      new InsufficientScopeError('read', ['capture'])
    );

    const response = await GET(readRequest());
    const payload = await response.json();

    expect(response.status).toBe(403);
    expect(payload.error.code).toBe('INSUFFICIENT_SCOPE');
    expect(ratesHistory.getLatestBinanceRate).not.toHaveBeenCalled();
  });
});
