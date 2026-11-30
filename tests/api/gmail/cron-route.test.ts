/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/cron/gmail/route';
import { runGmailChannelCron } from '@/lib/api/gmail/dependencies';

// The route is a thin shell: secret check, run the loop, shape the envelope.
// The loop itself (per-user failure isolation, idempotency) is covered by
// tests/node/lib/api/gmail/{sync,cron}.test.ts, so the wiring is stubbed here.
jest.mock('@/lib/api/gmail/dependencies', () => ({
  runGmailChannelCron: jest.fn(),
}));

const CRON_SECRET = 'gmail-cron-secret';

function cronRequest(authorization?: string): NextRequest {
  const headers = new Headers();
  if (authorization) headers.set('authorization', authorization);
  return new NextRequest('http://localhost/api/cron/gmail', { headers });
}

describe('GET /api/cron/gmail (T6, #151)', () => {
  const originalEnv = { ...process.env };
  const mockedRun = runGmailChannelCron as jest.MockedFunction<
    typeof runGmailChannelCron
  >;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CRON_SECRET = CRON_SECRET;
  });

  afterAll(() => {
    process.env = { ...originalEnv };
  });

  it('rejects a request without the cron bearer secret', async () => {
    const response = await GET(cronRequest());

    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body.data).toBeNull();
    expect(body.error.code).toBe('UNAUTHORIZED');
    expect(mockedRun).not.toHaveBeenCalled();
  });

  it('rejects a request with the wrong cron bearer secret', async () => {
    const response = await GET(cronRequest('Bearer not-the-secret'));

    expect(response.status).toBe(401);
    expect(mockedRun).not.toHaveBeenCalled();
  });

  it('rejects every request when the secret is not configured', async () => {
    delete process.env.CRON_SECRET;

    const response = await GET(cronRequest('Bearer undefined'));

    expect(response.status).toBe(401);
    expect(mockedRun).not.toHaveBeenCalled();
  });

  it('runs the sync and returns one summary line per user', async () => {
    mockedRun.mockResolvedValue({
      connectedUsers: 2,
      captures: 3,
      failed: 1,
      results: [],
      summary: [
        'one@example.com: synced, 3 captures',
        'two@example.com: failed — Gmail token revoked (GMAIL_TOKEN_REVOKED)',
      ],
    });

    const response = await GET(cronRequest(`Bearer ${CRON_SECRET}`));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.error).toBeNull();
    expect(body.data.connectedUsers).toBe(2);
    expect(body.data.captures).toBe(3);
    expect(body.data.failed).toBe(1);
    expect(body.data.summary).toHaveLength(2);
    expect(body.data.summary[1]).toContain('GMAIL_TOKEN_REVOKED');
    expect(mockedRun).toHaveBeenCalledTimes(1);
  });

  it('reports an empty run without failing', async () => {
    mockedRun.mockResolvedValue({
      connectedUsers: 0,
      captures: 0,
      failed: 0,
      results: [],
      summary: [],
    });

    const response = await GET(cronRequest(`Bearer ${CRON_SECRET}`));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toMatchObject({
      connectedUsers: 0,
      captures: 0,
      failed: 0,
      summary: [],
    });
  });
});
