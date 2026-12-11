import {
  chargeTypeOf,
  findTaxCategories,
  fiscalYearOfDate,
  fiscalYearRange,
  listFiscalYearsWithCharges,
  summarizeTaxCharges,
  type TaxChargeTransactionLike,
} from '@/lib/taxes/charges';

const categories = [
  { id: 'cat-impuestos', name: 'Impuestos' },
  { id: 'cat-comisiones', name: 'Comisiones bancarias' },
  { id: 'cat-comida', name: 'Comida' },
];

function charge(
  overrides: Partial<TaxChargeTransactionLike> = {}
): TaxChargeTransactionLike {
  return {
    type: 'EXPENSE',
    date: '2026-03-15',
    description: 'IGTF (3% pago en divisas)',
    categoryId: 'cat-impuestos',
    currencyCode: 'VES',
    amountMinor: 3000,
    amountBaseMinor: 75,
    ...overrides,
  };
}

describe('fiscalYearOfDate', () => {
  it('reads the calendar year from ISO date keys', () => {
    expect(fiscalYearOfDate('2026-01-01')).toBe(2026);
    expect(fiscalYearOfDate('2025-12-31')).toBe(2025);
    expect(fiscalYearOfDate('2026-07-09T18:30:00.000Z')).toBe(2026);
  });

  it('returns null for unusable dates instead of guessing a year', () => {
    expect(fiscalYearOfDate(undefined)).toBeNull();
    expect(fiscalYearOfDate('')).toBeNull();
    expect(fiscalYearOfDate('15/03/2026')).toBeNull();
  });
});

describe('fiscalYearRange', () => {
  it('covers the fiscal year from January 1 to December 31', () => {
    expect(fiscalYearRange(2026)).toEqual({
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
    });
  });
});

describe('chargeTypeOf', () => {
  it('removes the parenthesised detail so equal charges group together', () => {
    expect(chargeTypeOf('IGTF (3% pago en divisas)')).toBe('IGTF');
    expect(chargeTypeOf('Comisión de mantenimiento (mensual)')).toBe(
      'Comisión de mantenimiento'
    );
    expect(chargeTypeOf('IGTF (3% pago en divisas) (USD)')).toBe('IGTF');
  });

  it('keeps descriptions without a suffix untouched', () => {
    expect(chargeTypeOf('IGTF')).toBe('IGTF');
    expect(chargeTypeOf('  Comisión  ')).toBe('Comisión');
  });

  it('falls back to the raw description when stripping would empty it', () => {
    expect(chargeTypeOf('(Impuestos)')).toBe('(Impuestos)');
  });

  it('labels missing descriptions honestly', () => {
    expect(chargeTypeOf(undefined)).toBe('Sin descripción');
    expect(chargeTypeOf('   ')).toBe('Sin descripción');
  });
});

describe('findTaxCategories', () => {
  it('matches the two tax categories by name, never by a hardcoded id', () => {
    expect(findTaxCategories(categories)).toEqual([
      { name: 'Impuestos', categoryId: 'cat-impuestos' },
      { name: 'Comisiones bancarias', categoryId: 'cat-comisiones' },
    ]);

    expect(
      findTaxCategories([
        { id: 'other-id-1', name: 'Impuestos' },
        { id: 'other-id-2', name: 'Comisiones bancarias' },
      ])
    ).toEqual([
      { name: 'Impuestos', categoryId: 'other-id-1' },
      { name: 'Comisiones bancarias', categoryId: 'other-id-2' },
    ]);
  });

  it('ignores case and surrounding whitespace', () => {
    expect(
      findTaxCategories([
        { id: 'a', name: ' impuestos ' },
        { id: 'b', name: 'COMISIONES BANCARIAS' },
      ])
    ).toEqual([
      { name: 'Impuestos', categoryId: 'a' },
      { name: 'Comisiones bancarias', categoryId: 'b' },
    ]);
  });

  it('reports only the categories that exist for this user', () => {
    expect(findTaxCategories([{ id: 'x', name: 'Impuestos' }])).toEqual([
      { name: 'Impuestos', categoryId: 'x' },
    ]);
    expect(findTaxCategories([])).toEqual([]);
  });
});

describe('summarizeTaxCharges', () => {
  const matches = findTaxCategories(categories);

  it('groups charges by fiscal-year charge type in VES and base currency', () => {
    const summary = summarizeTaxCharges({
      matches,
      year: 2026,
      transactions: [
        charge(),
        charge({
          description: 'IGTF (pago en divisas)',
          amountMinor: 2000,
          amountBaseMinor: 50,
        }),
        charge({
          categoryId: 'cat-comisiones',
          description: 'Comisión de mantenimiento (mensual)',
          amountMinor: 1500,
          amountBaseMinor: 38,
        }),
        charge({
          categoryId: 'cat-comisiones',
          description: 'Comisión de mantenimiento (trimestral)',
          amountMinor: 500,
          amountBaseMinor: 12,
        }),
      ],
    });

    expect(summary.hasData).toBe(true);
    expect(summary.year).toBe(2026);
    expect(summary.categories.map((group) => group.category)).toEqual([
      'Impuestos',
      'Comisiones bancarias',
    ]);

    const impuestos = summary.categories[0];
    expect(impuestos.rows).toHaveLength(1);
    expect(impuestos.rows[0]).toMatchObject({
      chargeType: 'IGTF',
      vesMinor: 5000,
      baseMinor: 125,
      transactionCount: 2,
      vesTransactionCount: 2,
    });
    expect(impuestos.totals).toEqual({
      vesMinor: 5000,
      baseMinor: 125,
      transactionCount: 2,
      vesTransactionCount: 2,
    });

    const comisiones = summary.categories[1];
    expect(comisiones.rows[0]).toMatchObject({
      chargeType: 'Comisión de mantenimiento',
      vesMinor: 2000,
      baseMinor: 50,
      transactionCount: 2,
      vesTransactionCount: 2,
    });
    expect(summary.totals).toEqual({
      vesMinor: 7000,
      baseMinor: 175,
      transactionCount: 4,
      vesTransactionCount: 4,
    });
  });

  it('sums stored amounts exactly, including foreign-currency charges', () => {
    const transactions = [
      charge({ amountMinor: 1234, amountBaseMinor: 31 }),
      charge({
        currencyCode: 'USD',
        amountMinor: 999,
        amountBaseMinor: 999,
        description: 'IGTF (pago en divisas)',
      }),
      charge({
        categoryId: 'cat-comisiones',
        description: 'Comisión (cargo)',
        amountMinor: 766,
        amountBaseMinor: 19,
      }),
    ];

    const summary = summarizeTaxCharges({ matches, year: 2026, transactions });

    expect(summary.totals.baseMinor).toBe(
      transactions.reduce((sum, tx) => sum + tx.amountBaseMinor, 0)
    );
    // Only VES-denominated charges have a stored VES amount; the USD one is
    // not converted here because no VES amount was stored for it.
    expect(summary.totals.vesMinor).toBe(1234 + 766);
    expect(summary.totals.vesTransactionCount).toBe(2);
    expect(summary.categories[0].rows[0]).toMatchObject({
      chargeType: 'IGTF',
      vesMinor: 1234,
      baseMinor: 31 + 999,
      transactionCount: 2,
      vesTransactionCount: 1,
    });
  });

  it('keeps fiscal years separate (January to December)', () => {
    const summary = summarizeTaxCharges({
      matches,
      year: 2025,
      transactions: [
        charge({ date: '2025-12-31' }),
        charge({ date: '2026-01-01' }),
        charge({ date: '2025-01-01', amountMinor: 1000, amountBaseMinor: 25 }),
      ],
    });

    expect(summary.totals).toEqual({
      vesMinor: 4000,
      baseMinor: 100,
      transactionCount: 2,
      vesTransactionCount: 2,
    });
  });

  it('ignores income, other categories and rows outside the matched categories', () => {
    const summary = summarizeTaxCharges({
      matches,
      year: 2026,
      transactions: [
        charge({ type: 'INCOME' }),
        charge({ categoryId: 'cat-comida' }),
        charge({ categoryId: undefined }),
        charge({ categoryId: 'deleted-category-id' }),
      ],
    });

    expect(summary.hasData).toBe(false);
    expect(summary.totals).toEqual({
      vesMinor: 0,
      baseMinor: 0,
      transactionCount: 0,
      vesTransactionCount: 0,
    });
    expect(summary.categories).toEqual([]);
  });

  it('orders charge types by base-currency weight', () => {
    const summary = summarizeTaxCharges({
      matches,
      year: 2026,
      transactions: [
        charge({
          description: 'Timbre fiscal (anual)',
          amountMinor: 100,
          amountBaseMinor: 3,
        }),
        charge({ description: 'IGTF', amountMinor: 900, amountBaseMinor: 22 }),
      ],
    });

    expect(summary.categories[0].rows.map((row) => row.chargeType)).toEqual([
      'IGTF',
      'Timbre fiscal',
    ]);
  });

  it('returns an empty summary when neither tax category exists', () => {
    const summary = summarizeTaxCharges({
      matches: findTaxCategories([{ id: 'cat-comida', name: 'Comida' }]),
      year: 2026,
      transactions: [charge()],
    });

    expect(summary.hasData).toBe(false);
    expect(summary.categories).toEqual([]);
  });
});

describe('listFiscalYearsWithCharges', () => {
  it('lists the years that actually have charges, newest first', () => {
    expect(
      listFiscalYearsWithCharges({
        matches: findTaxCategories(categories),
        transactions: [
          charge({ date: '2024-05-01' }),
          charge({ date: '2026-02-01' }),
          charge({ date: '2025-11-30' }),
          charge({ date: '2026-01-01', categoryId: 'cat-comida' }),
        ],
      })
    ).toEqual([2026, 2025, 2024]);
  });

  it('returns nothing when there are no charges to attribute', () => {
    expect(
      listFiscalYearsWithCharges({
        matches: findTaxCategories(categories),
        transactions: [],
      })
    ).toEqual([]);
  });
});
