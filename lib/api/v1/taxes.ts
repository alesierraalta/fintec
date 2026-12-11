import { ValidationError } from '@/lib/errors/validation-error';
import { fromMinorUnits } from '@/lib/money';
import { TAX_CATEGORY_NAMES, type TaxChargeSummary } from '@/lib/taxes/charges';
import { IGTF_RATE_BASIS_POINTS, IGTF_RATE_PERCENT } from '@/lib/taxes/igtf';
import {
  ISLR_RULES,
  type IslrResult,
  type IslrSettings,
  type IncomeConversion,
} from '@/lib/taxes/islr';

/**
 * `GET /api/v1/taxes/{summary,igtf,islr}` contract (#164, S8).
 *
 * The tax section answers the same three questions for an external client as
 * for the page: what the bank and the state already charged this fiscal year,
 * how much IGTF the year's foreign-currency payments cost, and how much ISLR
 * the year's income implies. Each answer carries its own basis, the rates and
 * rules it used with their source, and an estimate notice — an agent must be
 * able to see *why* a number is what it is, not only the number.
 *
 * Money is always integer minor units (plus a major-unit mirror for
 * convenience). The rules themselves live in `lib/taxes` and are never repeated
 * here.
 */

export const TAX_ESTIMATE_NOTICE =
  'Estimación: FinTec solo conoce los movimientos que registraste y no sustituye la declaración ni el criterio de un contador.';

const SUPPORTED_TAX_PARAMS = new Set(['year']);

/**
 * The upstream sources of the rules, quoted so a client can check them.
 * (Verification history: `odd/tasks/tax-section.md`, evidence L5, L9 and L10.)
 */
export const IGTF_RULE_SOURCE =
  'Ley de IGTF, artículo 24 (Gaceta Oficial Extraordinaria N° 6.687 del 25/02/2022): 3% para personas naturales y jurídicas que pagan en moneda distinta a la del curso legal o en criptoactivos. El Decreto N° 4.972 (G.O. Extraordinaria N° 6.821 del 12/07/2024) dejó ese 3% vigente y aplicó el 0% solo a los sujetos pasivos especiales.';

export const ISLR_RULE_SOURCE =
  'Ley de ISLR, artículo 50 Tarifa N° 1, artículos 60, 61, 62 y 80 (Decreto con Rango, Valor y Fuerza de Ley de Reforma Parcial, Gaceta Oficial N° 6.210 Extraordinario del 30/12/2015).';

export const ISLR_UT_SOURCE =
  'La ley fija los umbrales en UT pero no su valor en bolívares: Providencia SNAT/2025/000048, Gaceta Oficial N° 43.140 del 02/06/2025, fija Bs 43,00 por UT. Es un valor editable por el usuario.';

export const TAX_CHARGE_TYPE_RULE =
  'El tipo de cargo es la descripción del movimiento sin el detalle entre paréntesis, para que "IGTF (3% pago en divisas)" y "IGTF (cuota mensual)" cuenten como el mismo cargo.';

export const TAX_BASE_CURRENCY_RULE =
  'La moneda base del usuario: cada cargo se suma con su amount_base_minor guardado.';

export const TAX_VES_AMOUNT_RULE =
  'El total en bolívares suma solo los cargos cobrados en bolívares; un cargo en otra moneda no tiene monto en bolívares guardado y no se convierte para inventarlo.';

export const IGTF_COUNTED_PAYMENTS_RULE =
  'Se cuentan los gastos pagados desde las cuentas no en bolívares que el usuario eligió (moneda extranjera o criptoactivo), excluyendo transferencias y registros de deuda; un pago desde una cuenta en bolívares no causa IGTF.';

/**
 * Reads `?year=` (a four-digit fiscal year, January–December). Omitted, the
 * current year is used — the same default the page opens with.
 */
export function parseTaxYearQuery(searchParams: URLSearchParams): number {
  for (const name of searchParams.keys()) {
    if (!SUPPORTED_TAX_PARAMS.has(name)) {
      throw new ValidationError(`Unsupported query parameter: ${name}`, {
        field: name,
        supported: [...SUPPORTED_TAX_PARAMS],
      });
    }
  }

  const raw = searchParams.get('year');
  if (raw === null || raw.trim() === '') {
    return new Date().getFullYear();
  }

  const trimmed = raw.trim();
  if (!/^\d{4}$/.test(trimmed)) {
    throw new ValidationError('year must be a four-digit fiscal year', {
      field: 'year',
      received: trimmed,
      example: '2026',
    });
  }

  return Number(trimmed);
}

// --- Paid-by-year summary --------------------------------------------------

export interface TaxChargeTotalsContract {
  /** Sum of the VES-denominated charges, in bolívares minor units. */
  vesMinor: number;
  /** `vesMinor` in major units. */
  ves: number;
  /** Sum of every counted charge in the user's base currency, minor units. */
  baseMinor: number;
  /** `baseMinor` in major units of the base currency. */
  base: number;
  transactionCount: number;
  vesTransactionCount: number;
}

export interface TaxChargeRowContract extends TaxChargeTotalsContract {
  chargeType: string;
}

export interface TaxChargeCategoryContract {
  category: string;
  categoryId: string;
  rows: TaxChargeRowContract[];
  totals: TaxChargeTotalsContract;
}

export interface TaxSummaryContract {
  year: number;
  baseCurrencyCode: string;
  notice: string;
  hasData: boolean;
  rules: {
    categories: string[];
    chargeType: string;
    baseCurrency: string;
    vesAmount: string;
  };
  categories: TaxChargeCategoryContract[];
  totals: TaxChargeTotalsContract;
}

function toTotalsContract(
  totals: {
    vesMinor: number;
    baseMinor: number;
    transactionCount: number;
    vesTransactionCount: number;
  },
  baseCurrencyCode: string
): TaxChargeTotalsContract {
  return {
    vesMinor: totals.vesMinor,
    ves: fromMinorUnits(totals.vesMinor, 'VES'),
    baseMinor: totals.baseMinor,
    base: fromMinorUnits(totals.baseMinor, baseCurrencyCode),
    transactionCount: totals.transactionCount,
    vesTransactionCount: totals.vesTransactionCount,
  };
}

/** Builds the whole `GET /api/v1/taxes/summary` payload. */
export function toTaxSummaryContract(
  summary: TaxChargeSummary,
  baseCurrencyCode: string
): TaxSummaryContract {
  return {
    year: summary.year,
    baseCurrencyCode,
    notice: TAX_ESTIMATE_NOTICE,
    hasData: summary.hasData,
    rules: {
      categories: [...TAX_CATEGORY_NAMES],
      chargeType: TAX_CHARGE_TYPE_RULE,
      baseCurrency: TAX_BASE_CURRENCY_RULE,
      vesAmount: TAX_VES_AMOUNT_RULE,
    },
    categories: summary.categories.map((category) => ({
      category: category.category,
      categoryId: category.categoryId,
      rows: category.rows.map((row) => ({
        chargeType: row.chargeType,
        ...toTotalsContract(row, baseCurrencyCode),
      })),
      totals: toTotalsContract(category.totals, baseCurrencyCode),
    })),
    totals: toTotalsContract(summary.totals, baseCurrencyCode),
  };
}

// --- IGTF estimate ---------------------------------------------------------

export interface IgtfEstimateContract {
  year: number;
  rateBasisPoints: number;
  baseMinor: number;
  base: number;
  igtfMinor: number;
  igtf: number;
  paymentCount: number;
}

export interface IgtfContract {
  year: number;
  baseCurrencyCode: string;
  notice: string;
  hasData: boolean;
  estimate: IgtfEstimateContract;
  selection: {
    /** Non-VES account ids counted for the estimate. */
    accountIds: string[];
    /** True when the user never chose, so every non-VES account counts. */
    isDefault: boolean;
  };
  rules: {
    rateBasisPoints: number;
    ratePercent: number;
    source: string;
    countedPayments: string;
  };
}

export function toIgtfContract(input: {
  estimate: {
    year: number;
    rateBasisPoints: number;
    baseMinor: number;
    igtfMinor: number;
    paymentCount: number;
  };
  selection: { accountIds: string[]; isDefault: boolean };
  baseCurrencyCode: string;
}): IgtfContract {
  const { estimate, selection, baseCurrencyCode } = input;

  return {
    year: estimate.year,
    baseCurrencyCode,
    notice: TAX_ESTIMATE_NOTICE,
    hasData: estimate.paymentCount > 0,
    estimate: {
      year: estimate.year,
      rateBasisPoints: estimate.rateBasisPoints,
      baseMinor: estimate.baseMinor,
      base: fromMinorUnits(estimate.baseMinor, baseCurrencyCode),
      igtfMinor: estimate.igtfMinor,
      igtf: fromMinorUnits(estimate.igtfMinor, baseCurrencyCode),
      paymentCount: estimate.paymentCount,
    },
    selection: {
      accountIds: [...selection.accountIds],
      isDefault: selection.isDefault,
    },
    rules: {
      rateBasisPoints: IGTF_RATE_BASIS_POINTS,
      ratePercent: IGTF_RATE_PERCENT,
      source: IGTF_RULE_SOURCE,
      countedPayments: IGTF_COUNTED_PAYMENTS_RULE,
    },
  };
}

// --- ISLR estimate ---------------------------------------------------------

export interface IslrContract {
  year: number;
  baseCurrencyCode: string;
  notice: string;
  hasData: boolean;
  income: {
    totalVesMinor: number;
    totalVes: number;
    incomeCount: number;
    excludedIncomeCount: number;
    missingRateCount: number;
    missingRateBaseMinor: number;
    rateDataAvailable: boolean;
  };
  settings: IslrSettings;
  estimate: IslrResult;
  rules: {
    utValueMinor: number;
    utValue: number;
    source: string;
    utSource: string;
    tariff: ReadonlyArray<{
      upToUt: number | null;
      ratePercent: number;
      sustraendoUt: number;
    }>;
    desgravamenUnicoUt: number;
    rebajaPersonalUt: number;
    rebajaCargaFamiliarUt: number;
    filingThresholdUt: { enriquecimientoNeto: number; ingresosBrutos: number };
  };
}

export function toIslrContract(input: {
  year: number;
  conversion: IncomeConversion;
  excludedIncomeCount: number;
  rateDataAvailable: boolean;
  settings: IslrSettings;
  estimate: IslrResult;
  baseCurrencyCode: string;
}): IslrContract {
  const { estimate, conversion } = input;

  return {
    year: input.year,
    baseCurrencyCode: input.baseCurrencyCode,
    notice: `${TAX_ESTIMATE_NOTICE} ISLR: el cálculo aplica la Tarifa N° 1 de un individuo residente sobre los ingresos que registraste en FinTec.`,
    hasData: conversion.hasData,
    income: {
      totalVesMinor: conversion.totalVesMinor,
      totalVes: fromMinorUnits(conversion.totalVesMinor, 'VES'),
      incomeCount: conversion.rows.length,
      excludedIncomeCount: input.excludedIncomeCount,
      missingRateCount: conversion.missingRateCount,
      missingRateBaseMinor: conversion.missingRateBaseMinor,
      rateDataAvailable: input.rateDataAvailable,
    },
    settings: input.settings,
    estimate,
    rules: {
      utValueMinor: estimate.utValueMinor,
      utValue: fromMinorUnits(estimate.utValueMinor, 'VES'),
      source: ISLR_RULE_SOURCE,
      utSource: ISLR_UT_SOURCE,
      tariff: ISLR_RULES.tariff,
      desgravamenUnicoUt: ISLR_RULES.desgravamenUnicoUt,
      rebajaPersonalUt: ISLR_RULES.rebajaPersonalUt,
      rebajaCargaFamiliarUt: ISLR_RULES.rebajaCargaFamiliarUt,
      filingThresholdUt: estimate.filingThresholdUt,
    },
  };
}
