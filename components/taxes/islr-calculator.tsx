'use client';

// ISLR calculator (#161): the annual income-tax estimate of a resident
// individual, with the user's own choices on top of the verified law rules in
// `lib/taxes/islr.ts`. This component only renders and collects choices; the
// page owns loading, conversion and persistence.

import { useMemo } from 'react';
import { Calculator, Info, Loader2 } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
  formatDisplayMoney,
  historicalMoney,
} from '@/lib/currency-display-policy';
import {
  ISLR_DETAILED_DEDUCTION_ITEMS,
  ISLR_RULES,
  type DetailedDeductionKey,
  type IncomeConversion,
  type IslrFilingVerdict,
  type IslrResult,
  type IslrSettings,
} from '@/lib/taxes/islr';
import type { Category, Transaction } from '@/types';

const UNCATEGORIZED_GROUP = '__sin_categoria__';

// The estimate cannot see the activity costs, so it never promises an
// obligation it cannot prove: 1.000 UT is a net-enrichment threshold, not a
// gross-income one.
const FILING_VERDICT_COPY: Record<IslrFilingVerdict, string> = {
  must_file:
    'Por tus ingresos brutos del año superas las 1.500 UT del artículo 80, así que debes presentar la declaración anual de rentas ante el SENIAT.',
  may_need_to_file:
    'Tus ingresos brutos están entre 1.000 y 1.500 UT. Debes declarar solo si tu enriquecimiento neto —ingresos menos los costos de tu actividad— supera 1.000 UT; con sueldos u otros ingresos sin costos suele superarlo, pero confírmalo antes de declarar.',
  not_required:
    'Con estos ingresos no superas el umbral del artículo 80, así que no estarías obligado a declarar. Si tu empleador te retuvo ISLR, declarar puede devolverte ese dinero.',
};

export interface IslrCalculatorProps {
  year: number;
  /** Every INCOME transaction of the fiscal year. */
  incomes: readonly Transaction[];
  /** Categories of kind INCOME, used for the names and the bulk toggle. */
  incomeCategories: readonly Category[];
  settings: IslrSettings;
  /** Conversion of the incomes that are actually included. */
  conversion: IncomeConversion;
  result: IslrResult;
  baseCurrencyCode: string;
  loading: boolean;
  loadError: string | null;
  /** False until the stored settings arrived: editing before would overwrite them. */
  settingsReady: boolean;
  onChange: (next: IslrSettings) => void;
}

function formatVes(minor: number): string {
  return formatDisplayMoney(historicalMoney(minor, 'VES')).text;
}

/** "43,00" / "43.00" / "43" -> 4300 minor units; null when it is not money. */
function parseMoneyInput(raw: string): number | null {
  const normalized = raw.trim().replace(/\s/g, '').replace(',', '.');
  if (normalized === '') return 0;
  if (!/^\d+(?:\.\d*)?$/.test(normalized)) return null;

  const [whole, fraction = ''] = normalized.split('.');
  const minor = Number(whole) * 100 + Number(`${fraction}00`.slice(0, 2));
  return Number.isSafeInteger(minor) ? minor : null;
}

function formatMoneyInput(minor: number): string {
  const whole = Math.trunc(minor / 100);
  const cents = (minor - whole * 100).toString().padStart(2, '0');
  return `${whole},${cents}`;
}

/**
 * A bolívar amount input that stays a string until it is committed on blur, so
 * the field never rewrites what the user is typing. An unusable value is
 * reverted instead of being silently rounded.
 */
function MoneyInput({
  label,
  hint,
  valueMinor,
  minimumMinor = 0,
  onCommit,
  disabled,
}: {
  label: string;
  hint?: string;
  valueMinor: number;
  minimumMinor?: number;
  onCommit: (minor: number) => void;
  disabled?: boolean;
}) {
  return (
    <Input
      label={label}
      hint={hint}
      inputMode="decimal"
      defaultValue={formatMoneyInput(valueMinor)}
      disabled={disabled}
      onBlur={(event) => {
        const parsed = parseMoneyInput(event.target.value);
        if (parsed === null || parsed < minimumMinor) {
          event.target.value = formatMoneyInput(valueMinor);
          return;
        }
        if (parsed === valueMinor) {
          event.target.value = formatMoneyInput(valueMinor);
          return;
        }
        onCommit(parsed);
      }}
    />
  );
}

interface IncomeGroup {
  id: string;
  name: string;
  incomes: Transaction[];
}

function groupIncomes(
  incomes: readonly Transaction[],
  categories: readonly Category[]
): IncomeGroup[] {
  const byCategory = new Map<string, Transaction[]>();
  for (const income of incomes) {
    const key = income.categoryId ?? UNCATEGORIZED_GROUP;
    const bucket = byCategory.get(key);
    if (bucket) {
      bucket.push(income);
    } else {
      byCategory.set(key, [income]);
    }
  }

  const nameOf = new Map(
    categories.map((category) => [category.id, category.name])
  );
  const groups: IncomeGroup[] = [];

  for (const category of categories) {
    const bucket = byCategory.get(category.id);
    if (bucket) {
      groups.push({ id: category.id, name: category.name, incomes: bucket });
    }
  }
  for (const [id, bucket] of byCategory) {
    if (id === UNCATEGORIZED_GROUP || nameOf.has(id)) continue;
    groups.push({ id, name: 'Otras categorías', incomes: bucket });
  }
  const uncategorized = byCategory.get(UNCATEGORIZED_GROUP);
  if (uncategorized) {
    groups.push({
      id: UNCATEGORIZED_GROUP,
      name: 'Sin categoría',
      incomes: uncategorized,
    });
  }

  return groups;
}

export function IslrCalculator({
  year,
  incomes,
  incomeCategories,
  settings,
  conversion,
  result,
  baseCurrencyCode,
  loading,
  loadError,
  settingsReady,
  onChange,
}: IslrCalculatorProps) {
  const groups = useMemo(
    () => groupIncomes(incomes, incomeCategories),
    [incomes, incomeCategories]
  );

  const excludedIds = useMemo(
    () => new Set(settings.excludedIncomeIds),
    [settings.excludedIncomeIds]
  );
  const excludedCategoryIds = useMemo(
    () => new Set(settings.excludedIncomeCategoryIds),
    [settings.excludedIncomeCategoryIds]
  );

  const toggleIncome = (incomeId: string) => {
    const next = excludedIds.has(incomeId)
      ? settings.excludedIncomeIds.filter((id) => id !== incomeId)
      : [...settings.excludedIncomeIds, incomeId];
    onChange({ ...settings, excludedIncomeIds: next });
  };

  const toggleCategory = (categoryId: string) => {
    if (categoryId === UNCATEGORIZED_GROUP) return;
    const next = excludedCategoryIds.has(categoryId)
      ? settings.excludedIncomeCategoryIds.filter((id) => id !== categoryId)
      : [...settings.excludedIncomeCategoryIds, categoryId];
    onChange({ ...settings, excludedIncomeCategoryIds: next });
  };

  const setDeduction = (key: DetailedDeductionKey, minor: number) => {
    const next = { ...settings.detailedDeductions };
    if (minor > 0) {
      next[key] = minor;
    } else {
      delete next[key];
    }
    onChange({ ...settings, detailedDeductions: next });
  };

  const hasIncomes = incomes.length > 0;
  // Nothing included, or nothing convertible: there is no calculated amount to
  // show. Rendering "0,00" here would state a tax the estimate never computed.
  const hasCalculation = conversion.hasData && conversion.totalVesMinor > 0;

  return (
    <section
      aria-labelledby="islr-heading"
      className="rounded-2xl border border-border-primary bg-background-elevated p-5 shadow-sm"
    >
      <div className="flex flex-wrap items-center gap-3">
        <div className="rounded-xl bg-sky-500/10 p-2 text-sky-500">
          <Calculator className="h-5 w-5" aria-hidden="true" />
        </div>
        <h2
          id="islr-heading"
          className="text-lg font-semibold text-text-primary"
        >
          ISLR (declaración anual)
        </h2>
        <span className="rounded-full bg-sky-500/10 px-2 py-0.5 text-xs font-medium text-sky-600">
          Estimación
        </span>
        {(loading || !settingsReady) && (
          <Loader2
            className="h-4 w-4 animate-spin text-text-muted"
            aria-hidden="true"
          />
        )}
      </div>

      <p className="mt-2 text-sm text-text-muted">
        Calculamos tu impuesto sobre la renta como persona natural residente:
        ingresos del año en bolívares, menos el desgravamen, con la Tarifa N° 1
        del artículo 50 de la Ley de ISLR y las rebajas del artículo 62.
      </p>

      {loadError && (
        <p
          role="alert"
          className="mt-4 rounded-xl border border-error-500/40 bg-error-500/10 px-4 py-3 text-sm text-error-600"
        >
          {loadError}
        </p>
      )}

      {!hasIncomes ? (
        <p className="mt-4 rounded-xl bg-background-tertiary p-4 text-sm text-text-secondary">
          {loading
            ? 'Cargando tus ingresos...'
            : `No hay ingresos registrados en ${year}. Cuando registres un ingreso, aquí verás cuánto te toca pagar de ISLR.`}
        </p>
      ) : (
        <>
          <fieldset className="mt-5" disabled={!settingsReady}>
            <legend className="text-sm font-medium text-text-primary">
              Ingresos que cuentan
            </legend>
            <p className="mt-1 text-xs text-text-muted">
              Desmarca un ingreso suelto o una categoría completa para dejarla
              fuera del cálculo. Tu elección se guarda en tu perfil.
            </p>

            <div className="mt-3 max-h-80 space-y-3 overflow-y-auto pr-1">
              {groups.map((group) => {
                const groupExcluded = excludedCategoryIds.has(group.id);
                return (
                  <div key={group.id}>
                    <div className="flex min-h-[36px] items-center gap-3">
                      <Checkbox
                        id={`islr-category-${group.id}`}
                        checked={!groupExcluded}
                        disabled={group.id === UNCATEGORIZED_GROUP}
                        onCheckedChange={() => toggleCategory(group.id)}
                      />
                      <label
                        htmlFor={`islr-category-${group.id}`}
                        className="text-sm font-semibold text-text-primary"
                      >
                        {group.name}
                      </label>
                    </div>

                    <ul className="ml-7 divide-y divide-border-primary/40">
                      {group.incomes.map((income) => {
                        const checked =
                          !groupExcluded && !excludedIds.has(income.id);
                        return (
                          <li key={income.id}>
                            <div className="flex min-h-[40px] items-center gap-3 py-1.5">
                              <Checkbox
                                id={`islr-income-${income.id}`}
                                checked={checked}
                                disabled={groupExcluded}
                                onCheckedChange={() => toggleIncome(income.id)}
                              />
                              <label
                                htmlFor={`islr-income-${income.id}`}
                                className="flex flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5"
                              >
                                <span className="text-sm text-text-primary">
                                  {income.description?.trim() ||
                                    'Ingreso sin descripción'}
                                </span>
                                <span className="text-xs text-text-muted">
                                  {income.date.slice(0, 10)}
                                </span>
                                <span className="ml-auto text-sm tabular-nums text-text-secondary">
                                  {
                                    formatDisplayMoney(
                                      historicalMoney(
                                        income.amountBaseMinor,
                                        baseCurrencyCode
                                      )
                                    ).text
                                  }
                                  {income.currencyCode !== baseCurrencyCode
                                    ? ` (${
                                        formatDisplayMoney(
                                          historicalMoney(
                                            income.amountMinor,
                                            income.currencyCode
                                          )
                                        ).text
                                      })`
                                    : ''}
                                </span>
                              </label>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                );
              })}
            </div>

            {conversion.missingRateCount > 0 && (
              <p className="mt-3 text-xs text-amber-600">
                {`${conversion.missingRateCount} ${
                  conversion.missingRateCount === 1
                    ? 'ingreso incluido no se pudo convertir'
                    : 'ingresos incluidos no se pudieron convertir'
                } a bolívares porque no hay tasa registrada para su fecha, así que no suma al cálculo.`}
              </p>
            )}
          </fieldset>

          <fieldset className="mt-6" disabled={!settingsReady}>
            <legend className="text-sm font-medium text-text-primary">
              Desgravamen
            </legend>
            <div className="mt-2 space-y-2">
              <label className="flex items-start gap-3 text-sm text-text-primary">
                <input
                  type="radio"
                  name="islr-deduction-mode"
                  className="mt-1 h-4 w-4"
                  checked={settings.deductionMode === 'unico'}
                  onChange={() =>
                    onChange({ ...settings, deductionMode: 'unico' })
                  }
                />
                <span>
                  {`Desgravamen único de ${ISLR_RULES.desgravamenUnicoUt} UT`}
                  <span className="block text-xs text-text-muted">
                    No necesitas comprobantes y sustituye a los desgravámenes
                    detallados (artículo 61).
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-3 text-sm text-text-primary">
                <input
                  type="radio"
                  name="islr-deduction-mode"
                  className="mt-1 h-4 w-4"
                  checked={settings.deductionMode === 'detallado'}
                  onChange={() =>
                    onChange({ ...settings, deductionMode: 'detallado' })
                  }
                />
                <span>
                  Desgravámenes detallados
                  <span className="block text-xs text-text-muted">
                    Educación, seguro de hospitalización, gastos médicos,
                    intereses de tu vivienda (hasta 1.000 UT) y alquiler (hasta
                    800 UT), con sus comprobantes (artículo 60).
                  </span>
                </span>
              </label>
            </div>

            {settings.deductionMode === 'detallado' && (
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                {ISLR_DETAILED_DEDUCTION_ITEMS.map((item) => (
                  <MoneyInput
                    // Remounts when the stored amount arrives or changes, so the
                    // uncontrolled field never shows a stale value.
                    key={`${item.key}-${settings.detailedDeductions[item.key] ?? 0}`}
                    label={item.label}
                    hint={
                      item.capUt === null
                        ? 'Monto del año en bolívares'
                        : `Monto del año en bolívares (tope ${item.capUt} UT)`
                    }
                    valueMinor={settings.detailedDeductions[item.key] ?? 0}
                    disabled={!settingsReady}
                    onCommit={(minor) => setDeduction(item.key, minor)}
                  />
                ))}
              </div>
            )}
          </fieldset>

          <fieldset className="mt-6" disabled={!settingsReady}>
            <legend className="text-sm font-medium text-text-primary">
              Tu situación
            </legend>
            <div className="mt-2 grid gap-4 sm:grid-cols-2">
              <div>
                <span className="mb-2 block text-sm font-medium text-foreground">
                  Cargas familiares
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    aria-label="Quitar una carga familiar"
                    className="h-10 w-10 rounded-xl border border-border-primary text-lg font-semibold text-text-primary"
                    onClick={() =>
                      onChange({
                        ...settings,
                        familyLoads: Math.max(0, settings.familyLoads - 1),
                      })
                    }
                  >
                    −
                  </button>
                  <output
                    aria-live="polite"
                    className="min-w-10 text-center text-lg font-semibold tabular-nums text-text-primary"
                  >
                    {settings.familyLoads}
                  </output>
                  <button
                    type="button"
                    aria-label="Agregar una carga familiar"
                    className="h-10 w-10 rounded-xl border border-border-primary text-lg font-semibold text-text-primary"
                    onClick={() =>
                      onChange({
                        ...settings,
                        familyLoads: settings.familyLoads + 1,
                      })
                    }
                  >
                    +
                  </button>
                </div>
                <p className="mt-1 text-xs text-text-muted">
                  Cónyuge no separado de bienes y cada ascendiente o
                  descendiente directo residente en el país. Cada carga rebaja
                  10 UT del impuesto (artículo 62).
                </p>
              </div>

              <MoneyInput
                key={`ut-${settings.utValueMinor}`}
                label="Valor de la UT en bolívares"
                hint="La ley fija los tramos en UT, no su valor. Referencia: Bs 43,00 (Providencia SNAT/2025/000048, Gaceta Oficial N° 43.140 del 02/06/2025). Confirma con tu contador qué UT corresponde a tu ejercicio."
                valueMinor={settings.utValueMinor}
                minimumMinor={1}
                disabled={!settingsReady}
                onCommit={(minor) =>
                  onChange({ ...settings, utValueMinor: minor })
                }
              />
            </div>
          </fieldset>

          <div className="mt-6 rounded-xl bg-background-tertiary p-4">
            <h3 className="text-sm font-semibold text-text-primary">
              Cómo se calcula
            </h3>
            {hasCalculation ? (
              <>
                <ol className="mt-2 space-y-2">
                  {result.steps.map((step) => (
                    <li
                      key={step.key}
                      className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm"
                    >
                      <span className="text-text-secondary">{step.label}</span>
                      <span className="flex items-baseline gap-2">
                        <span className="font-medium tabular-nums text-text-primary">
                          {step.amountVesMinor === null
                            ? '—'
                            : formatVes(step.amountVesMinor)}
                        </span>
                        {step.utText && (
                          <span className="text-xs tabular-nums text-text-muted">
                            {`${step.utText} UT`}
                          </span>
                        )}
                      </span>
                    </li>
                  ))}
                </ol>

                <p className="mt-3 border-t border-border-primary/40 pt-3 text-sm font-semibold text-text-primary">
                  {`ISLR estimado del año ${year}: ${formatVes(
                    result.impuestoAPagarVesMinor
                  )}`}
                </p>
              </>
            ) : (
              <p className="mt-2 text-sm text-text-secondary">
                {conversion.hasData
                  ? 'Ningún ingreso incluido se pudo convertir a bolívares, así que todavía no hay un monto que calcular.'
                  : 'No incluiste ningún ingreso, así que no hay nada que calcular.'}
              </p>
            )}
          </div>

          {hasCalculation && (
            <div className="mt-4 rounded-xl border border-border-primary p-4">
              <p className="flex items-start gap-2 text-sm text-text-primary">
                <Info
                  className="mt-0.5 h-4 w-4 flex-none text-text-muted"
                  aria-hidden="true"
                />
                <span>
                  {FILING_VERDICT_COPY[result.filingVerdict]}
                  <span className="mt-1 block text-xs text-text-muted">
                    {`Umbral: más de ${result.filingThresholdUt.enriquecimientoNeto} UT de enriquecimiento neto o más de ${result.filingThresholdUt.ingresosBrutos} UT de ingresos brutos.`}
                  </span>
                </span>
              </p>
            </div>
          )}

          <p className="mt-4 text-xs text-text-muted">
            Es una estimación basada en los ingresos que registras en FinTec y
            en las reglas vigentes de la Ley de ISLR; no sustituye tu
            declaración ni la asesoría de un contador.
          </p>
        </>
      )}
    </section>
  );
}
