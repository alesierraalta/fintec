import { NextRequest } from 'next/server';
import { GET, maxDuration } from '@/app/api/cron/tax-reminders/route';
import { runTaxReminderCron } from '@/lib/notifications/tax-reminders';

jest.mock('@/lib/notifications/tax-reminders', () => ({
  runTaxReminderCron: jest.fn(),
}));

jest.mock('@/lib/utils/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn() },
}));

const mockRun = runTaxReminderCron as jest.Mock;

describe('tax reminders cron route', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv, CRON_SECRET: 'cron-secret' };
    mockRun.mockResolvedValue({
      today: '2027-03-20',
      usersChecked: 1,
      sent: 1,
      alreadySent: 0,
      failed: 0,
    });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  function request(authorization?: string) {
    return new NextRequest('http://localhost/api/cron/tax-reminders', {
      headers: authorization ? { authorization } : {},
    });
  }

  it('rejects a request without the cron secret', async () => {
    const response = await GET(request());

    expect(response.status).toBe(401);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('rejects a request with the wrong cron secret', async () => {
    const response = await GET(request('Bearer nope'));

    expect(response.status).toBe(401);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('rejects every request when CRON_SECRET is not configured', async () => {
    delete process.env.CRON_SECRET;

    const response = await GET(request('Bearer undefined'));

    expect(response.status).toBe(401);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('runs the reminder job with the cron secret', async () => {
    const response = await GET(request('Bearer cron-secret'));

    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      data: { sent: 1 },
      error: null,
    });
  });

  it('bounds the run so the platform keeps the job alive', () => {
    expect(maxDuration).toBe(60);
  });
});
