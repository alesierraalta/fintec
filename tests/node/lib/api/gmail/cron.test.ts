import { runGmailCron } from '@/lib/api/gmail/cron';
import type {
  GmailSyncConnection,
  GmailSyncSummary,
} from '@/lib/api/gmail/sync';

// `lib/api/gmail/dependencies.ts` pulls the service-role client (and therefore
// `@supabase/supabase-js`, whose Node build does not resolve under ts-jest).
// The factory is only checked for its shape here, so the admin module is stubbed.
jest.mock('@/lib/supabase/admin', () => ({
  createServiceClient: jest.fn(),
}));

function connection(
  overrides: Partial<GmailSyncConnection>
): GmailSyncConnection {
  return {
    userId: 'user-1',
    email: 'one@example.com',
    label: 'FinTec',
    lastHistoryId: null,
    encryptedRefreshToken: 'v1.iv.tag.ciphertext',
    ...overrides,
  };
}

function summary(overrides: Partial<GmailSyncSummary>): GmailSyncSummary {
  return {
    userId: 'user-1',
    email: 'one@example.com',
    label: 'FinTec',
    status: 'ok',
    summary: 'ok',
    messagesSeen: 0,
    capturesCreated: 0,
    alreadyProcessed: 0,
    skippedWithoutAttachment: 0,
    failedMessages: 0,
    ...overrides,
  };
}

describe('gmail cron loop (T6, #151)', () => {
  it('iterates every connected user and reports one summary line each', async () => {
    const connections = [
      connection({ userId: 'user-1', email: 'one@example.com' }),
      connection({ userId: 'user-2', email: 'two@example.com' }),
    ];
    const seen: string[] = [];

    const result = await runGmailCron({
      connections: async () => connections,
      sync: async (target: GmailSyncConnection) => {
        seen.push(target.userId);
        return summary({
          userId: target.userId,
          email: target.email,
          capturesCreated: 2,
          summary: `${target.email}: 2 captures`,
        });
      },
    });

    expect(seen).toEqual(['user-1', 'user-2']);
    expect(result.connectedUsers).toBe(2);
    expect(result.captures).toBe(4);
    expect(result.failed).toBe(0);
    expect(result.summary).toHaveLength(2);
    expect(result.summary[0]).toContain('one@example.com');
    expect(result.summary[1]).toContain('two@example.com');
  });

  it('keeps going when one user token is revoked and reports that user alone', async () => {
    const connections = [
      connection({ userId: 'user-1', email: 'revoked@example.com' }),
      connection({ userId: 'user-2', email: 'healthy@example.com' }),
    ];
    const seen: string[] = [];

    const result = await runGmailCron({
      connections: async () => connections,
      sync: async (target: GmailSyncConnection) => {
        seen.push(target.userId);
        if (target.userId === 'user-1') {
          return summary({
            userId: 'user-1',
            email: 'revoked@example.com',
            status: 'failed',
            errorCode: 'GMAIL_TOKEN_REVOKED',
            error: 'Gmail token revoked',
            summary: 'revoked@example.com: Gmail token revoked',
          });
        }
        return summary({
          userId: 'user-2',
          email: 'healthy@example.com',
          capturesCreated: 1,
          summary: 'healthy@example.com: 1 capture',
        });
      },
    });

    expect(seen).toEqual(['user-1', 'user-2']);
    expect(result.failed).toBe(1);
    expect(result.captures).toBe(1);
    expect(result.results[0].status).toBe('failed');
    expect(result.results[1].status).toBe('ok');
    expect(result.summary).toHaveLength(2);
  });

  it('turns a thrown sync error into a per-user failure instead of aborting', async () => {
    const connections = [
      connection({ userId: 'user-1', email: 'one@example.com' }),
      connection({ userId: 'user-2', email: 'two@example.com' }),
    ];
    const seen: string[] = [];

    const result = await runGmailCron({
      connections: async () => connections,
      sync: async (target: GmailSyncConnection) => {
        seen.push(target.userId);
        if (target.userId === 'user-1') throw new Error('boom');
        return summary({ userId: 'user-2', email: 'two@example.com' });
      },
    });

    expect(seen).toEqual(['user-1', 'user-2']);
    expect(result.failed).toBe(1);
    expect(result.results[0].status).toBe('failed');
    expect(result.results[0].summary).toContain('one@example.com');
    expect(result.summary).toHaveLength(2);
  });

  it('is a no-op when nobody has connected Gmail', async () => {
    const result = await runGmailCron({
      connections: async () => [],
      sync: async () => {
        throw new Error('must not be called');
      },
    });

    expect(result).toMatchObject({
      connectedUsers: 0,
      captures: 0,
      failed: 0,
      results: [],
      summary: [],
    });
  });

  it('exposes a production dependency factory that wires the real adapters', async () => {
    // The factory itself is exercised by the type system and by the route test;
    // here we only guarantee it is exported and constructible without env.
    const { createGmailCronDependencies } =
      await import('@/lib/api/gmail/dependencies');
    const deps = createGmailCronDependencies();

    expect(deps).toEqual(
      expect.objectContaining({
        connections: expect.any(Function),
        sync: expect.any(Function),
      })
    );
  });
});
