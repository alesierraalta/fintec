'use client';

// «Impuestos» page (#160): what the bank and the state already charged this
// fiscal year, plus an IGTF estimate. All money comes from stored minor units;
// every number rendered here is a sum or a rate applied to that sum.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Percent, Receipt } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/hooks/use-auth';
import { useRepository } from '@/providers/repository-provider';
import type { AppRepository } from '@/repositories/contracts';
import {
  CategoryKind,
  TransactionType,
  type Account,
  type Category,
  type ExchangeRate,
  type Transaction,
  type TransactionFilters,
} from '@/types';
import { EmptyState } from '@/components/ui/empty-state';
import { Checkbox } from '@/components/ui/checkbox';
import {
  formatDisplayMoney,
  historicalMoney,
  unavailableMoney,
} from '@/lib/currency-display-policy';
import {
  TAX_CATEGORY_NAMES,
  findTaxCategories,
  fiscalYearRange,
  listFiscalYearsWithCharges,
  summarizeTaxCharges,
  type TaxCategoryMatch,
} from '@/lib/taxes/charges';
import {
  IGTF_RATE_PERCENT,
  estimateIgtf,
  isForeignCurrencyAccount,
  resolveIgtfAccountSelection,
} from '@/lib/taxes/igtf';
import {
  buildVesRateResolver,
  calculateIslr,
  convertIncomesToVesMinor,
  defaultIslrSettings,
  normalizeIslrSettings,
  selectIncludedIncomes,
  type IslrSettings,
} from '@/lib/taxes/islr';
import { IslrCalculator } from '@/components/taxes/islr-calculator';
import { TaxReminders } from '@/components/taxes/tax-reminders';
import {
  fetchTaxSettings,
  saveIgtfAccountIds,
  saveIslrSettings,
} from '@/lib/taxes/tax-settings';

/** PostgREST caps a response at `max_rows` (1000 in supabase/config.toml). */
const PAGE_SIZE = 1000;

async function fetchAllTransactions(
  repository: AppRepository,
  filters: TransactionFilters
): Promise<Transaction[]> {
  const rows: Transaction[] = [];

  // Page until the server says there is nothing left. A fixed page cap would
  // silently drop charges and break the promise that a yearly total is exactly
  // the sum of its transactions.
  for (let page = 1; ; page += 1) {
    const result = await repository.transactions.findByFilters(filters, {
      page,
      limit: PAGE_SIZE,
      sortBy: 'date',
      sortOrder: 'desc',
    });

    rows.push(...result.data);
    // A short page is the server's own "no more rows" signal; the exact count
    // covers the case where the final page is exactly full.
    if (result.data.length < PAGE_SIZE) return rows;
    if (rows.length >= result.total) return rows;
  }
}

function SummaryCard({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint: string;
}) {
  return (
    <div className="rounded-2xl border border-border-primary bg-background-elevated p-5 shadow-sm">
      <p className="text-ios-caption font-medium tracking-wide text-text-muted">
        {label}
      </p>
      <p className="mt-2 text-2xl font-bold tabular-nums text-text-primary">
        {value}
      </p>
      <p className="mt-1 text-xs text-text-muted">{hint}</p>
    </div>
  );
}

export function TaxesPageClient() {
  const repository = useRepository();
  const { user, baseCurrency } = useAuth();
  const userId = user?.id ?? null;
  const baseCurrencyCode = baseCurrency || 'USD';
  const currentYear = useMemo(() => new Date().getFullYear(), []);

  const [year, setYear] = useState(currentYear);
  const [taxCategories, setTaxCategories] = useState<TaxCategoryMatch[]>([]);
  const [allCategories, setAllCategories] = useState<Category[]>([]);
  const [chargeTransactions, setChargeTransactions] = useState<Transaction[]>(
    []
  );
  const [foreignAccounts, setForeignAccounts] = useState<Account[]>([]);
  const [loadingCharges, setLoadingCharges] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [yearPayments, setYearPayments] = useState<Transaction[]>([]);
  const [loadingPayments, setLoadingPayments] = useState(false);

  const [yearIncomes, setYearIncomes] = useState<Transaction[]>([]);
  const [vesRates, setVesRates] = useState<ExchangeRate[]>([]);
  const [loadingIslr, setLoadingIslr] = useState(true);
  const [islrError, setIslrError] = useState<string | null>(null);

  const [savedAccountIds, setSavedAccountIds] = useState<string[] | null>(null);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [savingSelection, setSavingSelection] = useState(false);

  const [islrSettings, setIslrSettings] =
    useState<IslrSettings>(defaultIslrSettings);
  /** Ordering guard for the ISLR writes; see `updateIslrSettings`. */
  const islrSaveChain = useRef<Promise<unknown>>(Promise.resolve());

  const loadCharges = useCallback(async () => {
    if (!userId) return;

    setLoadingCharges(true);
    setLoadError(null);
    try {
      const [allCategories, allAccounts] = await Promise.all([
        repository.categories.findAll(),
        repository.accounts.findAll(),
      ]);
      const matches = findTaxCategories(allCategories);
      setTaxCategories(matches);
      setAllCategories(allCategories);
      setForeignAccounts(
        allAccounts.filter((a) => isForeignCurrencyAccount(a))
      );

      setChargeTransactions(
        matches.length === 0
          ? []
          : await fetchAllTransactions(repository, {
              types: [TransactionType.EXPENSE],
              categoryIds: matches.map((match) => match.categoryId),
            })
      );
    } catch {
      setLoadError('No se pudieron cargar tus cargos de impuestos.');
    } finally {
      setLoadingCharges(false);
    }
  }, [repository, userId]);

  useEffect(() => {
    void loadCharges();
  }, [loadCharges]);

  const loadPayments = useCallback(
    async (fiscalYear: number) => {
      if (!userId) return;
      if (foreignAccounts.length === 0) {
        setYearPayments([]);
        return;
      }

      setLoadingPayments(true);
      setYearPayments([]);
      try {
        setYearPayments(
          await fetchAllTransactions(repository, {
            types: [TransactionType.EXPENSE],
            accountIds: foreignAccounts.map((account) => account.id),
            ...fiscalYearRange(fiscalYear),
          })
        );
      } catch {
        setLoadError('No se pudieron cargar los pagos en divisas del año.');
      } finally {
        setLoadingPayments(false);
      }
    },
    [foreignAccounts, repository, userId]
  );

  useEffect(() => {
    void loadPayments(year);
  }, [loadPayments, year]);

  /**
   * The ISLR estimate needs the year's incomes and the rate of each one. The
   * rates are a separate read: without them the list of incomes is still
   * useful, so a failing rate read is disclosed instead of hiding the incomes.
   */
  const loadIslrInputs = useCallback(
    async (fiscalYear: number) => {
      if (!userId) return;

      setLoadingIslr(true);
      setIslrError(null);
      const range = fiscalYearRange(fiscalYear);

      try {
        const [incomes, rates] = await Promise.all([
          fetchAllTransactions(repository, {
            types: [TransactionType.INCOME],
            ...range,
          }),
          Promise.resolve()
            .then(() =>
              repository.exchangeRates.findByDateRange(
                range.dateFrom,
                range.dateTo
              )
            )
            .then((rows) => ({ rows, ok: true }))
            .catch(() => ({ rows: [] as ExchangeRate[], ok: false })),
        ]);

        // The repository already filters by type; re-checking keeps a stored
        // row that claims another type from being counted as income.
        setYearIncomes(
          incomes.filter((row) => row.type === TransactionType.INCOME)
        );
        setVesRates(rates.rows);
        if (!rates.ok) {
          setIslrError(
            'No pudimos cargar las tasas del año; los ingresos en divisas no se pueden convertir a bolívares.'
          );
        }
      } catch {
        setYearIncomes([]);
        setVesRates([]);
        setIslrError('No se pudieron cargar tus ingresos del año.');
      } finally {
        setLoadingIslr(false);
      }
    },
    [repository, userId]
  );

  useEffect(() => {
    void loadIslrInputs(year);
  }, [loadIslrInputs, year]);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;

    fetchTaxSettings(userId)
      .then((settings) => {
        if (cancelled) return;
        setSavedAccountIds(settings.igtfAccountIds);
        setIslrSettings(normalizeIslrSettings(settings.islr));
        setSettingsError(null);
      })
      .catch(() => {
        if (cancelled) return;
        // A failed read must not invent a choice: keep the default selection
        // and disclose that the saved one could not be loaded.
        setSavedAccountIds(null);
        setSettingsError(
          'No pudimos cargar tu selección de cuentas; mostramos todas las cuentas en divisas.'
        );
      })
      .finally(() => {
        if (!cancelled) setSettingsLoaded(true);
      });

    return () => {
      cancelled = true;
    };
  }, [userId]);

  const selection = useMemo(
    () =>
      resolveIgtfAccountSelection({
        accounts: foreignAccounts,
        savedAccountIds,
      }),
    [foreignAccounts, savedAccountIds]
  );

  const incomeCategories = useMemo(
    () =>
      allCategories.filter((category) => category.kind === CategoryKind.INCOME),
    [allCategories]
  );

  const selectedIncomes = useMemo(
    () => selectIncludedIncomes(yearIncomes, islrSettings),
    [yearIncomes, islrSettings]
  );

  const resolveVesRate = useMemo(
    () => buildVesRateResolver(vesRates),
    [vesRates]
  );

  const incomeConversion = useMemo(
    () =>
      convertIncomesToVesMinor({
        incomes: selectedIncomes,
        baseCurrencyCode,
        resolveVesRate,
      }),
    [selectedIncomes, baseCurrencyCode, resolveVesRate]
  );

  const islrResult = useMemo(
    () =>
      calculateIslr({
        incomeVesMinor: incomeConversion.totalVesMinor,
        utValueMinor: islrSettings.utValueMinor,
        deductionMode: islrSettings.deductionMode,
        detailedDeductions: islrSettings.detailedDeductions,
        familyLoads: islrSettings.familyLoads,
      }),
    [incomeConversion.totalVesMinor, islrSettings]
  );

  const updateIslrSettings = useCallback(
    (next: IslrSettings) => {
      setIslrSettings(next);
      if (!userId) return;

      // Every write carries the whole ISLR settings object, so one successful
      // save repairs any earlier failure. Chaining keeps the writes in the
      // order the user made them: two concurrent upserts could otherwise land
      // inverted and persist an older choice. The IGTF choice is never here.
      islrSaveChain.current = islrSaveChain.current
        .then(() => saveIslrSettings(userId, next))
        .catch(() => {
          toast.error('No se pudo guardar tu configuración de ISLR');
        });
    },
    [userId]
  );

  const summary = useMemo(
    () =>
      summarizeTaxCharges({
        transactions: chargeTransactions,
        matches: taxCategories,
        year,
      }),
    [chargeTransactions, taxCategories, year]
  );

  const fiscalYears = useMemo(() => {
    const years = new Set<number>([
      currentYear,
      ...listFiscalYearsWithCharges({
        transactions: chargeTransactions,
        matches: taxCategories,
      }),
    ]);
    return Array.from(years).sort((a, b) => b - a);
  }, [chargeTransactions, taxCategories, currentYear]);

  const igtf = useMemo(
    () =>
      estimateIgtf({
        transactions: yearPayments,
        accounts: foreignAccounts,
        selectedAccountIds: selection.accountIds,
        year,
      }),
    [yearPayments, foreignAccounts, selection.accountIds, year]
  );

  const toggleAccount = useCallback(
    async (accountId: string) => {
      if (!userId || savingSelection) return;

      const nextIds = foreignAccounts
        .filter((account) =>
          account.id === accountId
            ? !selection.accountIds.includes(accountId)
            : selection.accountIds.includes(account.id)
        )
        .map((account) => account.id);

      const previousIds = savedAccountIds;
      setSavedAccountIds(nextIds);
      setSavingSelection(true);
      try {
        await saveIgtfAccountIds(userId, nextIds);
        setSettingsError(null);
      } catch {
        setSavedAccountIds(previousIds);
        toast.error('No se pudo guardar tu selección de cuentas');
      } finally {
        setSavingSelection(false);
      }
    },
    [
      foreignAccounts,
      savedAccountIds,
      savingSelection,
      selection.accountIds,
      userId,
    ]
  );

  const formatMinor = (minor: number, currencyCode: string) =>
    formatDisplayMoney(historicalMoney(minor, currencyCode)).text;
  const unavailable = formatDisplayMoney(
    unavailableMoney('missing-amount')
  ).text;

  return (
    <div className="min-w-0 animate-fade-in space-y-8 p-6 pb-20">
      <div className="flex flex-col justify-between gap-6 md:flex-row md:items-end">
        <div className="text-left">
          <div className="mb-2 inline-flex items-center space-x-2 text-muted-foreground">
            <div className="h-2 w-2 animate-pulse rounded-full bg-amber-500" />
            <span className="text-ios-caption font-medium">Fiscal</span>
          </div>
          <h1 className="bg-gradient-to-r from-primary via-amber-600 to-orange-500 bg-clip-text text-4xl font-bold tracking-tight text-transparent">
            Impuestos
          </h1>
          <p className="mt-1 font-light text-muted-foreground">
            Lo que el banco y el Estado ya te cobraron, y una estimación de tus
            impuestos
          </p>
        </div>

        <div
          className="flex space-x-1 overflow-x-auto rounded-xl border border-border-primary bg-background-elevated p-1"
          role="group"
          aria-label="Año fiscal"
        >
          {fiscalYears.map((fiscalYear) => (
            <button
              key={fiscalYear}
              type="button"
              onClick={() => setYear(fiscalYear)}
              aria-pressed={year === fiscalYear}
              className={`whitespace-nowrap rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                year === fiscalYear
                  ? 'bg-primary text-white shadow-sm'
                  : 'text-text-secondary hover:bg-white/5 hover:text-text-primary'
              }`}
            >
              {fiscalYear}
            </button>
          ))}
        </div>
      </div>

      {loadError && (
        <p
          role="alert"
          className="rounded-xl border border-error-500/40 bg-error-500/10 px-4 py-3 text-sm text-error-600"
        >
          {loadError}
        </p>
      )}

      {loadingCharges ? (
        <div className="flex items-center gap-3 rounded-2xl border border-border-primary bg-background-elevated p-5 text-sm text-text-muted">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          Cargando tus cargos...
        </div>
      ) : taxCategories.length === 0 ? (
        <div className="rounded-2xl border border-border-primary bg-background-elevated shadow-sm">
          <EmptyState
            icon={<Receipt className="h-10 w-10 text-muted-foreground" />}
            title="Todavía no tienes las categorías de impuestos"
            description={`Esta sección suma los gastos de tus categorías «${TAX_CATEGORY_NAMES[0]}» y «${TAX_CATEGORY_NAMES[1]}». Créalas en Categorías y registra ahí cada cargo para ver cuánto te está quitando el banco.`}
          />
        </div>
      ) : !summary.hasData ? (
        <div className="rounded-2xl border border-border-primary bg-background-elevated shadow-sm">
          <EmptyState
            icon={<Receipt className="h-10 w-10 text-muted-foreground" />}
            title={`Sin cargos registrados en ${year}`}
            description={`No hay gastos en «${TAX_CATEGORY_NAMES[0]}» ni en «${TAX_CATEGORY_NAMES[1]}» durante el año fiscal ${year}.`}
          />
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <SummaryCard
              label={`TOTAL ${year}`}
              value={formatMinor(summary.totals.baseMinor, baseCurrencyCode)}
              hint={`${summary.totals.transactionCount} cargos en ${baseCurrencyCode}`}
            />
            {summary.categories.map((group) => (
              <SummaryCard
                key={group.categoryId}
                label={group.category.toUpperCase()}
                value={formatMinor(group.totals.baseMinor, baseCurrencyCode)}
                hint={`${group.totals.transactionCount} cargos`}
              />
            ))}
          </div>

          <section className="rounded-2xl border border-border-primary bg-background-elevated p-5 shadow-sm">
            <h2 className="text-lg font-semibold text-text-primary">
              Cargos por tipo
            </h2>
            <p className="mt-1 text-sm text-text-muted">
              Cada fila agrupa el mismo cargo sin su detalle entre paréntesis.
            </p>

            <div className="mt-4 overflow-x-auto">
              <table className="w-full min-w-[640px] text-sm">
                <caption className="sr-only">
                  Impuestos y comisiones bancarias de {year} en bolívares y en{' '}
                  {baseCurrencyCode}
                </caption>
                <thead>
                  <tr className="border-b border-border-primary text-left text-xs uppercase tracking-wide text-text-muted">
                    <th scope="col" className="py-2 pr-4 font-medium">
                      Cargo
                    </th>
                    <th
                      scope="col"
                      className="py-2 pr-4 text-right font-medium"
                    >
                      Bolívares (VES)
                    </th>
                    <th
                      scope="col"
                      className="py-2 pr-4 text-right font-medium"
                    >
                      {baseCurrencyCode}
                    </th>
                    <th scope="col" className="py-2 text-right font-medium">
                      Movimientos
                    </th>
                  </tr>
                </thead>
                {summary.categories.map((group) => (
                  <tbody key={group.categoryId}>
                    <tr>
                      <th
                        scope="colgroup"
                        colSpan={4}
                        className="pb-1 pt-4 text-left text-sm font-semibold text-text-primary"
                      >
                        {group.category}
                      </th>
                    </tr>
                    {group.rows.map((row) => (
                      <tr
                        key={`${group.categoryId}-${row.chargeType}`}
                        className="border-b border-border-primary/40"
                      >
                        <th
                          scope="row"
                          className="py-2 pr-4 text-left font-normal text-text-primary"
                        >
                          {row.chargeType}
                        </th>
                        <td className="py-2 pr-4 text-right tabular-nums text-text-secondary">
                          {row.vesTransactionCount > 0
                            ? formatMinor(row.vesMinor, 'VES')
                            : unavailable}
                        </td>
                        <td className="py-2 pr-4 text-right tabular-nums text-text-secondary">
                          {formatMinor(row.baseMinor, baseCurrencyCode)}
                        </td>
                        <td className="py-2 text-right tabular-nums text-text-muted">
                          {row.transactionCount}
                        </td>
                      </tr>
                    ))}
                    <tr className="text-sm text-text-primary">
                      <th
                        scope="row"
                        className="py-2 pr-4 text-left font-semibold"
                      >
                        Subtotal {group.category}
                      </th>
                      <td className="py-2 pr-4 text-right font-semibold tabular-nums">
                        {group.totals.vesTransactionCount > 0
                          ? formatMinor(group.totals.vesMinor, 'VES')
                          : unavailable}
                      </td>
                      <td className="py-2 pr-4 text-right font-semibold tabular-nums">
                        {formatMinor(group.totals.baseMinor, baseCurrencyCode)}
                      </td>
                      <td className="py-2 text-right font-semibold tabular-nums">
                        {group.totals.transactionCount}
                      </td>
                    </tr>
                  </tbody>
                ))}
                <tfoot>
                  <tr className="border-t-2 border-border-primary text-base font-bold text-text-primary">
                    <th scope="row" className="py-3 pr-4 text-left">
                      Total {year}
                    </th>
                    <td className="py-3 pr-4 text-right tabular-nums">
                      {summary.totals.vesTransactionCount > 0
                        ? formatMinor(summary.totals.vesMinor, 'VES')
                        : unavailable}
                    </td>
                    <td className="py-3 pr-4 text-right tabular-nums">
                      {formatMinor(summary.totals.baseMinor, baseCurrencyCode)}
                    </td>
                    <td className="py-3 text-right tabular-nums">
                      {summary.totals.transactionCount}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>

            <p className="mt-3 text-xs text-text-muted">
              {baseCurrencyCode === 'VES'
                ? 'Los montos usan el monto guardado al registrar cada transacción.'
                : `Los montos en ${baseCurrencyCode} usan el monto guardado al registrar cada transacción. La columna VES solo suma los cargos registrados en bolívares.`}
            </p>
          </section>
        </>
      )}

      <section className="rounded-2xl border border-border-primary bg-background-elevated p-5 shadow-sm">
        <div className="flex flex-wrap items-center gap-3">
          <div className="rounded-xl bg-amber-500/10 p-2 text-amber-500">
            <Percent className="h-5 w-5" aria-hidden="true" />
          </div>
          <h2 className="text-lg font-semibold text-text-primary">IGTF</h2>
          <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-600">
            Estimación
          </span>
          {loadingPayments && (
            <Loader2
              className="h-4 w-4 animate-spin text-text-muted"
              aria-hidden="true"
            />
          )}
        </div>

        <p className="mt-2 text-sm text-text-muted">
          {`Calculamos el ${IGTF_RATE_PERCENT}% sobre los gastos pagados desde las cuentas en divisas que elijas, sin contar transferencias ni registros de deuda.`}
        </p>

        {foreignAccounts.length === 0 ? (
          <p className="mt-4 rounded-xl bg-background-tertiary p-4 text-sm text-text-secondary">
            Todavía no tienes cuentas en divisas. Cuando registres una cuenta en
            dólares, euros o cripto, aquí verás la estimación del IGTF de tus
            pagos con ella.
          </p>
        ) : (
          <>
            <dl className="mt-4 grid gap-4 sm:grid-cols-3">
              <div className="rounded-xl bg-background-tertiary p-4">
                <dt className="text-xs uppercase tracking-wide text-text-muted">
                  Base
                </dt>
                <dd className="mt-1 text-lg font-semibold tabular-nums text-text-primary">
                  {igtf.paymentCount > 0
                    ? formatMinor(igtf.baseMinor, baseCurrencyCode)
                    : unavailable}
                </dd>
              </div>
              <div className="rounded-xl bg-background-tertiary p-4">
                <dt className="text-xs uppercase tracking-wide text-text-muted">
                  Tasa
                </dt>
                <dd className="mt-1 text-lg font-semibold tabular-nums text-text-primary">
                  {`${IGTF_RATE_PERCENT}%`}
                </dd>
              </div>
              <div className="rounded-xl bg-background-tertiary p-4">
                <dt className="text-xs uppercase tracking-wide text-text-muted">
                  Estimación
                </dt>
                <dd className="mt-1 text-lg font-semibold tabular-nums text-text-primary">
                  {igtf.paymentCount > 0
                    ? formatMinor(igtf.igtfMinor, baseCurrencyCode)
                    : unavailable}
                </dd>
              </div>
            </dl>

            <fieldset className="mt-5">
              <legend className="text-sm font-medium text-text-primary">
                Cuentas en divisas que cuentan
              </legend>
              <p className="mt-1 text-xs text-text-muted">
                Desmarca las cuentas cuyos pagos no están sujetos, por ejemplo
                suscripciones del exterior. Tu elección se guarda en tu perfil.
              </p>
              <ul className="mt-2 divide-y divide-border-primary/40">
                {foreignAccounts.map((account) => (
                  <li key={account.id}>
                    <div className="flex min-h-[44px] items-center gap-3 py-2">
                      <Checkbox
                        id={`igtf-account-${account.id}`}
                        checked={selection.accountIds.includes(account.id)}
                        onCheckedChange={() => void toggleAccount(account.id)}
                        disabled={!settingsLoaded || savingSelection}
                      />
                      <label
                        htmlFor={`igtf-account-${account.id}`}
                        className="flex cursor-pointer items-center gap-2"
                      >
                        <span className="text-sm text-text-primary">
                          {account.name}
                        </span>
                        <span className="text-xs text-text-muted">
                          {account.currencyCode}
                        </span>
                      </label>
                    </div>
                  </li>
                ))}
              </ul>
            </fieldset>

            {selection.accountIds.length === 0 && (
              <p className="mt-3 text-sm text-text-secondary">
                No seleccionaste ninguna cuenta, así que no hay base para
                estimar el IGTF.
              </p>
            )}

            {selection.accountIds.length > 0 &&
              !loadingPayments &&
              igtf.paymentCount === 0 && (
                <p className="mt-3 text-sm text-text-secondary">
                  {`No hay pagos registrados en ${year} desde las cuentas seleccionadas.`}
                </p>
              )}

            {igtf.paymentCount > 0 && (
              <p className="mt-3 text-xs text-text-muted">
                {`${igtf.paymentCount} pagos contados en ${year}.`}
              </p>
            )}

            {settingsError && (
              <p role="status" className="mt-3 text-xs text-text-muted">
                {settingsError}
              </p>
            )}
          </>
        )}

        <p className="mt-4 text-xs text-text-muted">
          Es una estimación basada en los pagos que registras en FinTec; no
          sustituye tu declaración ni la asesoría de un contador.
        </p>
      </section>

      <IslrCalculator
        year={year}
        incomes={yearIncomes}
        incomeCategories={incomeCategories}
        settings={islrSettings}
        conversion={incomeConversion}
        result={islrResult}
        baseCurrencyCode={baseCurrencyCode}
        loading={loadingIslr}
        loadError={islrError}
        settingsReady={settingsLoaded}
        onChange={updateIslrSettings}
      />

      <TaxReminders
        year={year}
        // The IGTF selection the page is showing, so the first save of the
        // section cannot empty it (`null` = the row already holds a choice).
        igtfAccountIds={savedAccountIds === null ? selection.accountIds : null}
      />
    </div>
  );
}
