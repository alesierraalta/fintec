import { runTaxReminderCron } from '@/lib/notifications/tax-reminders';
import { createServiceClient } from '@/lib/supabase/admin';

jest.mock('@/lib/supabase/admin', () => ({
  createServiceClient: jest.fn(),
}));

jest.mock('@/lib/utils/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn() },
}));

interface FakeStoreOptions {
  users: string[];
  settings?: Array<Record<string, unknown>>;
  /** Deadline keys an earlier run already sent; the RPC returns false for them. */
  sent?: string[];
  /** Rows an earlier run already logged in `tax_reminder_log`. */
  logged?: Array<Record<string, unknown>>;
  /** Make the settings read fail on every page. */
  settingsError?: string;
  /** Make the notification write fail inside the function. */
  rpcError?: string;
  /** Make the notification write fail for these deadline keys only. */
  failKeys?: string[];
}

/**
 * Minimal PostgREST look-alike for what the cron performs: three ordered, paged
 * reads and the `send_tax_reminder` RPC. The RPC records its call only when the
 * transaction would have committed, exactly like the real function.
 */
function createFakeClient(options: FakeStoreOptions) {
  const sent = new Set(options.sent ?? []);
  const rpcCalls: Array<Record<string, unknown>> = [];
  const rpcAttempts: string[] = [];
  const pagesRead: string[] = [];

  function page(table: string, rows: unknown[], error?: string) {
    const query = {
      in: () => query,
      order: () => query,
      range: async (from: number, to: number) => {
        pagesRead.push(`${table}@${from}`);
        if (error) return { data: null, error: { message: error } };
        return { data: rows.slice(from, to + 1), error: null };
      },
    };
    return query;
  }

  const client = {
    from(table: string) {
      if (table === 'users') {
        return {
          select: () =>
            page(
              'users',
              options.users.map((id) => ({ id }))
            ),
        };
      }
      if (table === 'tax_settings') {
        return {
          select: () =>
            page('tax_settings', options.settings ?? [], options.settingsError),
        };
      }
      if (table === 'tax_reminder_log') {
        return {
          select: () => page('tax_reminder_log', options.logged ?? []),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
    rpc: async (_name: string, params: Record<string, unknown>) => {
      rpcAttempts.push(`${params.p_user_id}:${params.p_deadline_key}`);
      if (options.rpcError) {
        return { data: null, error: { message: options.rpcError } };
      }
      if (options.failKeys?.includes(String(params.p_deadline_key))) {
        return { data: null, error: { message: 'insert failed' } };
      }
      const key = `${params.p_user_id}:${params.p_deadline_key}`;
      if (sent.has(key)) return { data: false, error: null };
      // Recorded only when the function would have committed the claim.
      rpcCalls.push(params);
      sent.add(key);
      return { data: true, error: null };
    },
  };

  return { client, rpcCalls, rpcAttempts, pagesRead, sent };
}

describe('tax reminder cron', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function useStore(options: FakeStoreOptions) {
    const store = createFakeClient(options);
    (createServiceClient as jest.Mock).mockReturnValue(store.client);
    return store;
  }

  it('sends one reminder inside the lead window with the atomic RPC', async () => {
    const store = useStore({ users: ['user-1'] });

    const result = await runTaxReminderCron({ today: '2027-03-20' });

    expect(store.rpcCalls).toEqual([
      {
        p_user_id: 'user-1',
        p_deadline_key: 'islr-annual:2026',
        p_fiscal_year: 2026,
        p_due_date: '2027-03-31',
        p_title: 'Declaración anual de ISLR: faltan 11 días',
        p_message:
          'Vence el 31 de marzo de 2027 (año fiscal 2026). Marca el año como declarado en Impuestos cuando presentes la declaración.',
        p_type: 'info',
        p_action_url: '/taxes',
      },
    ]);
    expect(result).toMatchObject({ today: '2027-03-20', sent: 1 });
  });

  it('never sends a second reminder for the same deadline and year', async () => {
    const first = useStore({ users: ['user-1'] });
    await runTaxReminderCron({ today: '2027-03-20' });
    expect(first.rpcCalls).toHaveLength(1);

    // The second run finds the reminder already recorded by the function.
    const second = useStore({
      users: ['user-1'],
      sent: ['user-1:islr-annual:2026'],
    });
    const result = await runTaxReminderCron({ today: '2027-03-21' });

    expect(second.rpcCalls).toHaveLength(0);
    expect(result).toMatchObject({ sent: 0, alreadySent: 1 });
  });

  it('counts a failed send as failed and leaves nothing behind', async () => {
    const failed = useStore({ users: ['user-1'], rpcError: 'insert failed' });

    expect(await runTaxReminderCron({ today: '2027-03-20' })).toMatchObject({
      sent: 0,
      failed: 1,
    });
    expect([...failed.sent]).toEqual([]);

    // Nothing was recorded, so the next daily run sends it exactly once.
    const retried = useStore({ users: ['user-1'] });
    expect(await runTaxReminderCron({ today: '2027-03-21' })).toMatchObject({
      sent: 1,
      failed: 0,
    });
    expect(retried.rpcCalls).toHaveLength(1);
  });

  it('falls back to the default lead days for a user without settings', async () => {
    useStore({ users: ['user-1', 'user-2'] });
    // 58 days before the March 31 deadline: outside the default 15-day window.
    expect(await runTaxReminderCron({ today: '2027-02-01' })).toMatchObject({
      usersChecked: 2,
      sent: 0,
    });

    const store = useStore({ users: ['user-1', 'user-2'] });
    // 11 days before: inside the default 15-day window.
    await runTaxReminderCron({ today: '2027-03-20' });
    expect(store.rpcCalls).toHaveLength(2);
  });

  it('honours the stored lead days and custom dates', async () => {
    const store = useStore({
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

    // 49 days before the annual deadline (outside 45) but 10 days before the
    // custom date, which the same 45-day window covers.
    const result = await runTaxReminderCron({ today: '2027-01-31' });

    expect(result).toMatchObject({ sent: 1 });
    expect(String(store.rpcCalls[0].p_title)).toContain('Anticipo de ISLR');
  });

  it('sends nothing for a fiscal year the user already declared', async () => {
    const store = useStore({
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

    expect(await runTaxReminderCron({ today: '2027-03-20' })).toMatchObject({
      sent: 0,
    });
    expect(store.rpcCalls).toHaveLength(0);
  });

  it('sends at most twenty custom deadlines per user', async () => {
    const store = useStore({
      users: ['user-1'],
      settings: [
        {
          user_id: 'user-1',
          reminder_lead_days: 90,
          custom_deadlines: Array.from({ length: 40 }, (_, index) => ({
            id: `deadline-${index}`,
            label: `Fecha ${index}`,
            date: `2027-04-${String(index + 1).padStart(2, '0')}`,
          })),
          declared_years: [],
        },
      ],
    });

    await runTaxReminderCron({ today: '2027-03-20' });

    const custom = store.rpcCalls.filter((call) =>
      String(call.p_deadline_key).startsWith('custom:')
    );
    expect(custom).toHaveLength(20);
  });

  it('reads every page of users and settings', async () => {
    const users = Array.from({ length: 1001 }, (_, index) => `user-${index}`);
    const store = useStore({
      users,
      settings: users.map((id) => ({
        user_id: id,
        reminder_lead_days: 15,
        custom_deadlines: [],
        declared_years: id === 'user-1000' ? [2026] : [],
      })),
    });

    const result = await runTaxReminderCron({ today: '2027-03-20' });

    // The declared year sits on the second page of settings: ignoring that page
    // would fall back to defaults and remind a user whose return is filed.
    expect(result).toMatchObject({ usersChecked: 1001, sent: 1000 });
    expect(store.pagesRead).toEqual([
      'users@0',
      'users@1000',
      'tax_settings@0',
      'tax_settings@1000',
      'tax_reminder_log@0',
    ]);
    expect(
      store.rpcCalls.filter((call) => call.p_user_id === 'user-1000')
    ).toHaveLength(0);
  });

  it('skips a logged reminder without an RPC and keeps the rest of the user', async () => {
    const store = useStore({
      users: ['user-1', 'user-2'],
      logged: [{ user_id: 'user-1', deadline_key: 'islr-annual:2026' }],
      // One failing deadline must not skip this user's other deadlines.
      failKeys: ['islr-annual:2026'],
      settings: [
        {
          user_id: 'user-2',
          reminder_lead_days: 15,
          custom_deadlines: [
            { id: 'advance', label: 'Anticipo de ISLR', date: '2027-03-25' },
          ],
          declared_years: [],
        },
      ],
    });

    const result = await runTaxReminderCron({ today: '2027-03-20' });

    // The logged reminder costs no RPC at all, not even a rejected claim.
    expect(store.rpcAttempts.filter((key) => key.startsWith('user-1'))).toEqual(
      []
    );
    // The second pending deadline of the same user is still sent.
    expect(store.rpcCalls.map((call) => call.p_deadline_key)).toEqual([
      'custom:advance:2027-03-25',
    ]);
    expect(result).toMatchObject({ sent: 1, alreadySent: 1, failed: 1 });
  });

  it('aborts the run when a settings page fails', async () => {
    const store = useStore({
      users: ['user-1'],
      settingsError: 'connection reset',
    });

    await expect(runTaxReminderCron({ today: '2027-03-20' })).rejects.toThrow(
      'connection reset'
    );
    expect(store.rpcCalls).toHaveLength(0);
  });
});
