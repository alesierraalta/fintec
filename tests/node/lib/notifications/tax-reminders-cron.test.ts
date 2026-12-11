import { runTaxReminderCron } from '@/lib/notifications/tax-reminders';
import { createServiceClient } from '@/lib/supabase/admin';
import { createServerAppRepository } from '@/repositories/factory';

jest.mock('@/lib/supabase/admin', () => ({
  createServiceClient: jest.fn(),
}));

jest.mock('@/repositories/factory', () => ({
  createServerAppRepository: jest.fn(),
}));

jest.mock('@/lib/cache/request-context', () => ({
  RequestContext: class RequestContext {
    readonly userId: string;
    constructor(userId: string) {
      this.userId = userId;
    }
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn() },
}));

interface FakeRow {
  user_id: string;
  deadline_key: string;
  fiscal_year: number;
  due_date: string;
}

interface FakeStoreOptions {
  users: string[];
  settings?: Array<Record<string, unknown>>;
  /** Deadline keys already claimed by an earlier run. */
  claimed?: string[];
}

/**
 * Minimal PostgREST look-alike for the three reads/writes the cron performs:
 * the user list, the reminder settings, and the claim on the reminder log.
 * `ignoreDuplicates` behaves like `ON CONFLICT DO NOTHING`: the claim returns
 * the row only when it was actually inserted.
 */
function createFakeClient(options: FakeStoreOptions) {
  const claimed = new Set(options.claimed ?? []);
  const claimedRows: FakeRow[] = [];
  const released: Array<{ user_id: string; deadline_key: string }> = [];
  const queriedTables: string[] = [];

  const client = {
    from(table: string) {
      queriedTables.push(table);

      if (table === 'users') {
        return {
          select: async () => ({
            data: options.users.map((id) => ({ id })),
            error: null,
          }),
        };
      }

      if (table === 'tax_settings') {
        return {
          select: async () => ({ data: options.settings ?? [], error: null }),
        };
      }

      if (table === 'tax_reminder_log') {
        return {
          upsert: (row: FakeRow) => ({
            select: async () => {
              const key = `${row.user_id}:${row.deadline_key}`;
              if (claimed.has(key)) {
                return { data: [], error: null };
              }
              claimed.add(key);
              claimedRows.push(row);
              return {
                data: [{ deadline_key: row.deadline_key }],
                error: null,
              };
            },
          }),
          delete: () => ({
            eq: (_column: string, userId: string) => ({
              eq: async (_other: string, deadlineKey: string) => {
                released.push({ user_id: userId, deadline_key: deadlineKey });
                return { error: null };
              },
            }),
          }),
        };
      }

      throw new Error(`Unexpected table ${table}`);
    },
  };

  return { client, claimedRows, released, queriedTables };
}

describe('tax reminder cron', () => {
  const mockCreate = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    mockCreate.mockResolvedValue({});
    (createServerAppRepository as jest.Mock).mockReturnValue({
      notifications: { create: mockCreate },
    });
  });

  function useStore(options: FakeStoreOptions) {
    const store = createFakeClient(options);
    (createServiceClient as jest.Mock).mockReturnValue(store.client);
    return store;
  }

  it('reminds a user inside the lead window and claims the deadline', async () => {
    const store = useStore({ users: ['user-1'] });

    const result = await runTaxReminderCron({ today: '2027-03-20' });

    expect(mockCreate).toHaveBeenCalledTimes(1);
    const [userId, notification] = mockCreate.mock.calls[0];
    expect(userId).toBe('user-1');
    expect(notification.title).toContain('Declaración anual de ISLR');
    expect(notification.title).toContain('11 días');
    expect(notification.message).toContain('31 de marzo de 2027');
    expect(notification.action_url).toBe('/taxes');

    expect(store.claimedRows).toEqual([
      {
        user_id: 'user-1',
        deadline_key: 'islr-annual:2026',
        fiscal_year: 2026,
        due_date: '2027-03-31',
      },
    ]);
    expect(result).toMatchObject({ today: '2027-03-20', sent: 1 });
  });

  it('never sends a second reminder for the same deadline and year', async () => {
    // The second run sees the claim the first one wrote.
    const first = useStore({ users: ['user-1'] });
    await runTaxReminderCron({ today: '2027-03-20' });
    expect(mockCreate).toHaveBeenCalledTimes(1);

    useStore({
      users: ['user-1'],
      claimed: first.claimedRows.map(
        (row) => `${row.user_id}:${row.deadline_key}`
      ),
    });
    const second = await runTaxReminderCron({ today: '2027-03-21' });

    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(second).toMatchObject({ sent: 0, alreadySent: 1 });
  });

  it('falls back to the default lead days for a user without settings', async () => {
    useStore({ users: ['user-1', 'user-2'] });
    // 58 days before the March 31 deadline: outside the default 15-day window.
    const far = await runTaxReminderCron({ today: '2027-02-01' });
    expect(far).toMatchObject({ usersChecked: 2, sent: 0 });
    expect(mockCreate).not.toHaveBeenCalled();

    useStore({ users: ['user-1', 'user-2'] });
    // 11 days before: inside the default 15-day window.
    await runTaxReminderCron({ today: '2027-03-20' });
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it('honours the stored lead days and custom dates', async () => {
    useStore({
      users: ['user-1'],
      settings: [
        {
          user_id: 'user-1',
          reminder_lead_days: 45,
          custom_deadlines: [
            { id: 'advance', label: 'Anticipo de ISLR', date: '2027-02-10' },
          ],
          declared_years: [],
        },
      ],
    });

    // 49 days before the annual deadline (inside 45? no) but 10 days before the
    // custom date, which the same 45-day window covers.
    const result = await runTaxReminderCron({ today: '2027-01-31' });

    expect(result).toMatchObject({ sent: 1 });
    expect(mockCreate.mock.calls[0][1].title).toContain('Anticipo de ISLR');
  });

  it('sends nothing for a fiscal year the user already declared', async () => {
    useStore({
      users: ['user-1'],
      settings: [
        {
          user_id: 'user-1',
          reminder_lead_days: 30,
          custom_deadlines: [],
          declared_years: [2026],
        },
      ],
    });

    const result = await runTaxReminderCron({ today: '2027-03-20' });

    expect(mockCreate).not.toHaveBeenCalled();
    expect(result).toMatchObject({ sent: 0 });
  });

  it('keeps reminding the other users when one notification fails', async () => {
    mockCreate.mockImplementation(async (userId: string) => {
      if (userId === 'user-1') throw new Error('insert failed');
      return {};
    });
    const store = useStore({ users: ['user-1', 'user-2'] });

    const result = await runTaxReminderCron({ today: '2027-03-20' });

    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ usersChecked: 2, sent: 1, failed: 1 });
    // The claim of the failed reminder is released so a later run retries it
    // instead of losing the reminder for good.
    expect(store.released).toEqual([
      { user_id: 'user-1', deadline_key: 'islr-annual:2026' },
    ]);
  });
});
