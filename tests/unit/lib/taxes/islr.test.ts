import {
  DEFAULT_UT_VALUE_MINOR,
  ISLR_DETAILED_DEDUCTION_ITEMS,
  ISLR_RULES,
  buildVesRateResolver,
  calculateIslr,
  convertIncomesToVesMinor,
  defaultIslrSettings,
  formatUtAmount,
  normalizeIslrSettings,
  selectIncludedIncomes,
  type IslrIncomeLike,
} from '@/lib/taxes/islr';

/**
 * Expected annual tax of a resident individual, in UT, from the marginal
 * fractions of Tarifa N° 1 (Art. 50 Ley de ISLR). This is the law's own
 * definition (each fraction at its own rate) and it must agree with the
 * `rate × base − sustraendo` form stored in `ISLR_RULES.tariff`.
 */
function marginalTaxInUt(taxableUt: number): number {
  const fractions: Array<{ size: number; ratePercent: number }> = [
    { size: 1000, ratePercent: 6 },
    { size: 500, ratePercent: 9 },
    { size: 500, ratePercent: 12 },
    { size: 500, ratePercent: 16 },
    { size: 500, ratePercent: 20 },
    { size: 1000, ratePercent: 24 },
    { size: 2000, ratePercent: 29 },
    { size: Number.POSITIVE_INFINITY, ratePercent: 34 },
  ];

  let remaining = taxableUt;
  let tax = 0;
  for (const fraction of fractions) {
    if (remaining <= 0) break;
    const taxed = Math.min(remaining, fraction.size);
    tax += (taxed * fraction.ratePercent) / 100;
    remaining -= taxed;
  }
  return tax;
}

/** 1 UT = Bs 1,00 so a UT amount equals its cent count. */
const UT_MINOR = 100;

describe('ISLR rules', () => {
  it('stores Tarifa N° 1 (Art. 50) as brackets, rates and sustraendos', () => {
    expect(ISLR_RULES.tariff).toEqual([
      { upToUt: 1000, ratePercent: 6, sustraendoUt: 0 },
      { upToUt: 1500, ratePercent: 9, sustraendoUt: 30 },
      { upToUt: 2000, ratePercent: 12, sustraendoUt: 75 },
      { upToUt: 2500, ratePercent: 16, sustraendoUt: 155 },
      { upToUt: 3000, ratePercent: 20, sustraendoUt: 255 },
      { upToUt: 4000, ratePercent: 24, sustraendoUt: 375 },
      { upToUt: 6000, ratePercent: 29, sustraendoUt: 575 },
      { upToUt: null, ratePercent: 34, sustraendoUt: 875 },
    ]);
  });

  it('keeps each sustraendo consistent with the marginal fractions', () => {
    const boundaries = [1000, 1500, 2000, 2500, 3000, 4000, 6000];

    boundaries.forEach((boundary, index) => {
      const bracket = ISLR_RULES.tariff[index];
      expect(bracket.upToUt).toBe(boundary);
      // At its upper boundary a bracket must yield exactly what the marginal
      // fractions yield, otherwise the tax jumps when income crosses it.
      expect(
        (bracket.ratePercent * boundary) / 100 - bracket.sustraendoUt
      ).toBeCloseTo(marginalTaxInUt(boundary), 10);
    });
  });

  it('pins the personal, family-load and desgravamen amounts of the law', () => {
    // Art. 61: desgravamen único = 774 UT (alternative to Art. 60 deductions).
    expect(ISLR_RULES.desgravamenUnicoUt).toBe(774);
    // Art. 62: 10 UT for the taxpayer and 10 UT per family load.
    expect(ISLR_RULES.rebajaPersonalUt).toBe(10);
    expect(ISLR_RULES.rebajaCargaFamiliarUt).toBe(10);
    // Art. 60.4: interest on the main home capped at 1.000 UT, rent at 800 UT.
    expect(ISLR_RULES.maxInteresesViviendaUt).toBe(1000);
    expect(ISLR_RULES.maxAlquilerViviendaUt).toBe(800);
    // Art. 80: declare above 1.000 UT of net enrichment or 1.500 UT gross.
    expect(ISLR_RULES.declaracionEnriquecimientoNetoUt).toBe(1000);
    expect(ISLR_RULES.declaracionIngresosBrutosUt).toBe(1500);
  });

  it('exposes the Art. 60 detailed deduction items with their caps', () => {
    expect(
      ISLR_DETAILED_DEDUCTION_ITEMS.map((item) => [item.key, item.capUt])
    ).toEqual([
      ['educacion', null],
      ['seguro_hcm', null],
      ['medicos', null],
      ['intereses_vivienda', 1000],
      ['alquiler_vivienda', 800],
    ]);
  });
});

describe('calculateIslr tariff brackets', () => {
  it('matches the law at every bracket boundary', () => {
    const cases: Array<[number, number, number]> = [
      // [renta gravable in UT, expected tax in UT, expected bracket rate]
      [1000, 60, 6],
      [1500, 105, 9],
      [2000, 165, 12],
      [2500, 245, 16],
      [3000, 345, 20],
      [4000, 585, 24],
      [6000, 1165, 29],
      [7000, 1505, 34],
    ];

    for (const [taxableUt, expectedTaxUt, expectedRate] of cases) {
      const result = calculateIslr({
        incomeVesMinor: taxableUt * UT_MINOR,
        utValueMinor: UT_MINOR,
        deductionMode: 'detallado',
        familyLoads: 0,
      });

      expect(result.bracket.ratePercent).toBe(expectedRate);
      expect(result.impuestoCausadoVesMinor).toBe(expectedTaxUt * UT_MINOR);
    }
  });

  it('never jumps when income crosses a bracket boundary', () => {
    const below = calculateIslr({
      incomeVesMinor: 150_000,
      utValueMinor: UT_MINOR,
      deductionMode: 'detallado',
      familyLoads: 0,
    });
    const above = calculateIslr({
      incomeVesMinor: 150_001,
      utValueMinor: UT_MINOR,
      deductionMode: 'detallado',
      familyLoads: 0,
    });

    expect(below.bracket.ratePercent).toBe(9);
    expect(above.bracket.ratePercent).toBe(12);
    expect(above.impuestoCausadoVesMinor).toBe(below.impuestoCausadoVesMinor);
  });

  it('charges the first 1.000 UT at 6%, not nothing', () => {
    const result = calculateIslr({
      incomeVesMinor: 500 * UT_MINOR,
      utValueMinor: UT_MINOR,
      deductionMode: 'detallado',
      familyLoads: 0,
    });

    expect(result.impuestoCausadoVesMinor).toBe(30 * UT_MINOR);
  });
});

describe('calculateIslr desgravamen', () => {
  it('subtracts the desgravamen único of 774 UT', () => {
    const result = calculateIslr({
      incomeVesMinor: 3_000_000,
      utValueMinor: UT_MINOR,
      deductionMode: 'unico',
      familyLoads: 0,
    });

    expect(result.deductionVesMinor).toBe(774 * UT_MINOR);
    expect(result.rentaGravableVesMinor).toBe(3_000_000 - 774 * UT_MINOR);
  });

  it('uses the detailed deductions when they beat the único', () => {
    const result = calculateIslr({
      incomeVesMinor: 3_000_000,
      utValueMinor: UT_MINOR,
      deductionMode: 'detallado',
      detailedDeductions: {
        educacion: 900 * UT_MINOR,
        medicos: 200 * UT_MINOR,
      },
      familyLoads: 0,
    });

    expect(result.deductionVesMinor).toBe(1100 * UT_MINOR);
    expect(result.rentaGravableVesMinor).toBe(3_000_000 - 1100 * UT_MINOR);
  });

  it('caps home interest at 1.000 UT and rent at 800 UT', () => {
    const result = calculateIslr({
      incomeVesMinor: 7_000 * UT_MINOR,
      utValueMinor: UT_MINOR,
      deductionMode: 'detallado',
      detailedDeductions: {
        intereses_vivienda: 5_000 * UT_MINOR,
        alquiler_vivienda: 2_000 * UT_MINOR,
      },
      familyLoads: 0,
    });

    expect(result.deductionVesMinor).toBe((1000 + 800) * UT_MINOR);
    expect(
      result.appliedDeductions.map((item) => [item.key, item.capped])
    ).toEqual([
      ['intereses_vivienda', true],
      ['alquiler_vivienda', true],
    ]);
  });

  it('produces zero taxable income instead of a negative one', () => {
    const result = calculateIslr({
      incomeVesMinor: 100 * UT_MINOR,
      utValueMinor: UT_MINOR,
      deductionMode: 'unico',
      familyLoads: 0,
    });

    expect(result.rentaGravableVesMinor).toBe(0);
    expect(result.impuestoCausadoVesMinor).toBe(0);
    expect(result.impuestoAPagarVesMinor).toBe(0);
  });

  it('reproduces the verified worked example (Bs 3.000.000,00, UT 43,00)', () => {
    const result = calculateIslr({
      incomeVesMinor: 300_000_000,
      utValueMinor: 4300,
      deductionMode: 'unico',
      familyLoads: 0,
    });

    expect(result.rentaGravableVesMinor).toBe(296_671_800);
    expect(result.bracket.ratePercent).toBe(34);
    expect(result.impuestoCausadoVesMinor).toBe(97_105_912); // Bs 971.059,12
    expect(result.rebajasVesMinor).toBe(43_000); // 10 UT × Bs 43
    expect(result.impuestoAPagarVesMinor).toBe(97_062_912); // Bs 970.629,12
  });
});

describe('calculateIslr rebates', () => {
  it('subtracts 10 UT for the taxpayer', () => {
    const result = calculateIslr({
      incomeVesMinor: 1000 * UT_MINOR,
      utValueMinor: UT_MINOR,
      deductionMode: 'detallado',
      familyLoads: 0,
    });

    expect(result.rebajasUt).toBe(10);
    expect(result.impuestoAPagarVesMinor).toBe(60 * UT_MINOR - 10 * UT_MINOR);
  });

  it('subtracts 10 UT per family load', () => {
    const result = calculateIslr({
      incomeVesMinor: 1000 * UT_MINOR,
      utValueMinor: UT_MINOR,
      deductionMode: 'detallado',
      familyLoads: 2,
    });

    expect(result.rebajasUt).toBe(30);
    expect(result.impuestoAPagarVesMinor).toBe(60 * UT_MINOR - 30 * UT_MINOR);
  });

  it('floors the tax at zero when the rebates exceed it', () => {
    const result = calculateIslr({
      incomeVesMinor: 200 * UT_MINOR,
      utValueMinor: UT_MINOR,
      deductionMode: 'detallado',
      familyLoads: 2,
    });

    expect(result.impuestoCausadoVesMinor).toBe(12 * UT_MINOR);
    expect(result.rebajasVesMinor).toBe(30 * UT_MINOR);
    expect(result.impuestoAPagarVesMinor).toBe(0);
  });
});

describe('calculateIslr filing obligation', () => {
  const verdictAt = (incomeVesMinor: number) =>
    calculateIslr({
      incomeVesMinor,
      utValueMinor: UT_MINOR,
      deductionMode: 'unico',
      familyLoads: 0,
    }).filingVerdict;

  it('never turns gross income above 1.000 UT into a proven obligation', () => {
    // Art. 80: 1.000 UT is a net-enrichment threshold. A resident with 1.100
    // UT of gross income and the 774 UT desgravamen único has 326 UT of net
    // enrichment, so an obligation is not proven.
    expect(verdictAt(1_100 * UT_MINOR)).toBe('may_need_to_file');
  });

  it('finds no obligation up to 1.000 UT of gross income', () => {
    expect(verdictAt(1_000 * UT_MINOR)).toBe('not_required');
    expect(verdictAt(1_000 * UT_MINOR + 1)).toBe('may_need_to_file');
  });

  it('requires a return above 1.500 UT of gross income', () => {
    expect(verdictAt(1_500 * UT_MINOR)).toBe('may_need_to_file');
    expect(verdictAt(1_500 * UT_MINOR + 1)).toBe('must_file');
  });

  it('uses the configured UT value for the threshold', () => {
    const base = {
      incomeVesMinor: 4_300_000,
      deductionMode: 'unico' as const,
      familyLoads: 0,
    };

    // Bs 43.000,00 is exactly 1.000 UT at Bs 43,00 and 2.000 UT at Bs 21,50.
    expect(calculateIslr({ ...base, utValueMinor: 4300 }).filingVerdict).toBe(
      'not_required'
    );
    expect(calculateIslr({ ...base, utValueMinor: 2150 }).filingVerdict).toBe(
      'must_file'
    );

    const result = calculateIslr({
      incomeVesMinor: 43_000_000,
      utValueMinor: 4300,
      deductionMode: 'unico',
      familyLoads: 0,
    });

    expect(result.rentaGravableUtText).toBe('9.226,0000');
    expect(result.filingVerdict).toBe('must_file');
  });

  it('reports the filing thresholds in UT', () => {
    const result = calculateIslr({
      incomeVesMinor: 100 * UT_MINOR,
      utValueMinor: UT_MINOR,
      deductionMode: 'unico',
      familyLoads: 0,
    });

    expect(result.filingThresholdUt).toEqual({
      enriquecimientoNeto: 1000,
      ingresosBrutos: 1500,
    });
  });

  it('has no income to work with on an empty year', () => {
    const result = calculateIslr({
      incomeVesMinor: 0,
      utValueMinor: UT_MINOR,
      deductionMode: 'unico',
      familyLoads: 0,
    });

    expect(result.hasIncome).toBe(false);
    expect(result.impuestoAPagarVesMinor).toBe(0);
    expect(result.filingVerdict).toBe('not_required');
  });

  it('rejects a UT value that is not a positive integer in minor units', () => {
    expect(() =>
      calculateIslr({
        incomeVesMinor: 1000,
        utValueMinor: 0,
        deductionMode: 'unico',
        familyLoads: 0,
      })
    ).toThrow();
    expect(() =>
      calculateIslr({
        incomeVesMinor: 1000.5,
        utValueMinor: 100,
        deductionMode: 'unico',
        familyLoads: 0,
      })
    ).toThrow();
  });

  it('lays the calculation out as an ordered breakdown', () => {
    const result = calculateIslr({
      incomeVesMinor: 300_000_000,
      utValueMinor: 4300,
      deductionMode: 'unico',
      familyLoads: 1,
    });

    expect(result.steps.map((step) => step.key)).toEqual([
      'ingresos',
      'desgravamen',
      'renta-gravable',
      'tarifa',
      'rebajas',
      'impuesto',
    ]);
    expect(result.steps[5].amountVesMinor).toBe(result.impuestoAPagarVesMinor);
  });
});

describe('formatUtAmount', () => {
  it('renders an exact decimal UT amount, never a float', () => {
    expect(formatUtAmount(296_671_800, 4300)).toBe('68.993,4419');
    expect(formatUtAmount(0, 4300)).toBe('0,0000');
    expect(formatUtAmount(4300, 4300)).toBe('1,0000');
    expect(formatUtAmount(100, 300)).toBe('0,3333');
  });
});

function income(overrides: Partial<IslrIncomeLike> = {}): IslrIncomeLike {
  return {
    currencyCode: 'VES',
    amountMinor: 100_000,
    amountBaseMinor: 2500,
    date: '2026-04-10',
    ...overrides,
  };
}

describe('convertIncomesToVesMinor', () => {
  it('takes VES rows as they were stored', () => {
    const conversion = convertIncomesToVesMinor({
      incomes: [income({ currencyCode: 'VES', amountMinor: 123_456 })],
      baseCurrencyCode: 'USD',
      resolveVesRate: () => 40,
    });

    expect(conversion.totalVesMinor).toBe(123_456);
    expect(conversion.rows[0].vesMinor).toBe(123_456);
  });

  it('uses the stored base amount when the base currency is VES', () => {
    const conversion = convertIncomesToVesMinor({
      incomes: [
        income({
          currencyCode: 'USD',
          amountMinor: 10_000,
          amountBaseMinor: 400_000,
        }),
      ],
      baseCurrencyCode: 'VES',
      resolveVesRate: () => null,
    });

    expect(conversion.totalVesMinor).toBe(400_000);
    expect(conversion.missingRateCount).toBe(0);
  });

  it('converts foreign income at the rate of its own date', () => {
    const conversion = convertIncomesToVesMinor({
      incomes: [
        income({
          currencyCode: 'USD',
          amountMinor: 10_000,
          date: '2026-03-01',
        }),
        income({
          currencyCode: 'EUR',
          amountMinor: 10_000,
          date: '2026-03-02',
        }),
      ],
      baseCurrencyCode: 'USD',
      resolveVesRate: (currencyCode, dateKey) =>
        currencyCode === 'USD' ? 40 : dateKey === '2026-03-02' ? 44 : null,
    });

    expect(conversion.rows.map((row) => row.vesMinor)).toEqual([
      400_000, 440_000,
    ]);
    expect(conversion.totalVesMinor).toBe(840_000);
  });

  it('never counts an income whose rate is unknown', () => {
    const conversion = convertIncomesToVesMinor({
      incomes: [
        income({ currencyCode: 'USD', amountMinor: 10_000 }),
        income({
          currencyCode: 'GBP',
          amountMinor: 5_000,
          amountBaseMinor: 6_000,
        }),
      ],
      baseCurrencyCode: 'USD',
      resolveVesRate: (currencyCode) => (currencyCode === 'USD' ? 40 : null),
    });

    expect(conversion.totalVesMinor).toBe(400_000);
    expect(conversion.missingRateCount).toBe(1);
    expect(conversion.missingRateBaseMinor).toBe(6_000);
    expect(conversion.rows[1].vesMinor).toBeNull();
  });

  it('scales currencies whose minor unit is not 2 decimals', () => {
    const conversion = convertIncomesToVesMinor({
      incomes: [
        income({
          currencyCode: 'BTC',
          amountMinor: 100_000_000,
          amountBaseMinor: 4_000_000,
        }),
      ],
      baseCurrencyCode: 'USD',
      resolveVesRate: () => 40_000,
    });

    // 1 BTC × Bs 40.000,00 = Bs 40.000,00 = 4.000.000 céntimos.
    expect(conversion.totalVesMinor).toBe(4_000_000);
  });

  it('rejects amounts that are not integers in minor units', () => {
    expect(() =>
      convertIncomesToVesMinor({
        incomes: [income({ currencyCode: 'USD', amountMinor: 10.5 })],
        baseCurrencyCode: 'USD',
        resolveVesRate: () => 40,
      })
    ).toThrow();
  });

  it('reports an empty year as having no data', () => {
    const conversion = convertIncomesToVesMinor({
      incomes: [],
      baseCurrencyCode: 'USD',
      resolveVesRate: () => 40,
    });

    expect(conversion.hasData).toBe(false);
    expect(conversion.totalVesMinor).toBe(0);
  });
});

describe('buildVesRateResolver', () => {
  const rates = [
    { baseCurrency: 'USD', quoteCurrency: 'VES', rate: 40, date: '2026-01-05' },
    { baseCurrency: 'USD', quoteCurrency: 'VES', rate: 41, date: '2026-02-05' },
    {
      baseCurrency: 'EUR',
      quoteCurrency: 'USD',
      rate: 1.1,
      date: '2026-01-01',
    },
  ];

  it('uses the last rate published on or before the transaction date', () => {
    const resolve = buildVesRateResolver(rates);

    expect(resolve('USD', '2026-01-10')).toBe(40);
    expect(resolve('USD', '2026-02-05')).toBe(41);
    expect(resolve('USD', '2026-03-01')).toBe(41);
  });

  it('returns nothing when the year has no rate yet', () => {
    const resolve = buildVesRateResolver(rates);

    expect(resolve('USD', '2025-12-31')).toBeNull();
  });

  it('crosses a third currency through the USD rate', () => {
    const resolve = buildVesRateResolver(rates);

    expect(resolve('EUR', '2026-02-10')).toBeCloseTo(1.1 * 41, 10);
    expect(resolve('GBP', '2026-02-10')).toBeNull();
  });

  it('treats bolívares as a one-to-one rate', () => {
    const resolve = buildVesRateResolver(rates);

    expect(resolve('VES', '2026-02-10')).toBe(1);
  });
});

describe('ISLR settings', () => {
  it('defaults to the documented UT value and the único desgravamen', () => {
    expect(defaultIslrSettings()).toEqual({
      utValueMinor: DEFAULT_UT_VALUE_MINOR,
      deductionMode: 'unico',
      detailedDeductions: {},
      familyLoads: 0,
      excludedIncomeIds: [],
      excludedIncomeCategoryIds: [],
    });
    expect(DEFAULT_UT_VALUE_MINOR).toBe(4300);
  });

  it('repairs a stored setting the calculator could not use', () => {
    const normalized = normalizeIslrSettings({
      utValueMinor: 0,
      deductionMode: 'otro' as never,
      detailedDeductions: { educacion: -5, medicos: 100, nota: 3 } as never,
      familyLoads: -2,
      excludedIncomeIds: ['a', 'a'],
    });

    expect(normalized.utValueMinor).toBe(DEFAULT_UT_VALUE_MINOR);
    expect(normalized.deductionMode).toBe('unico');
    expect(normalized.detailedDeductions).toEqual({ medicos: 100 });
    expect(normalized.familyLoads).toBe(0);
    expect(normalized.excludedIncomeIds).toEqual(['a']);
  });

  it('falls back to the defaults when nothing was saved', () => {
    expect(normalizeIslrSettings(null)).toEqual(defaultIslrSettings());
    expect(normalizeIslrSettings(undefined)).toEqual(defaultIslrSettings());
  });

  it('keeps a stored UT value the user chose', () => {
    expect(normalizeIslrSettings({ utValueMinor: 2150 }).utValueMinor).toBe(
      2150
    );
  });
});

describe('selectIncludedIncomes', () => {
  const incomes = [
    { id: 'i1', categoryId: 'salary' },
    { id: 'i2', categoryId: 'salary' },
    { id: 'i3', categoryId: 'freelance' },
    { id: 'i4' },
  ];

  it('includes every income the user never excluded', () => {
    expect(
      selectIncludedIncomes(incomes, {
        excludedIncomeIds: [],
        excludedIncomeCategoryIds: [],
      })
    ).toHaveLength(4);
  });

  it('drops a single excluded income', () => {
    expect(
      selectIncludedIncomes(incomes, {
        excludedIncomeIds: ['i2'],
        excludedIncomeCategoryIds: [],
      }).map((row) => row.id)
    ).toEqual(['i1', 'i3', 'i4']);
  });

  it('drops every income of an excluded category', () => {
    expect(
      selectIncludedIncomes(incomes, {
        excludedIncomeIds: [],
        excludedIncomeCategoryIds: ['salary'],
      }).map((row) => row.id)
    ).toEqual(['i3', 'i4']);
  });
});
