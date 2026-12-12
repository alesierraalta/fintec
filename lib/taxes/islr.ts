// ISLR (Impuesto sobre la Renta) annual estimate for a resident individual.
//
// One question: "cuánto me toca pagar de ISLR por el año?" answered from the
// income the user recorded in FinTec, converted to bolívares, minus the
// desgravamen, the Tarifa N° 1 of the law, and the personal/family rebates.
//
// It is an estimate: FinTec knows the income the user records, not every cost,
// withholding or fiscal adjustment behind a real declaration.
//
// All money stays in integer minor units. Amounts in UT never become floats:
// the tariff is applied in bolívares minor units, where the UT value cancels
// (rate × base − sustraendo × UT), so the only rounding is the final half-up
// division by 100.

import { getCurrencyDecimals } from '@/lib/money';

/**
 * Verified rules, from the primary text of the Ley de Impuesto sobre la Renta
 * (Decreto con Rango, Valor y Fuerza de Ley de Reforma Parcial, Gaceta Oficial
 * N° 6.210 Extraordinario del 30/12/2015):
 *
 * - `tariff`: Art. 50, Tarifa N° 1, for resident individuals. The law states
 *   the marginal fractions; the `sustraendoUt` of each row is the algebraically
 *   equivalent `rate × base − sustraendo` form used by the SENIAT forms
 *   (sustraendo = rate × lowerBound / 100 − tax at lowerBound), so both agree
 *   exactly at every boundary (pinned by tests).
 *     hasta 1.000,00 UT          6,00%
 *     1.000,00 – 1.500,00 UT     9,00%
 *     1.500,00 – 2.000,00 UT    12,00%
 *     2.000,00 – 2.500,00 UT    16,00%
 *     2.500,00 – 3.000,00 UT    20,00%
 *     3.000,00 – 4.000,00 UT    24,00%
 *     4.000,00 – 6.000,00 UT    29,00%
 *     más de 6.000,00 UT        34,00%
 * - `desgravamenUnicoUt`: Art. 61 — 774 UT, alternative to the itemised
 *   desgravámenes of Art. 60.
 * - `maxInteresesViviendaUt` / `maxAlquilerViviendaUt`: Art. 60.4 — interest on
 *   the main home is deductible up to 1.000 UT, rent up to 800 UT.
 * - `rebajaPersonalUt` / `rebajaCargaFamiliarUt`: Art. 62 — 10 UT for the
 *   taxpayer and 10 UT for each family load (spouse, resident ascendant or
 *   descendant).
 * - `declaracionEnriquecimientoNetoUt` / `declaracionIngresosBrutosUt`: Art. 80
 *   — resident individuals must file when their annual net enrichment exceeds
 *   1.000 UT or their gross income exceeds 1.500 UT.
 *
 * Not fixed by the law and therefore editable by the user: the value of the UT
 * (`utValueMinor`). The law expresses every threshold in UT; the bolívar value
 * of the UT is set each year by a SENIAT providencia (the current one,
 * Providencia SNAT/2025/000048, Gaceta Oficial N° 43.140 del 02/06/2025, fixes
 * Bs 43,00). The law does not state which year's UT a return must use, so the
 * value is a user setting with a documented default, never a hidden constant.
 */
export const ISLR_RULES = {
  tariff: [
    { upToUt: 1000, ratePercent: 6, sustraendoUt: 0 },
    { upToUt: 1500, ratePercent: 9, sustraendoUt: 30 },
    { upToUt: 2000, ratePercent: 12, sustraendoUt: 75 },
    { upToUt: 2500, ratePercent: 16, sustraendoUt: 155 },
    { upToUt: 3000, ratePercent: 20, sustraendoUt: 255 },
    { upToUt: 4000, ratePercent: 24, sustraendoUt: 375 },
    { upToUt: 6000, ratePercent: 29, sustraendoUt: 575 },
    { upToUt: null, ratePercent: 34, sustraendoUt: 875 },
  ],
  desgravamenUnicoUt: 774,
  rebajaPersonalUt: 10,
  rebajaCargaFamiliarUt: 10,
  maxInteresesViviendaUt: 1000,
  maxAlquilerViviendaUt: 800,
  declaracionEnriquecimientoNetoUt: 1000,
  declaracionIngresosBrutosUt: 1500,
} as const;

/**
 * Default UT value in bolívar minor units: Bs 43,00 = 4300 céntimos.
 * Providencia SNAT/2025/000048, Gaceta Oficial N° 43.140 del 02/06/2025.
 * The page lets the user change it (see `ISLR_RULES` above for why).
 */
export const DEFAULT_UT_VALUE_MINOR = 4300;

export interface IslrTariffBracket {
  /** Upper bound of the tariff fraction, in UT; null on the open top bracket. */
  upToUt: number | null;
  ratePercent: number;
  sustraendoUt: number;
}

export type IslrDeductionMode = 'unico' | 'detallado';

/**
 * The itemised desgravámenes of Art. 60. Items with a `capUt` are capped at
 * that many UT per year; `capUt: null` means the law sets no ceiling.
 */
export const ISLR_DETAILED_DEDUCTION_ITEMS = [
  { key: 'educacion', label: 'Educación', capUt: null },
  {
    key: 'seguro_hcm',
    label: 'Seguro de hospitalización, cirugía y maternidad',
    capUt: null,
  },
  {
    key: 'medicos',
    label: 'Médicos, odontólogos y hospitalización',
    capUt: null,
  },
  {
    key: 'intereses_vivienda',
    label: 'Intereses del crédito de tu vivienda principal',
    capUt: 1000,
  },
  {
    key: 'alquiler_vivienda',
    label: 'Alquiler de tu vivienda principal',
    capUt: 800,
  },
] as const;

export type DetailedDeductionKey =
  (typeof ISLR_DETAILED_DEDUCTION_ITEMS)[number]['key'];

/** Desgravámenes detallados, as integer VES minor units per item. */
export type DetailedDeductions = Partial<Record<DetailedDeductionKey, number>>;

export interface AppliedDeduction {
  key: DetailedDeductionKey;
  label: string;
  inputVesMinor: number;
  appliedVesMinor: number;
  capUt: number | null;
  capped: boolean;
}

export interface IslrBreakdownStep {
  key:
    | 'ingresos'
    | 'desgravamen'
    | 'renta-gravable'
    | 'tarifa'
    | 'rebajas'
    | 'impuesto';
  label: string;
  /** Money in VES minor units, or null when the step is not a money amount. */
  amountVesMinor: number | null;
  /** Exact UT expression of the step when it has one. */
  utText?: string;
  note?: string;
}

/** Art. 80 outcome. Only `must_file` is proven by the data FinTec has. */
export type IslrFilingVerdict =
  'must_file' | 'may_need_to_file' | 'not_required';

export interface IslrResult {
  hasIncome: boolean;
  utValueMinor: number;
  incomeVesMinor: number;
  deductionMode: IslrDeductionMode;
  deductionVesMinor: number;
  appliedDeductions: AppliedDeduction[];
  rentaGravableVesMinor: number;
  rentaGravableUtText: string;
  bracket: IslrTariffBracket;
  impuestoCausadoVesMinor: number;
  rebajasUt: number;
  rebajasVesMinor: number;
  impuestoAPagarVesMinor: number;
  filingVerdict: IslrFilingVerdict;
  filingThresholdUt: { enriquecimientoNeto: number; ingresosBrutos: number };
  steps: IslrBreakdownStep[];
}

// BigInt literals (`1n`) are unavailable below an ES2020 target, which this
// project does not use, so the constants are built with the `BigInt` function.
const BIG_ZERO = BigInt(0);
const BIG_TWO = BigInt(2);
const BIG_TEN = BigInt(10);
const HUNDRED = BigInt(100);
const RATE_SCALE = BigInt(1_000_000);

function assertIntegerMinor(value: number, name: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} must be an integer in minor units`);
  }
}

function toSafeMinor(value: bigint, name: string): number {
  const asNumber = Number(value);
  if (!Number.isSafeInteger(asNumber)) {
    throw new Error(`${name} exceeds safe integer minor units`);
  }
  return asNumber;
}

/** Integer division rounding half away from zero, without floats. */
function divideHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= BIG_ZERO) {
    throw new Error('denominator must be a positive integer');
  }
  const negative = numerator < BIG_ZERO;
  const value = negative ? -numerator : numerator;
  const rounded = (value * BIG_TWO + denominator) / (denominator * BIG_TWO);
  return negative ? -rounded : rounded;
}

/**
 * Render an amount of bolívar minor units as an exact decimal amount of UT.
 * `formatUtAmount(296_671_800, 4300)` -> `68.993,4419`.
 */
export function formatUtAmount(
  vesMinor: number,
  utValueMinor: number,
  decimals = 4
): string {
  assertIntegerMinor(vesMinor, 'vesMinor');
  assertIntegerMinor(utValueMinor, 'utValueMinor');
  if (utValueMinor <= 0) {
    throw new Error('utValueMinor must be positive');
  }

  const factor = BIG_TEN ** BigInt(decimals);
  const scaled = divideHalfUp(BigInt(vesMinor) * factor, BigInt(utValueMinor));
  const negative = scaled < BIG_ZERO;
  const absolute = negative ? -scaled : scaled;
  const integerPart = (absolute / factor)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const fraction = (absolute % factor).toString().padStart(decimals, '0');

  return `${negative ? '-' : ''}${integerPart},${fraction}`;
}

/** The Tarifa N° 1 fraction a taxable amount in UT falls into. */
export function bracketFor(
  rentaGravableVesMinor: number,
  utValueMinor: number
): IslrTariffBracket {
  for (const bracket of ISLR_RULES.tariff) {
    if (bracket.upToUt === null) return bracket;
    // Compare in bolívar minor units so no UT division is ever needed here.
    if (rentaGravableVesMinor <= bracket.upToUt * utValueMinor) return bracket;
  }
  return ISLR_RULES.tariff[ISLR_RULES.tariff.length - 1];
}

function applyDetailedDeductions(
  detailed: DetailedDeductions | undefined,
  utValueMinor: number
): { applied: AppliedDeduction[]; totalVesMinor: number } {
  const applied: AppliedDeduction[] = [];
  let totalVesMinor = 0;

  for (const item of ISLR_DETAILED_DEDUCTION_ITEMS) {
    const inputVesMinor = detailed?.[item.key] ?? 0;
    assertIntegerMinor(inputVesMinor, `detailedDeductions.${item.key}`);
    if (inputVesMinor < 0) {
      throw new Error(`detailedDeductions.${item.key} must not be negative`);
    }
    if (inputVesMinor === 0) continue;

    const capVesMinor = item.capUt === null ? null : item.capUt * utValueMinor;
    const appliedVesMinor =
      capVesMinor === null
        ? inputVesMinor
        : Math.min(inputVesMinor, capVesMinor);

    applied.push({
      key: item.key,
      label: item.label,
      inputVesMinor,
      appliedVesMinor,
      capUt: item.capUt,
      capped: appliedVesMinor < inputVesMinor,
    });
    totalVesMinor += appliedVesMinor;
  }

  return { applied, totalVesMinor };
}

// --- Persisted settings ----------------------------------------------------

/**
 * The ISLR choices that survive a reload. Amounts are integer VES minor units;
 * the UT value and the thresholds are never floats.
 */
export interface IslrSettings {
  utValueMinor: number;
  deductionMode: IslrDeductionMode;
  detailedDeductions: DetailedDeductions;
  familyLoads: number;
  excludedIncomeIds: string[];
  excludedIncomeCategoryIds: string[];
}

export function defaultIslrSettings(): IslrSettings {
  return {
    utValueMinor: DEFAULT_UT_VALUE_MINOR,
    deductionMode: 'unico',
    detailedDeductions: {},
    familyLoads: 0,
    excludedIncomeIds: [],
    excludedIncomeCategoryIds: [],
  };
}

function normalizeIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string' && entry && !ids.includes(entry)) {
      ids.push(entry);
    }
  }
  return ids;
}

/**
 * Turn whatever is stored into settings the calculator can use. A value the
 * engine could not compute with (a zero UT, a negative load, an unknown
 * deduction key) falls back to its default instead of silently skewing the
 * estimate.
 */
export function normalizeIslrSettings(
  value: Partial<IslrSettings> | null | undefined
): IslrSettings {
  const defaults = defaultIslrSettings();
  if (!value) return defaults;

  const utValueMinor =
    Number.isSafeInteger(value.utValueMinor) && (value.utValueMinor ?? 0) > 0
      ? (value.utValueMinor as number)
      : defaults.utValueMinor;

  const familyLoads =
    Number.isInteger(value.familyLoads) && (value.familyLoads ?? 0) > 0
      ? (value.familyLoads as number)
      : 0;

  const detailedDeductions: DetailedDeductions = {};
  const storedDeductions = value.detailedDeductions;
  if (storedDeductions && typeof storedDeductions === 'object') {
    for (const item of ISLR_DETAILED_DEDUCTION_ITEMS) {
      const amount = (storedDeductions as Record<string, unknown>)[item.key];
      if (Number.isSafeInteger(amount) && (amount as number) > 0) {
        detailedDeductions[item.key] = amount as number;
      }
    }
  }

  return {
    utValueMinor,
    deductionMode:
      value.deductionMode === 'detallado' || value.deductionMode === 'unico'
        ? value.deductionMode
        : defaults.deductionMode,
    detailedDeductions,
    familyLoads,
    excludedIncomeIds: normalizeIdList(value.excludedIncomeIds),
    excludedIncomeCategoryIds: normalizeIdList(value.excludedIncomeCategoryIds),
  };
}

/**
 * The incomes that count for the estimate: the user can leave out a single
 * income or a whole category, and both choices are ANDed (an income survives
 * only when neither it nor its category was excluded).
 */
export function selectIncludedIncomes<
  T extends { id: string; categoryId?: string | null },
>(
  incomes: readonly T[],
  excluded: {
    excludedIncomeIds: readonly string[];
    excludedIncomeCategoryIds: readonly string[];
  }
): T[] {
  const excludedIds = new Set(excluded.excludedIncomeIds);
  const excludedCategoryIds = new Set(excluded.excludedIncomeCategoryIds);

  return incomes.filter((income) => {
    if (excludedIds.has(income.id)) return false;
    if (income.categoryId && excludedCategoryIds.has(income.categoryId)) {
      return false;
    }
    return true;
  });
}

/** Art. 80 verdict from the gross income, which is all FinTec knows. */
function filingVerdictFor(
  incomeVesMinor: number,
  utValueMinor: number
): IslrFilingVerdict {
  if (incomeVesMinor > ISLR_RULES.declaracionIngresosBrutosUt * utValueMinor) {
    return 'must_file';
  }
  const exceedsNet =
    incomeVesMinor > ISLR_RULES.declaracionEnriquecimientoNetoUt * utValueMinor;
  return exceedsNet ? 'may_need_to_file' : 'not_required';
}

export function calculateIslr(input: {
  incomeVesMinor: number;
  utValueMinor: number;
  deductionMode: IslrDeductionMode;
  detailedDeductions?: DetailedDeductions;
  familyLoads?: number;
}): IslrResult {
  assertIntegerMinor(input.incomeVesMinor, 'incomeVesMinor');
  assertIntegerMinor(input.utValueMinor, 'utValueMinor');
  if (input.utValueMinor <= 0) {
    throw new Error('utValueMinor must be a positive integer in minor units');
  }

  const familyLoads = input.familyLoads ?? 0;
  if (!Number.isInteger(familyLoads) || familyLoads < 0) {
    throw new Error('familyLoads must be a non-negative integer');
  }

  const incomeVesMinor = input.incomeVesMinor;

  let deductionVesMinor: number;
  let appliedDeductions: AppliedDeduction[] = [];
  if (input.deductionMode === 'unico') {
    deductionVesMinor = ISLR_RULES.desgravamenUnicoUt * input.utValueMinor;
  } else {
    const detailed = applyDetailedDeductions(
      input.detailedDeductions,
      input.utValueMinor
    );
    appliedDeductions = detailed.applied;
    deductionVesMinor = detailed.totalVesMinor;
  }

  const rentaGravableVesMinor = Math.max(0, incomeVesMinor - deductionVesMinor);
  const bracket = bracketFor(rentaGravableVesMinor, input.utValueMinor);

  // rate × base − sustraendo × UT, computed in bolívar minor units so the UT
  // value cancels and nothing is ever divided as a float.
  const taxNumerator =
    BigInt(rentaGravableVesMinor) * BigInt(bracket.ratePercent) -
    BigInt(bracket.sustraendoUt) * BigInt(input.utValueMinor) * HUNDRED;
  const impuestoCausadoVesMinor = Math.max(
    0,
    toSafeMinor(divideHalfUp(taxNumerator, HUNDRED), 'impuestoCausadoVesMinor')
  );

  const rebajasUt =
    ISLR_RULES.rebajaPersonalUt +
    ISLR_RULES.rebajaCargaFamiliarUt * familyLoads;
  const rebajasVesMinor = rebajasUt * input.utValueMinor;
  const impuestoAPagarVesMinor = Math.max(
    0,
    impuestoCausadoVesMinor - rebajasVesMinor
  );

  // Art. 80: filing is due above 1.000 UT of net enrichment or 1.500 UT of
  // gross income. FinTec knows only the gross income, so only a gross income
  // above 1.500 UT proves the obligation; between 1.000 and 1.500 UT it depends
  // on the net enrichment, which this estimate cannot know.
  const filingThresholdUt = {
    enriquecimientoNeto: ISLR_RULES.declaracionEnriquecimientoNetoUt,
    ingresosBrutos: ISLR_RULES.declaracionIngresosBrutosUt,
  };
  const filingVerdict = filingVerdictFor(incomeVesMinor, input.utValueMinor);

  const rentaGravableUtText = formatUtAmount(
    rentaGravableVesMinor,
    input.utValueMinor
  );
  const deductionUtText = formatUtAmount(deductionVesMinor, input.utValueMinor);

  const sustraendoNote =
    bracket.sustraendoUt > 0
      ? `Tarifa N° 1: ${bracket.ratePercent}% de la renta gravable menos ${bracket.sustraendoUt} UT`
      : `Tarifa N° 1: ${bracket.ratePercent}% de la renta gravable`;

  const steps: IslrBreakdownStep[] = [
    {
      key: 'ingresos',
      label: 'Ingresos del año convertidos a bolívares',
      amountVesMinor: incomeVesMinor,
      utText: formatUtAmount(incomeVesMinor, input.utValueMinor),
    },
    {
      key: 'desgravamen',
      label:
        input.deductionMode === 'unico'
          ? `Desgravamen único (${ISLR_RULES.desgravamenUnicoUt} UT)`
          : 'Desgravámenes detallados',
      amountVesMinor: deductionVesMinor,
      utText: deductionUtText,
    },
    {
      key: 'renta-gravable',
      label: 'Renta gravable',
      amountVesMinor: rentaGravableVesMinor,
      utText: rentaGravableUtText,
    },
    {
      key: 'tarifa',
      label: sustraendoNote,
      amountVesMinor: impuestoCausadoVesMinor,
      utText: formatUtAmount(impuestoCausadoVesMinor, input.utValueMinor),
    },
    {
      key: 'rebajas',
      label: `Rebajas (${ISLR_RULES.rebajaPersonalUt} UT por ti${
        familyLoads > 0
          ? ` + ${ISLR_RULES.rebajaCargaFamiliarUt} UT × ${familyLoads} carga${familyLoads === 1 ? '' : 's'}`
          : ''
      })`,
      amountVesMinor: rebajasVesMinor,
      utText: formatUtAmount(rebajasVesMinor, input.utValueMinor),
    },
    {
      key: 'impuesto',
      label: 'ISLR estimado a pagar',
      amountVesMinor: impuestoAPagarVesMinor,
      utText: formatUtAmount(impuestoAPagarVesMinor, input.utValueMinor),
    },
  ];

  return {
    hasIncome: incomeVesMinor > 0,
    utValueMinor: input.utValueMinor,
    incomeVesMinor,
    deductionMode: input.deductionMode,
    deductionVesMinor,
    appliedDeductions,
    rentaGravableVesMinor,
    rentaGravableUtText,
    bracket,
    impuestoCausadoVesMinor,
    rebajasUt,
    rebajasVesMinor,
    impuestoAPagarVesMinor,
    filingVerdict,
    filingThresholdUt,
    steps,
  };
}

// --- Income conversion -----------------------------------------------------

/** Structural subset of an INCOME transaction needed to convert it to VES. */
export interface IslrIncomeLike {
  currencyCode: string;
  /** Amount in the transaction's own currency, minor units. */
  amountMinor: number;
  /** Amount in the user's base currency, minor units. */
  amountBaseMinor: number;
  /** ISO date (or date-time) of the transaction. */
  date: string;
}

/**
 * Bolívar value of one unit of `currencyCode` on `dateKey`, or null when no
 * rate is known. Returning null is how a missing rate reaches the caller.
 */
export type VesRateResolver = (
  currencyCode: string,
  dateKey: string
) => number | null;

export interface ConvertedIncome {
  currencyCode: string;
  date: string;
  /** VES minor units, or null when the rate is unknown. */
  vesMinor: number | null;
}

export interface IncomeConversion {
  totalVesMinor: number;
  rows: ConvertedIncome[];
  missingRateCount: number;
  /** Incomes that could not be converted, summed in the base currency. */
  missingRateBaseMinor: number;
  hasData: boolean;
}

export interface ExchangeRateLike {
  baseCurrency: string;
  quoteCurrency: string;
  rate: number;
  date: string;
}

function dateKeyOf(date: string): string {
  return date.slice(0, 10);
}

/**
 * Bolívar value of one minor unit of `currencyCode`, from a rate published as
 * "quote per base" (Bs per USD, for example). Kept integer: the rate is scaled
 * to 6 decimals once and everything else is BigInt.
 */
function convertWithRate(
  amountMinor: number,
  currencyCode: string,
  rate: number
): number {
  const rateScaled = BigInt(Math.round(rate * Number(RATE_SCALE)));
  const sourceDecimals = BigInt(getCurrencyDecimals(currencyCode));
  const numerator = BigInt(amountMinor) * rateScaled * HUNDRED;
  const denominator = RATE_SCALE * BIG_TEN ** sourceDecimals;
  return toSafeMinor(
    divideHalfUp(numerator, denominator),
    'convertedIncomeVesMinor'
  );
}

/**
 * Convert the year's incomes to bolívares.
 *
 * 1. A VES row is already in bolívares: its stored `amountMinor` is VES.
 * 2. When the user's base currency is VES, a foreign row's `amountBaseMinor`
 *    is already the bolívar amount.
 * 3. Otherwise the row was stored with `exchangeRate = 1` and
 *    `amountBaseMinor` in the base currency, so no bolívar rate is stored on
 *    it at all. That income is converted with the app's own rate for its
 *    currency and date, supplied by `resolveVesRate`.
 * 4. An income with no known rate is never counted as zero: it is reported in
 *    `missingRateCount` / `missingRateBaseMinor` and excluded from the total.
 */
export function convertIncomesToVesMinor(input: {
  incomes: readonly IslrIncomeLike[];
  baseCurrencyCode: string;
  resolveVesRate: VesRateResolver;
}): IncomeConversion {
  const rows: ConvertedIncome[] = [];
  let totalVesMinor = 0;
  let missingRateCount = 0;
  let missingRateBaseMinor = 0;

  for (const item of input.incomes) {
    assertIntegerMinor(item.amountMinor, 'amountMinor');
    assertIntegerMinor(item.amountBaseMinor, 'amountBaseMinor');

    const dateKey = dateKeyOf(item.date);
    let vesMinor: number | null = null;

    if (item.currencyCode === 'VES') {
      vesMinor = item.amountMinor;
    } else if (input.baseCurrencyCode === 'VES') {
      vesMinor = item.amountBaseMinor;
    } else {
      const rate = input.resolveVesRate(item.currencyCode, dateKey);
      if (rate !== null && Number.isFinite(rate) && rate > 0) {
        vesMinor = convertWithRate(item.amountMinor, item.currencyCode, rate);
      }
    }

    if (vesMinor === null) {
      missingRateCount += 1;
      missingRateBaseMinor += item.amountBaseMinor;
    } else {
      totalVesMinor += vesMinor;
    }

    rows.push({
      currencyCode: item.currencyCode,
      date: item.date,
      vesMinor,
    });
  }

  return {
    totalVesMinor,
    rows,
    missingRateCount,
    missingRateBaseMinor,
    hasData: input.incomes.length > 0,
  };
}

/**
 * Build the VES rate resolver from the rates the app already stores.
 * A transaction uses the last rate published on or before its date — never a
 * later one, which would apply a rate the transaction could not have used.
 * A currency with no direct bolívar rate is crossed through the USD rate; with
 * no cross rate either, the rate stays unknown.
 */
export function buildVesRateResolver(
  rates: readonly ExchangeRateLike[]
): VesRateResolver {
  const byPair = new Map<string, Array<{ date: string; rate: number }>>();

  for (const entry of rates) {
    if (!Number.isFinite(entry.rate) || entry.rate <= 0) continue;
    const key = `${entry.baseCurrency}|${entry.quoteCurrency}`;
    const series = byPair.get(key);
    const point = { date: dateKeyOf(entry.date), rate: entry.rate };
    if (series) {
      series.push(point);
    } else {
      byPair.set(key, [point]);
    }
  }

  for (const series of byPair.values()) {
    series.sort((a, b) => a.date.localeCompare(b.date));
  }

  const rateOnOrBefore = (key: string, dateKey: string): number | null => {
    const series = byPair.get(key);
    if (!series) return null;

    let found: number | null = null;
    for (const point of series) {
      if (point.date > dateKey) break;
      found = point.rate;
    }
    return found;
  };

  return (currencyCode, dateKey) => {
    if (currencyCode === 'VES') return 1;

    const direct = rateOnOrBefore(`${currencyCode}|VES`, dateKey);
    if (direct !== null) return direct;

    const toUsd = rateOnOrBefore(`${currencyCode}|USD`, dateKey);
    const usdToVes = rateOnOrBefore('USD|VES', dateKey);
    if (toUsd !== null && usdToVes !== null) return toUsd * usdToVes;

    return null;
  };
}
