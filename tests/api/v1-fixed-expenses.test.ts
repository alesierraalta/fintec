/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';

import { GET, POST } from '@/app/api/v1/fixed-expenses/route';
import { requireToken } from '@/lib/api/tokens/require-token';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { createServerAppRepository } from '@/repositories/factory';
import {
  createFixedExpense,
  listFixedExpenses,
  updateFixedExpense,
  type FixedExpense,
} from '@/repositories/supabase/fixed-expenses';
import { CategoryKind, TransactionType, type Transaction } from '@/types';

import { categoryRow, transactionRow } from './support/tax-backend';

/**
 * `/api/v1/fixed-expenses` (#168): expenses the owner always has to pay but
 * that have no date, what was paid of each one, and the rest of the month.
 */

jest.mock('@/lib/api/tokens/require-token', () => ({
  requireToken: jest.fn(),
}));
jest.mock('@/lib/api/tokens/service-client', () => ({
  getExternalApiServiceClient: jest.fn(),
}));
jest.mock('@/lib/api/idempotency/with-idempotency', () => ({
  withIdempotency:
    (
      options: { authenticate: (r: Request) => Promise<{ userId: string }> },
      handler: (
        r: Request,
        c: unknown
      ) => Promise<{ status: number; body: unknown }>
    ) =>
    async (request: Request) => {
      const { userId } = await options.authenticate(request);
      const result = await handler(request, {
        userId,
        body: await request.json(),
      });
      return Response.json(result.body, { status: result.status });
    },
}));
jest.mock('@/repositories/factory', () => ({
  createServerAppRepository: jest.fn(),
}));
jest.mock('@/repositories/supabase/fixed-expenses', () => ({
  ...jest.requireActual('@/repositories/supabase/fixed-expenses'),
  listFixedExpenses: jest.fn(),
  createFixedExpense: jest.fn(),
  updateFixedExpense: jest.fn(),
}));

const list = listFixedExpenses as jest.Mock;
const create = createFixedExpense as jest.Mock;
const update = updateFixedExpense as jest.Mock;
const findByFilters = jest.fn();

const fixed = (
  overrides: Partial<FixedExpense> & Pick<FixedExpense, 'id' | 'name'>
): FixedExpense => ({
  direction: 'expense',
  cadence: 'monthly',
  amountBaseMinor: 1000,
  categoryId: null,
  matchTexts: [],
  payFromDay: null,
  payToDay: null,
  note: null,
  active: true,
  ...overrides,
});

const get = (query = '?month=2026-12') =>
  GET(new NextRequest(`http://fintec.test/api/v1/fixed-expenses${query}`));
const post = (body: unknown) =>
  POST(
    new NextRequest('http://fintec.test/api/v1/fixed-expenses', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  );

beforeEach(() => {
  jest.clearAllMocks();
  (requireToken as jest.Mock).mockResolvedValue({ userId: 'user-a' });
  (getExternalApiServiceClient as jest.Mock).mockReturnValue({
    from: () => ({
      select: () => ({
        eq: () => ({
          single: async () => ({ data: { base_currency: 'USD' }, error: null }),
        }),
      }),
    }),
  });
  findByFilters.mockResolvedValue({ data: [], total: 0 });
  (createServerAppRepository as jest.Mock).mockReturnValue({
    categories: {
      findAll: async () => [
        categoryRow('cat-pet', 'Mascota', CategoryKind.EXPENSE),
        categoryRow('cat-out', 'Salidas', CategoryKind.EXPENSE),
        categoryRow('cat-debt', 'Deudas', CategoryKind.EXPENSE),
        categoryRow('cat-phone', 'Saldo telefónico', CategoryKind.EXPENSE),
      ],
    },
    transactions: { findByFilters },
  });
});

describe('GET /api/v1/fixed-expenses', () => {
  it('separates what was paid of each fixed expense from the rest of the month', async () => {
    list.mockResolvedValue([
      fixed({ id: 'f1', name: 'Comida de Akira', matchTexts: ['akira'] }),
      fixed({
        id: 'f2',
        name: 'Saldo',
        amountBaseMinor: 200,
        categoryId: 'cat-phone',
      }),
      fixed({
        id: 'f3',
        name: 'Póliza RCV',
        cadence: 'yearly',
        amountBaseMinor: 3500,
        matchTexts: ['poliza rcv'],
      }),
      fixed({
        id: 'f4',
        name: 'Proteína',
        cadence: 'occasional',
        amountBaseMinor: 5800,
        matchTexts: ['proteína'],
      }),
    ]);
    findByFilters.mockImplementation(async (filters: { tags?: string[] }) => {
      if (filters.tags) return { total: 0, data: [] };
      return {
        total: 6,
        data: [
          transactionRow({
            id: 't1',
            date: '2026-12-08',
            categoryId: 'cat-pet',
            amountMinor: 706,
            description: 'Comida de Akira',
          }),
          transactionRow({
            id: 't2',
            date: '2026-12-15',
            categoryId: 'cat-pet',
            amountMinor: 1055,
            description: 'comida de AKIRA',
          }),
          transactionRow({
            id: 't3',
            date: '2026-12-20',
            categoryId: 'cat-out',
            amountMinor: 4000,
            description: 'Cine',
          }),
          // A loan is not spending.
          transactionRow({
            id: 't4',
            date: '2026-12-21',
            categoryId: 'cat-debt',
            amountMinor: 9000,
            description: 'Préstamo',
          }),
          transactionRow({
            id: 't6',
            date: '2026-08-25',
            amountMinor: 5774,
            description: 'Proteína Whey',
          }),
          transactionRow({
            id: 't7',
            date: '2026-03-02',
            amountMinor: 3516,
            description: 'Póliza RCV del carro',
          }),
        ],
      };
    });

    const response = await get();
    const { data } = await response.json();

    expect(response.status).toBe(200);
    expect(requireToken).toHaveBeenCalledWith(expect.anything(), 'read');
    expect(list).toHaveBeenCalledWith(expect.anything(), 'user-a');
    expect(findByFilters.mock.calls[0][0]).toMatchObject({
      types: ['EXPENSE'],
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
      debtMode: 'EXCLUDE_DEBT',
    });
    expect(data.month).toBe('2026-12');
    expect(data.baseCurrencyCode).toBe('USD');
    expect(data.expected).toEqual({
      monthlyMinor: 1200,
      yearlyMinor: 3500,
      perMonthMinor: 1492,
    });
    const by = Object.fromEntries(
      data.items.map((item: { name: string }) => [item.name, item])
    );
    expect(by['Comida de Akira']).toMatchObject({
      paidThisMonthMinor: 1761,
      paymentsThisMonth: 2,
      lastPayment: { date: '2026-12-15', amountMinor: 1055 },
    });
    expect(by['Saldo']).toMatchObject({
      paidThisMonthMinor: 0,
      paymentsThisMonth: 0,
      lastPayment: null,
    });
    expect(by['Póliza RCV'].lastPayment.date).toBe('2026-03-02');
    expect(data.spent).toEqual({
      fixedMinor: 1761,
      restMinor: 4000,
      totalMinor: 5761,
      restByCategory: [{ category: 'Salidas', amountMinor: 4000 }],
    });
  });

  it('counts a movement once and requires both matchers when both are set', async () => {
    list.mockResolvedValue([
      fixed({
        id: 'f1',
        name: 'A',
        categoryId: 'cat-pet',
        matchTexts: ['akira'],
      }),
      fixed({ id: 'f2', name: 'B', matchTexts: ['akira'] }),
      fixed({ id: 'f3', name: 'C' }),
    ]);
    findByFilters.mockImplementation(async (filters: { tags?: string[] }) => {
      if (filters.tags) return { total: 0, data: [] };
      return {
        total: 2,
        data: [
          transactionRow({
            id: 't1',
            date: '2026-12-08',
            categoryId: 'cat-pet',
            amountMinor: 700,
            description: 'Akira',
          }),
          transactionRow({
            id: 't2',
            date: '2026-12-09',
            categoryId: 'cat-out',
            amountMinor: 300,
            description: 'Akira',
          }),
        ],
      };
    });

    const { data } = await (await get()).json();

    expect(
      data.items.map(
        (item: { paidThisMonthMinor: number }) => item.paidThisMonthMinor
      )
    ).toEqual([700, 300, 0]);
    expect(data.spent.fixedMinor).toBe(1000);
  });

  it('rejects a malformed month before reading anything', async () => {
    expect((await get('?month=2026-13')).status).toBe(400);
    expect(list).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/fixed-expenses', () => {
  it('creates one from a category name, for the token owner', async () => {
    list.mockResolvedValue([]);
    create.mockImplementation(async (_client, _user, input) => ({
      id: 'new',
      ...input,
    }));

    const response = await post({
      name: ' Saldo ',
      cadence: 'monthly',
      amount: 2.5,
      category: 'saldo telefónico',
    });

    expect(response.status).toBe(200);
    expect(requireToken).toHaveBeenCalledWith(expect.anything(), 'write');
    expect(create).toHaveBeenCalledWith(expect.anything(), 'user-a', {
      name: 'Saldo',
      direction: 'expense',
      cadence: 'monthly',
      amountBaseMinor: 250,
      categoryId: 'cat-phone',
      matchTexts: [],
      payFromDay: null,
      payToDay: null,
      note: null,
      active: true,
    });
  });

  it('updates only the sent fields when the name already exists', async () => {
    list.mockResolvedValue([
      fixed({ id: 'f1', name: 'OpenCode', matchTexts: ['opencode'] }),
    ]);
    update.mockImplementation(async (_client, _user, id, input) => ({
      id,
      ...input,
    }));

    const response = await post({ name: 'opencode', active: false });

    expect(response.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(expect.anything(), 'user-a', 'f1', {
      active: false,
    });
  });

  it.each<[Record<string, unknown>, string]>([
    [{ cadence: 'monthly', amount: 1, matchTexts: ['x'] }, 'no name'],
    [{ name: 'X', amount: 1, matchTexts: ['x'] }, 'no cadence'],
    [
      { name: 'X', cadence: 'weekly', amount: 1, matchTexts: ['x'] },
      'bad cadence',
    ],
    [{ name: 'X', cadence: 'monthly', matchTexts: ['x'] }, 'no amount'],
    [
      { name: 'X', cadence: 'monthly', amount: 0, matchTexts: ['x'] },
      'zero amount',
    ],
    [{ name: 'X', cadence: 'monthly', amount: 1 }, 'nothing to match'],
    [
      { name: 'X', cadence: 'monthly', amount: 1, category: 'No existe' },
      'unknown category',
    ],
  ])('rejects %j (%s) without writing', async (body) => {
    list.mockResolvedValue([]);

    expect((await post(body)).status).toBe(400);
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});

describe('/api/v1/fixed-expenses at the edges', () => {
  it('leaves tagged adjustments out although list reads carry no tags', async () => {
    list.mockResolvedValue([]);
    const rows = [
      transactionRow({
        id: 'adjustment',
        date: '2026-12-02',
        amountMinor: 10_199,
        description: 'Gasto en efectivo sin identificar',
      }),
      transactionRow({
        id: 'cinema',
        date: '2026-12-03',
        amountMinor: 500,
        description: 'Cine',
      }),
    ];
    // The repository filters by tag in the query and never returns the tags.
    findByFilters.mockImplementation(async (filters: { tags?: string[] }) => {
      const data = filters.tags?.includes('conciliacion')
        ? rows.slice(0, 1)
        : rows;
      return { data, total: data.length };
    });

    const { data } = await (await get()).json();
    expect(data.spent.totalMinor).toBe(500);
  });

  it('rejects match texts that are only an accent, which would match everything', async () => {
    list.mockResolvedValue([]);

    for (const mark of ['^', '\u0301', '\u00b4']) {
      const response = await post({
        name: 'X',
        cadence: 'monthly',
        amount: 1,
        matchTexts: [mark],
      });
      expect([mark, response.status]).toEqual([mark, 400]);
    }
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects unusable amounts as a bad request', async () => {
    list.mockResolvedValue([]);

    for (const amount of ['1e400', '1e300', '-5', '0.001', '"5"', 'null']) {
      const response = await POST(
        new NextRequest('http://fintec.test/api/v1/fixed-expenses', {
          method: 'POST',
          body: `{"name":"X","cadence":"monthly","matchTexts":["x"],"amount":${amount}}`,
        })
      );
      expect([amount, response.status]).toEqual([amount, 400]);
    }
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses to remove the last way to recognize a payment', async () => {
    list.mockResolvedValue([
      fixed({ id: 'f1', name: 'OpenCode', matchTexts: ['opencode'] }),
    ]);

    expect((await post({ name: 'OpenCode', matchTexts: [] })).status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  it('looks back twelve months across a year change', async () => {
    list.mockResolvedValue([]);
    await get('?month=2026-02');

    expect(findByFilters.mock.calls[0][0]).toMatchObject({
      dateFrom: '2025-03-01',
      dateTo: '2026-02-28',
    });
  });

  it('leaves inactive entries out and counts their payments as the rest', async () => {
    list.mockResolvedValue([
      fixed({ id: 'f1', name: 'Vieja', matchTexts: ['cine'], active: false }),
    ]);
    findByFilters.mockImplementation(async (filters: { tags?: string[] }) => {
      if (filters.tags) return { total: 0, data: [] };
      return {
        total: 1,
        data: [
          transactionRow({
            id: 't1',
            date: '2026-12-02',
            amountMinor: 500,
            description: 'Cine',
          }),
        ],
      };
    });

    const { data } = await (await get()).json();
    expect(data.items).toEqual([]);
    expect(data.expected.monthlyMinor).toBe(0);
    expect(data.spent.restByCategory).toEqual([
      { category: 'Sin categoría', amountMinor: 500 },
    ]);
  });
});

describe('recurring income and savings (#171)', () => {
  const salary = fixed({
    id: 'salary',
    name: 'Sueldo',
    direction: 'income',
    amountBaseMinor: 150_800,
    matchTexts: ['sueldo'],
    payFromDay: 30,
    payToDay: 5,
  });
  const income = (
    id: string,
    date: string,
    amountMinor: number,
    description: string,
    extra: Partial<Transaction> = {}
  ) =>
    transactionRow({
      id,
      date,
      amountMinor,
      description,
      type: TransactionType.INCOME,
      ...extra,
    });
  /** Filters by type, date and tag in the query, and returns no tags. */
  const ledger = (rows: Transaction[]) =>
    findByFilters.mockImplementation(
      async (filters: {
        types: string[];
        dateFrom: string;
        dateTo: string;
        tags?: string[];
      }) => {
        const data = rows
          .filter(
            (row) =>
              filters.types.includes(row.type) &&
              row.date >= filters.dateFrom &&
              row.date <= filters.dateTo &&
              (!filters.tags ||
                row.tags?.some((tag) => filters.tags?.includes(tag)))
          )
          .map((row) => ({ ...row, tags: undefined }));
        return { data, total: data.length };
      }
    );
  const read = async (month: string) =>
    (await (await get(`?month=${month}`)).json()).data;

  it('gives each month one salary although the pay date jumps months', async () => {
    list.mockResolvedValue([salary]);
    ledger([
      income('s1', '2026-08-31', 127_600, 'sueldo'),
      income('s2', '2026-10-06', 127_600, 'Sueldo'),
      income('s3', '2026-11-06', 127_600, 'Sueldo'),
      income('s4', '2026-11-27', 162_400, 'Sueldo'),
      income('s5', '2027-01-02', 150_800, 'Sueldo'),
    ]);

    const received: Record<string, number> = {};
    for (const month of ['08', '09', '10', '11', '12']) {
      received[month] = (await read(`2026-${month}`)).income.recurringMinor;
    }

    expect(received).toEqual({
      '08': 127_600,
      '09': 127_600,
      '10': 127_600,
      '11': 162_400,
      '12': 150_800,
    });
  });

  it('computes what was saved without debts, adjustments or refunds as income', async () => {
    list.mockResolvedValue([salary]);
    ledger([
      income('s', '2026-12-30', 100_000, 'Sueldo'),
      income('gift', '2026-12-10', 5_000, 'Regalo'),
      income('refund', '2026-12-11', 2_000, 'Mi parte', {
        tags: ['reembolso'],
      }),
      income('own', '2026-12-12', 9_000, 'Venta', { tags: ['cambio-propio'] }),
      income('debt', '2026-12-13', 7_000, 'Me pagó', {
        categoryId: 'cat-debt',
      }),
      income('next', '2027-01-20', 4_000, 'Otro mes'),
      transactionRow({
        id: 'e',
        date: '2026-12-14',
        categoryId: 'cat-out',
        amountMinor: 27_000,
        description: 'Cine',
      }),
    ]);

    const data = await read('2026-12');

    expect(data.income).toMatchObject({
      expectedMonthlyMinor: 150_800,
      recurringMinor: 100_000,
      otherMinor: 5_000,
      otherByCategory: [{ category: 'Sin categoría', amountMinor: 5_000 }],
      refundsMinor: 2_000,
      totalMinor: 105_000,
    });
    expect(data.saved).toEqual({ amountMinor: 80_000, rate: 0.7619 });
    // The income is not one of the fixed expenses.
    expect(data.items).toEqual([]);
    expect(data.expected.monthlyMinor).toBe(0);
  });

  it('gives a payment outside the window to the month whose window is nearer', async () => {
    list.mockResolvedValue([salary]);
    ledger([
      income('late', '2026-10-10', 127_600, 'Sueldo'),
      income('early', '2026-10-25', 162_400, 'Sueldo'),
    ]);

    expect((await read('2026-09')).income.recurringMinor).toBe(127_600);
    expect((await read('2026-10')).income.recurringMinor).toBe(162_400);
  });

  it('reports no savings rate for a month without income', async () => {
    list.mockResolvedValue([salary]);
    ledger([]);

    expect((await read('2026-04')).saved).toEqual({
      amountMinor: 0,
      rate: null,
    });
  });

  it('saves an income with its pay window', async () => {
    list.mockResolvedValue([]);
    create.mockImplementation(async (_client, _user, input) => input);

    const response = await post({
      name: 'Sueldo',
      direction: 'income',
      cadence: 'monthly',
      amount: 1508,
      matchTexts: ['sueldo'],
      payFromDay: 30,
      payToDay: 5,
    });

    expect(response.status).toBe(200);
    expect(create.mock.calls[0][2]).toMatchObject({
      direction: 'income',
      amountBaseMinor: 150_800,
      payFromDay: 30,
      payToDay: 5,
    });
  });

  it('rejects a broken pay window or direction', async () => {
    list.mockResolvedValue([salary]);

    for (const change of [
      { payFromDay: 0 },
      { payToDay: 32 },
      { payFromDay: 1.5 },
      { payFromDay: '30' },
      { payToDay: null },
      { direction: 'transfer' },
    ]) {
      const response = await post({ name: 'Sueldo', ...change });
      expect([change, response.status]).toEqual([change, 400]);
    }
    expect(update).not.toHaveBeenCalled();
  });
});
