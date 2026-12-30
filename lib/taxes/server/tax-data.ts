// Server-side loading for the tax section's external API (#164, S8).
//
// The three `/api/v1/taxes/*` reads need the same data the «Impuestos» page
// loads in the browser, but through the repository layer with an explicit
// `user_id` (route A): the service role bypasses RLS, so ownership is enforced
// by passing the token's identity down, never by a browser session.
//
// Nothing about the taxes themselves lives here: the totals, the IGTF rate and
// the ISLR tariff come from the pure functions in `lib/taxes`.

import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppRepository } from '@/repositories/contracts';
import {
  TransactionType,
  type ExchangeRate,
  type Transaction,
  type TransactionFilters,
} from '@/types';
import {
  findTaxCategories,
  fiscalYearRange,
  summarizeTaxCharges,
  type TaxChargeSummary,
} from '../charges';
import {
  estimateIgtf,
  resolveIgtfAccountSelection,
  type IgtfAccountSelection,
  type IgtfEstimate,
} from '../igtf';
import {
  buildVesRateResolver,
  calculateIslr,
  convertIncomesToVesMinor,
  selectIncludedIncomes,
  type IncomeConversion,
  type IslrResult,
  type IslrSettings,
} from '../islr';
import { fetchTaxSettingsForUser } from './tax-settings';

/** PostgREST caps a response at `max_rows` (1000 in supabase/config.toml). */
const PAGE_SIZE = 1000;

/** The base currency the app falls back to when the profile has none. */
export const DEFAULT_BASE_CURRENCY_CODE = 'USD';

export interface TaxServerContext {
  repository: AppRepository;
  supabase: SupabaseClient;
  /** The token owner. Every read below is scoped to this id. */
  userId: string;
}

/**
 * Every row of a filtered query. A fixed page cap would silently drop rows and
 * understate a yearly total, so the loop stops only when the server says there
 * is nothing left (a short page) or its exact total was reached.
 */
export async function fetchAllTransactions(
  repository: AppRepository,
  filters: TransactionFilters
): Promise<Transaction[]> {
  const rows: Transaction[] = [];

  for (let page = 1; ; page += 1) {
    const result = await repository.transactions.findByFilters(filters, {
      page,
      limit: PAGE_SIZE,
      sortBy: 'date',
      sortOrder: 'desc',
    });

    rows.push(...result.data);
    if (result.data.length < PAGE_SIZE) return rows;
    if (rows.length >= result.total) return rows;
  }
}

/**
 * The owner's base currency (`users.base_currency`). USD is the default only
 * when the profile was read and stores no usable code; a failed read is an
 * error, never a silent dollar label for a VES or EUR user.
 */
export async function loadBaseCurrencyCode(
  supabase: SupabaseClient,
  userId: string
): Promise<string> {
  const { data, error } = await supabase
    .from('users')
    .select('base_currency')
    .eq('id', userId)
    .single();

  if (error) {
    throw new Error(`Could not load the base currency: ${error.message}`);
  }

  const code = (data as { base_currency?: string | null } | null)
    ?.base_currency;
  return typeof code === 'string' && code.trim()
    ? code.trim().toUpperCase()
    : DEFAULT_BASE_CURRENCY_CODE;
}

export interface TaxSummaryData {
  baseCurrencyCode: string;
  summary: TaxChargeSummary;
}

/** The fiscal year's charges in the two tax categories, grouped and totalled. */
export async function loadTaxSummary(
  context: TaxServerContext,
  year: number
): Promise<TaxSummaryData> {
  const [baseCurrencyCode, categories] = await Promise.all([
    loadBaseCurrencyCode(context.supabase, context.userId),
    context.repository.categories.findAll(),
  ]);

  const matches = findTaxCategories(categories);
  const transactions =
    matches.length === 0
      ? []
      : await fetchAllTransactions(context.repository, {
          types: [TransactionType.EXPENSE],
          categoryIds: matches.map((match) => match.categoryId),
        });

  return {
    baseCurrencyCode,
    summary: summarizeTaxCharges({ transactions, matches, year }),
  };
}

export interface IgtfData {
  baseCurrencyCode: string;
  estimate: IgtfEstimate;
  selection: IgtfAccountSelection;
}

/** The year's IGTF estimate over the non-VES accounts the user chose. */
export async function loadIgtfEstimate(
  context: TaxServerContext,
  year: number
): Promise<IgtfData> {
  const [baseCurrencyCode, accounts, settings] = await Promise.all([
    loadBaseCurrencyCode(context.supabase, context.userId),
    context.repository.accounts.findAll(),
    fetchTaxSettingsForUser(context.supabase, context.userId),
  ]);

  const selection = resolveIgtfAccountSelection({
    accounts,
    savedAccountIds: settings.igtfAccountIds,
  });
  const foreignAccountIds = accounts
    .filter((account) => account.currencyCode !== 'VES')
    .map((account) => account.id);

  const transactions =
    foreignAccountIds.length === 0
      ? []
      : await fetchAllTransactions(context.repository, {
          types: [TransactionType.EXPENSE],
          accountIds: foreignAccountIds,
          ...fiscalYearRange(year),
        });

  return {
    baseCurrencyCode,
    selection,
    estimate: estimateIgtf({
      transactions,
      accounts,
      selectedAccountIds: selection.accountIds,
      year,
    }),
  };
}

export interface IslrData {
  baseCurrencyCode: string;
  estimate: IslrResult;
  conversion: IncomeConversion;
  settings: IslrSettings;
  excludedIncomeCount: number;
  /** False when the year's exchange rates could not be read. */
  rateDataAvailable: boolean;
}

/**
 * The year's ISLR estimate. The incomes the user excluded are left out, and an
 * income whose rate is unknown is disclosed and excluded instead of being
 * counted as zero (S7: never an invented 0,00).
 */
export async function loadIslrEstimate(
  context: TaxServerContext,
  year: number
): Promise<IslrData> {
  const range = fiscalYearRange(year);

  const [baseCurrencyCode, serverSettings, incomes] = await Promise.all([
    loadBaseCurrencyCode(context.supabase, context.userId),
    fetchTaxSettingsForUser(context.supabase, context.userId),
    fetchAllTransactions(context.repository, {
      types: [TransactionType.INCOME],
      ...range,
    }),
  ]);
  const settings = serverSettings.islr;

  // The conversion takes the last rate published on or before each income
  // date, so a January income needs the rates published before the fiscal year
  // started; the year's own range would leave it without one.
  const rateRead = await context.repository.exchangeRates
    .findByDateRange(`${year - 1}-12-01`, range.dateTo)
    .then((rows) => ({ rows, ok: true }))
    .catch(() => ({ rows: [] as ExchangeRate[], ok: false }));

  // The repository already filters by type; re-checking keeps a stored row that
  // claims another type from being counted as income.
  const yearIncomes = incomes.filter(
    (row) => row.type === TransactionType.INCOME
  );
  const selectedIncomes = selectIncludedIncomes(yearIncomes, settings);

  const conversion = convertIncomesToVesMinor({
    incomes: selectedIncomes,
    baseCurrencyCode,
    resolveVesRate: buildVesRateResolver(rateRead.rows),
  });

  return {
    baseCurrencyCode,
    settings,
    conversion,
    excludedIncomeCount: yearIncomes.length - selectedIncomes.length,
    rateDataAvailable: rateRead.ok,
    estimate: calculateIslr({
      incomeVesMinor: conversion.totalVesMinor,
      utValueMinor: settings.utValueMinor,
      deductionMode: settings.deductionMode,
      detailedDeductions: settings.detailedDeductions,
      familyLoads: settings.familyLoads,
    }),
  };
}
