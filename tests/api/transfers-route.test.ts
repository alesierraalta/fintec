/**
 * @jest-environment node
 */
import { POST } from '@/app/api/transfers/route';
import { createClient } from '@/lib/supabase/server';
import { createServerTransfersRepository } from '@/repositories/factory';
import { TransferExchangeRateRequiredError } from '@/lib/transfers/transfer-policy';

jest.mock('@/lib/supabase/server', () => ({
  createClient: jest.fn(),
}));

jest.mock('@/repositories/factory', () => ({
  createServerTransfersRepository: jest.fn(),
}));

jest.mock('@/lib/utils/logger', () => ({
  logger: {
    error: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
  },
}));

function makeSupabase() {
  return {
    auth: {
      getUser: jest.fn().mockResolvedValue({
        data: { user: { id: 'user-1' } },
        error: null,
      }),
    },
  };
}

function makeRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/transfers', {
    method: 'POST',
    body: JSON.stringify(body),
  }) as any;
}

describe('POST /api/transfers exchange rate validation (S1a, T3)', () => {
  const repository = {
    create: jest.fn(),
    listByUserId: jest.fn(),
    delete: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (createClient as jest.Mock).mockResolvedValue(makeSupabase());
    (createServerTransfersRepository as jest.Mock).mockReturnValue(repository);
    repository.create.mockResolvedValue({ id: 'tr-1' });
  });

  it('answers 400 with the rate message when the repository refuses a rate-less cross-currency transfer', async () => {
    repository.create.mockRejectedValue(
      new TransferExchangeRateRequiredError(
        'An exchange rate is required between USD and VES'
      )
    );

    const response = await POST(
      makeRequest({
        fromAccountId: 'acc-usd',
        toAccountId: 'acc-ves',
        amount: 9.99,
      })
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toBe(
      'An exchange rate is required between USD and VES'
    );
  });

  it('accepts a same-currency transfer with no rate', async () => {
    const response = await POST(
      makeRequest({
        fromAccountId: 'acc-usd',
        toAccountId: 'acc-usd-2',
        amount: 10,
      })
    );

    expect(response.status).toBe(201);
    expect(repository.create).toHaveBeenCalledWith('user-1', {
      fromAccountId: 'acc-usd',
      toAccountId: 'acc-usd-2',
      amountMajor: 10,
      description: undefined,
      date: undefined,
      exchangeRate: undefined,
      rateSource: null,
      commissionMinor: undefined,
    });
  });

  it('accepts a cross-currency transfer that carries a positive rate', async () => {
    const response = await POST(
      makeRequest({
        fromAccountId: 'acc-usd',
        toAccountId: 'acc-ves',
        amount: 9.99,
        exchangeRate: 36.5,
      })
    );

    expect(response.status).toBe(201);
    expect(repository.create).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ exchangeRate: 36.5 })
    );
  });

  it('does not disguise an account problem as a missing rate', async () => {
    repository.create.mockRejectedValue(
      new Error('Destination account not found')
    );

    const response = await POST(
      makeRequest({
        fromAccountId: 'acc-usd',
        toAccountId: 'acc-ves',
        amount: 9.99,
      })
    );
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.error.message).not.toContain('exchange rate is required');
  });
});
