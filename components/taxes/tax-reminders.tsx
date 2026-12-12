'use client';

// «Recordarme las fechas» (#162): the deadline reminders of the «Impuestos»
// page. This component owns its settings end to end — it loads them, saves
// every change and renders the upcoming deadlines — so the page only has to
// pass the fiscal year it is showing.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BellRing, Loader2, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/hooks/use-auth';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { formatCaracasDayKey } from '@/lib/utils/date-key';
import {
  DEFAULT_REMINDER_LEAD_DAYS,
  MAX_CUSTOM_TAX_DEADLINES,
  MAX_CUSTOM_TAX_DEADLINE_LABEL_LENGTH,
  MAX_REMINDER_LEAD_DAYS,
  MIN_REMINDER_LEAD_DAYS,
  defaultTaxReminderSettings,
  formatDaysRemaining,
  formatDeadlineDate,
  isDayKey,
  upcomingTaxDeadlines,
  type CustomTaxDeadline,
  type TaxDeadline,
  type TaxReminderSettings,
} from '@/lib/taxes/reminders';
import {
  fetchTaxReminderSettings,
  saveTaxReminderSettings,
} from '@/lib/taxes/reminders/persistence';

export interface TaxRemindersProps {
  /** Fiscal year the «declarada» toggle refers to. */
  year: number;
}

function createCustomDeadlineId(): string {
  return `deadline-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

/** The custom deadline a deadline came from, if it is one. */
function customDeadlineOf(
  deadline: TaxDeadline,
  customDeadlines: readonly CustomTaxDeadline[]
): CustomTaxDeadline | undefined {
  if (deadline.kind !== 'custom') return undefined;

  return customDeadlines.find(
    (custom) => deadline.key === `custom:${custom.id}:${custom.date}`
  );
}

export function TaxReminders({ year }: TaxRemindersProps) {
  const { user } = useAuth();
  const userId = user?.id ?? null;

  const [settings, setSettings] = useState<TaxReminderSettings>(
    defaultTaxReminderSettings
  );
  /** The user whose settings `settings` holds, so nothing leaks across users. */
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const loaded = loadedFor !== null && loadedFor === userId;
  const [loadError, setLoadError] = useState<string | null>(null);
  const [leadDaysDraft, setLeadDaysDraft] = useState(
    String(DEFAULT_REMINDER_LEAD_DAYS)
  );
  const [newLabel, setNewLabel] = useState('');
  const [newDate, setNewDate] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  /** Ordering guard: two concurrent upserts could land inverted. */
  const saveChain = useRef<Promise<unknown>>(Promise.resolve());

  const today = useMemo(() => formatCaracasDayKey(new Date()), []);

  useEffect(() => {
    // A different user must never see the previous user's deadlines, drafts or
    // error while their own settings are still loading, so the previous state
    // is dropped before the fetch starts.
    setSettings(defaultTaxReminderSettings);
    setLeadDaysDraft(String(DEFAULT_REMINDER_LEAD_DAYS));
    setNewLabel('');
    setNewDate('');
    setFormError(null);
    setLoadError(null);
    setLoadedFor(null);
    if (!userId) return;

    let cancelled = false;

    fetchTaxReminderSettings(userId)
      .then((stored) => {
        if (cancelled) return;
        setSettings(stored);
        setLeadDaysDraft(String(stored.leadDays));
        setLoadError(null);
      })
      .catch(() => {
        if (cancelled) return;
        // Editing defaults that never came from the database would overwrite
        // what the user had saved, so the controls stay closed.
        setLoadError('No pudimos cargar tus recordatorios.');
      })
      .finally(() => {
        if (!cancelled) setLoadedFor(userId);
      });

    return () => {
      cancelled = true;
    };
  }, [userId]);

  const persist = useCallback(
    (next: TaxReminderSettings) => {
      // Only settings loaded for this user may be saved, never a stale default.
      if (!userId || !loaded) return;

      setSettings(next);
      setLeadDaysDraft(String(next.leadDays));

      // Every write carries the whole settings object, so one successful save
      // repairs any earlier failure.
      saveChain.current = saveChain.current
        .then(() => saveTaxReminderSettings(userId, next))
        .catch(() => {
          toast.error('No se pudieron guardar tus recordatorios');
        });
    },
    [loaded, userId]
  );

  const toggleDeclaredYear = useCallback(
    (fiscalYear: number, isDeclared: boolean) => {
      const years = new Set(settings.declaredYears);
      if (isDeclared) {
        years.add(fiscalYear);
      } else {
        years.delete(fiscalYear);
      }
      persist({ ...settings, declaredYears: Array.from(years) });
    },
    [persist, settings]
  );

  const commitLeadDays = useCallback(() => {
    const raw = leadDaysDraft.trim().replace(',', '.');
    const parsed = Number(raw);

    if (raw === '' || !Number.isFinite(parsed)) {
      setLeadDaysDraft(String(settings.leadDays));
      return;
    }

    const clamped = Math.min(
      MAX_REMINDER_LEAD_DAYS,
      Math.max(MIN_REMINDER_LEAD_DAYS, Math.round(parsed))
    );
    setLeadDaysDraft(String(clamped));
    if (clamped !== settings.leadDays) {
      persist({ ...settings, leadDays: clamped });
    }
  }, [leadDaysDraft, persist, settings]);

  const addCustomDeadline = useCallback(() => {
    const label = newLabel.trim().replace(/\s+/g, ' ');
    if (settings.customDeadlines.length >= MAX_CUSTOM_TAX_DEADLINES) {
      setFormError(`Puedes guardar hasta ${MAX_CUSTOM_TAX_DEADLINES} fechas.`);
      return;
    }
    if (!label) {
      setFormError('Escribe un nombre para la fecha.');
      return;
    }
    if (!isDayKey(newDate)) {
      setFormError('Elige una fecha válida.');
      return;
    }

    setFormError(null);
    persist({
      ...settings,
      customDeadlines: [
        ...settings.customDeadlines,
        { id: createCustomDeadlineId(), label, date: newDate },
      ],
    });
    setNewLabel('');
    setNewDate('');
  }, [newDate, newLabel, persist, settings]);

  const removeCustomDeadline = useCallback(
    (id: string) => {
      persist({
        ...settings,
        customDeadlines: settings.customDeadlines.filter(
          (deadline) => deadline.id !== id
        ),
      });
    },
    [persist, settings]
  );

  const upcoming = useMemo(
    () => upcomingTaxDeadlines({ today, settings }),
    [settings, today]
  );
  const isDeclared = settings.declaredYears.includes(year);

  return (
    <section className="rounded-2xl border border-border-primary bg-background-elevated p-5 shadow-sm">
      <div className="flex flex-wrap items-center gap-3">
        <div className="rounded-xl bg-primary/10 p-2 text-primary">
          <BellRing className="h-5 w-5" aria-hidden="true" />
        </div>
        <h2 className="text-lg font-semibold text-text-primary">
          Recordarme las fechas
        </h2>
        {!loaded && (
          <Loader2
            className="h-4 w-4 animate-spin text-text-muted"
            aria-hidden="true"
          />
        )}
      </div>

      <p className="mt-2 text-sm text-text-muted">
        Te avisamos con una notificación antes de cada vencimiento. La
        declaración anual de ISLR vence el 31 de marzo del año siguiente al año
        fiscal.
      </p>

      {loadError ? (
        <p role="alert" className="mt-4 text-sm text-error-600">
          {loadError}
        </p>
      ) : !loaded ? (
        <p className="mt-4 text-sm text-text-secondary">
          Cargando tus recordatorios...
        </p>
      ) : (
        <>
          <div className="mt-4 rounded-xl bg-background-tertiary p-4">
            <div className="flex min-h-[44px] items-center gap-3">
              <Checkbox
                id={`tax-declared-${year}`}
                checked={isDeclared}
                onCheckedChange={(checked) => toggleDeclaredYear(year, checked)}
              />
              <label
                htmlFor={`tax-declared-${year}`}
                className="cursor-pointer text-sm text-text-primary"
              >
                Ya declaré el ISLR de {year}
              </label>
            </div>
            {isDeclared && (
              <p className="mt-1 text-xs text-text-muted">
                Declaración registrada para {year}: no te recordaremos las
                fechas de ese año.
              </p>
            )}
          </div>

          <div className="mt-4 max-w-xs">
            <Input
              label="Avisarme con días de anticipación"
              type="number"
              inputMode="numeric"
              min={MIN_REMINDER_LEAD_DAYS}
              max={MAX_REMINDER_LEAD_DAYS}
              value={leadDaysDraft}
              onChange={(event) => setLeadDaysDraft(event.target.value)}
              onBlur={commitLeadDays}
              hint={`Entre ${MIN_REMINDER_LEAD_DAYS} y ${MAX_REMINDER_LEAD_DAYS} días antes del vencimiento.`}
            />
          </div>

          <h3 className="mt-6 text-sm font-medium text-text-primary">
            Próximos vencimientos
          </h3>
          {upcoming.length === 0 ? (
            <p className="mt-2 text-sm text-text-secondary">
              {`No tienes vencimientos en los próximos ${MAX_REMINDER_LEAD_DAYS} días.`}
            </p>
          ) : (
            <ul className="mt-2 divide-y divide-border-primary/40">
              {upcoming.map((deadline) => {
                const custom = customDeadlineOf(
                  deadline,
                  settings.customDeadlines
                );

                return (
                  <li
                    key={deadline.key}
                    className="flex min-h-[44px] flex-wrap items-center justify-between gap-2 py-2"
                  >
                    <div className="min-w-0">
                      <p className="text-sm text-text-primary">
                        {deadline.label}
                      </p>
                      <p className="text-xs text-text-muted">
                        <span>{formatDeadlineDate(deadline.dueDate)}</span>
                        {' · '}
                        <span>
                          {formatDaysRemaining(deadline.daysRemaining)}
                        </span>
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      {deadline.isResolved ? (
                        <span className="rounded-full bg-success-500/10 px-2 py-0.5 text-xs font-medium text-success-600">
                          Declarada
                        </span>
                      ) : deadline.isReminderDue ? (
                        <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-600">
                          Aviso activo
                        </span>
                      ) : null}
                      {custom && (
                        <button
                          type="button"
                          onClick={() => removeCustomDeadline(custom.id)}
                          aria-label={`Eliminar ${custom.label}`}
                          className="rounded-lg p-2 text-text-muted transition-colors hover:bg-white/5 hover:text-error-500"
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          <fieldset className="mt-6">
            <legend className="text-sm font-medium text-text-primary">
              Fechas que configuraste
            </legend>
            <p className="mt-1 text-xs text-text-muted">
              Agrega los vencimientos que también quieres tener presentes, por
              ejemplo anticipos o declaraciones de otros impuestos.
            </p>

            {settings.customDeadlines.length > 0 && (
              <ul className="mt-2 divide-y divide-border-primary/40">
                {settings.customDeadlines.map((deadline) => (
                  <li
                    key={deadline.id}
                    className="flex min-h-[44px] items-center justify-between gap-2 py-2"
                  >
                    <div className="min-w-0">
                      <p className="text-sm text-text-primary">
                        {deadline.label}
                      </p>
                      <p className="text-xs text-text-muted">
                        {formatDeadlineDate(deadline.date)}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeCustomDeadline(deadline.id)}
                      aria-label={`Eliminar ${deadline.label}`}
                      className="rounded-lg p-2 text-text-muted transition-colors hover:bg-white/5 hover:text-error-500"
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <Input
                label="Nombre del vencimiento"
                value={newLabel}
                onChange={(event) => setNewLabel(event.target.value)}
                maxLength={MAX_CUSTOM_TAX_DEADLINE_LABEL_LENGTH}
                placeholder="Anticipo de ISLR"
              />
              <Input
                label="Fecha del vencimiento"
                type="date"
                value={newDate}
                onChange={(event) => setNewDate(event.target.value)}
              />
            </div>

            {formError && (
              <p role="alert" className="mt-2 text-xs text-error-600">
                {formError}
              </p>
            )}

            <button
              type="button"
              onClick={addCustomDeadline}
              className="mt-3 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-primary px-4 py-2 text-sm font-medium text-white shadow-sm transition-colors hover:bg-primary/90"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              Agregar fecha
            </button>
          </fieldset>

          <p className="mt-4 text-xs text-text-muted">
            Los recordatorios se envían como notificación dentro de FinTec y se
            detienen cuando marcas el año como declarado.
          </p>
        </>
      )}
    </section>
  );
}
