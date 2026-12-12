import { POST } from '@/app/api/account/delete/route';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/admin';
import { purgeUserData, purgeUserTaxDocuments } from '@/lib/legal/user-data';

jest.mock('@/lib/supabase/server', () => ({
  createClient: jest.fn(),
}));

jest.mock('@/lib/supabase/admin', () => ({
  createServiceClient: jest.fn(),
}));

jest.mock('@/lib/legal/user-data', () => ({
  purgeUserData: jest.fn(),
  purgeUserTaxDocuments: jest.fn(),
}));

describe('account delete route', () => {
  const mockCreateClient = createClient as jest.MockedFunction<
    typeof createClient
  >;
  const mockCreateServiceClient = createServiceClient as jest.MockedFunction<
    typeof createServiceClient
  >;
  const mockPurgeUserData = purgeUserData as jest.MockedFunction<
    typeof purgeUserData
  >;
  const mockPurgeUserTaxDocuments =
    purgeUserTaxDocuments as jest.MockedFunction<typeof purgeUserTaxDocuments>;

  const deleteUser = jest.fn();

  const buildRequest = (body: unknown) =>
    ({ json: jest.fn().mockResolvedValue(body) }) as any;

  const authenticate = (user: { id: string } | null) => {
    mockCreateClient.mockResolvedValue({
      auth: {
        getUser: jest.fn().mockResolvedValue({
          data: { user },
          error: user ? null : new Error('no session'),
        }),
      },
    } as any);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    deleteUser.mockResolvedValue({ error: null });
    mockCreateServiceClient.mockReturnValue({
      auth: { admin: { deleteUser } },
    } as any);
    mockPurgeUserData.mockResolvedValue({
      transactions: 2,
      budgets: 0,
      goals: 0,
      accounts: 1,
    });
    mockPurgeUserTaxDocuments.mockResolvedValue(3);
  });

  it('rejects unauthenticated requests', async () => {
    authenticate(null);

    const response = await POST(
      buildRequest({ confirmationText: 'ELIMINAR CUENTA' })
    );

    expect(response.status).toBe(401);
    expect(mockPurgeUserData).not.toHaveBeenCalled();
  });

  it('refuses to delete without the exact confirmation text', async () => {
    authenticate({ id: 'user-1' });

    const response = await POST(buildRequest({ confirmationText: 'eliminar' }));

    expect(response.status).toBe(400);
    expect(mockPurgeUserData).not.toHaveBeenCalled();
    expect(deleteUser).not.toHaveBeenCalled();
  });

  it('purges the data and removes the auth identity', async () => {
    authenticate({ id: 'user-1' });

    const response = await POST(
      buildRequest({ confirmationText: 'ELIMINAR CUENTA' })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mockPurgeUserData).toHaveBeenCalledWith(expect.anything(), 'user-1');
    expect(deleteUser).toHaveBeenCalledWith('user-1');
    expect(body.success).toBe(true);
  });

  it('erases the rows, then the files, then the identity', async () => {
    authenticate({ id: 'user-1' });

    const response = await POST(
      buildRequest({ confirmationText: 'ELIMINAR CUENTA' })
    );

    expect(response.status).toBe(200);
    expect(mockPurgeUserData).toHaveBeenCalledWith(expect.anything(), 'user-1');
    expect(mockPurgeUserTaxDocuments).toHaveBeenCalledWith(
      expect.anything(),
      'user-1'
    );
    // Rows first: the receipts are only erased once the user's records are
    // already gone, so a failure can never leave a live account holding its
    // data but missing its files. The identity goes last, after both, so every
    // step stays retryable.
    expect(mockPurgeUserData.mock.invocationCallOrder[0]).toBeLessThan(
      mockPurgeUserTaxDocuments.mock.invocationCallOrder[0]
    );
    expect(mockPurgeUserTaxDocuments.mock.invocationCallOrder[0]).toBeLessThan(
      deleteUser.mock.invocationCallOrder[0]
    );
  });

  it('does not touch the files when the rows cannot be deleted', async () => {
    authenticate({ id: 'user-1' });
    mockPurgeUserData.mockRejectedValue(new Error('database unavailable'));

    const response = await POST(
      buildRequest({ confirmationText: 'ELIMINAR CUENTA' })
    );

    expect(response.status).toBe(500);
    expect(mockPurgeUserTaxDocuments).not.toHaveBeenCalled();
    expect(deleteUser).not.toHaveBeenCalled();
  });

  it('reports failure when the files cannot be removed and keeps the identity', async () => {
    authenticate({ id: 'user-1' });
    mockPurgeUserTaxDocuments.mockRejectedValue(
      new Error('Could not list the tax documents: permission denied')
    );

    const response = await POST(
      buildRequest({ confirmationText: 'ELIMINAR CUENTA' })
    );
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.success).toBe(false);
    expect(mockPurgeUserData).toHaveBeenCalled();
    // The message must be honest: the records are gone, the papers are not, and
    // the account still exists so a retry can finish the erasure.
    expect(body.error).toMatch(/financial data was deleted/i);
    expect(body.error).toMatch(/tax documents could not be removed/i);
    expect(body.error).toMatch(/retry/i);
    expect(deleteUser).not.toHaveBeenCalled();
  });

  it('reports failure when the identity cannot be removed', async () => {
    authenticate({ id: 'user-1' });
    deleteUser.mockResolvedValue({ error: new Error('service role missing') });

    const response = await POST(
      buildRequest({ confirmationText: 'ELIMINAR CUENTA' })
    );
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.success).toBe(false);
  });
});
