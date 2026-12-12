// Tax deadline reminders (#162).
//
// The deadlines that apply to a person filing in Venezuela are the annual ISLR
// return — due March 31 of the year after the fiscal year (see the filing rules
// in `lib/taxes/islr.ts`) — plus whatever dates the user configures by hand.
// This module is pure: given a "today" day key and the user's settings it
// returns the deadlines that are coming and the ones that must be reminded
// right now. Nothing here reads or writes storage; the cron in
// `lib/notifications/tax-reminders.ts` and the settings UI are the only callers.

/** March 31 of the following year is the annual ISLR filing deadline. */
const ANNUAL_ISLR_DUE_MONTH = 3;
const ANNUAL_ISLR_DUE_DAY = 31;

export const ANNUAL_ISLR_RETURN_LABEL = 'Declaración anual de ISLR';
export const TAX_PAGE_PATH = '/taxes';

export const DEFAULT_REMINDER_LEAD_DAYS = 15;
export const MIN_REMINDER_LEAD_DAYS = 1;
/**
 * One quarter of anticipation. The cap keeps the reminder honest: a longer
 * window would announce a deadline FinTec cannot know about yet, and it is what
 * bounds the stored value in `supabase/migrations/20261213120000_tax_reminders.sql`.
 */
export const MAX_REMINDER_LEAD_DAYS = 90;

/**
 * Ceiling on the custom dates one user can store, and on the length of their
 * label. It is what bounds the rows the shared cron writes per user
 * (`20261213120000_tax_reminders.sql` enforces the same count).
 */
export const MAX_CUSTOM_TAX_DEADLINES = 20;
export const MAX_CUSTOM_TAX_DEADLINE_LABEL_LENGTH = 80;

const MS_PER_DAY = 86_400_000;
const MONTH_NAMES_ES = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];

export type TaxDeadlineKind = 'islr-annual' | 'custom';

export interface CustomTaxDeadline {
  id: string;
  label: string;
  /** ISO day key (`YYYY-MM-DD`) of the date to be reminded about. */
  date: string;
}

export interface TaxReminderSettings {
  /** How many days before the due date the reminder is sent. */
  leadDays: number;
  customDeadlines: CustomTaxDeadline[];
  /** Fiscal years whose return the user already filed. */
  declaredYears: number[];
}

export interface TaxDeadline {
  /**
   * Stable identity of one deadline, used as the reminder's dedupe key: the
   * same deadline and year always produces the same key, so a second run can
   * never insert a second reminder for it.
   */
  key: string;
  kind: TaxDeadlineKind;
  label: string;
  fiscalYear: number;
  dueDate: string;
}

export interface UpcomingTaxDeadline extends TaxDeadline {
  daysRemaining: number;
  /** The year's return is already recorded, so the reminder is resolved. */
  isResolved: boolean;
  /** Inside the lead window: this is a reminder the cron sends today. */
  isReminderDue: boolean;
}

export function defaultTaxReminderSettings(): TaxReminderSettings {
  return {
    leadDays: DEFAULT_REMINDER_LEAD_DAYS,
    customDeadlines: [],
    declaredYears: [],
  };
}

/** True for a real calendar day in `YYYY-MM-DD` form. */
export function isDayKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;

  const [, year, month, day] = match;
  return toUtcMs(Number(year), Number(month), Number(day)) !== null;
}

function toUtcMs(year: number, month: number, day: number): number | null {
  const ms = Date.UTC(year, month - 1, day);
  const date = new Date(ms);
  // Date.UTC rolls impossible dates over (2027-02-30 -> March 2), so the parts
  // have to survive the round trip to count as a real day.
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return ms;
}

function dayKeyToUtcMs(dayKey: string): number {
  const ms = isDayKey(dayKey)
    ? toUtcMs(
        Number(dayKey.slice(0, 4)),
        Number(dayKey.slice(5, 7)),
        Number(dayKey.slice(8, 10))
      )
    : null;

  if (ms === null) {
    throw new Error(`Not a day key: ${String(dayKey)}`);
  }

  return ms;
}

/** The annual return of `fiscalYear` is due March 31 of the following year. */
export function annualIslrDueDate(fiscalYear: number): string {
  if (!Number.isInteger(fiscalYear)) {
    throw new Error('fiscalYear must be an integer');
  }

  const year = String(fiscalYear + 1).padStart(4, '0');
  return `${year}-${String(ANNUAL_ISLR_DUE_MONTH).padStart(2, '0')}-${String(
    ANNUAL_ISLR_DUE_DAY
  ).padStart(2, '0')}`;
}

/** Whole days from `from` to `to`; negative when `to` is in the past. */
export function daysBetweenDayKeys(from: string, to: string): number {
  return Math.round((dayKeyToUtcMs(to) - dayKeyToUtcMs(from)) / MS_PER_DAY);
}

/**
 * The reminder window. Both boundaries count: on the first day of the window
 * and on the due date itself the reminder is sent, never the day before the
 * window opens nor the day after the deadline.
 */
export function isWithinLeadWindow(
  daysRemaining: number,
  leadDays: number
): boolean {
  return daysRemaining >= 0 && daysRemaining <= leadDays;
}

/** Day key back to Spanish copy: `2027-03-31` -> `31 de marzo de 2027`. */
export function formatDeadlineDate(dayKey: string): string {
  dayKeyToUtcMs(dayKey);
  const day = Number(dayKey.slice(8, 10));
  const month = MONTH_NAMES_ES[Number(dayKey.slice(5, 7)) - 1];
  return `${day} de ${month} de ${dayKey.slice(0, 4)}`;
}

function normalizeCustomDeadlines(value: unknown): CustomTaxDeadline[] {
  if (!Array.isArray(value)) return [];

  const seen = new Set<string>();
  const deadlines: CustomTaxDeadline[] = [];

  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<CustomTaxDeadline>;
    if (typeof candidate.id !== 'string') continue;
    const id = candidate.id.trim();
    if (!id || seen.has(id)) continue;

    const raw =
      typeof candidate.label === 'string'
        ? candidate.label.trim().replace(/\s+/g, ' ')
        : '';
    const label = raw.slice(0, MAX_CUSTOM_TAX_DEADLINE_LABEL_LENGTH).trim();
    if (!label) continue;
    if (!isDayKey(candidate.date)) continue;

    seen.add(id);
    deadlines.push({ id, label, date: candidate.date });
  }

  // A list longer than the cap is truncated, never rejected: an unusable stored
  // row must not block the reminder.
  return deadlines
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, MAX_CUSTOM_TAX_DEADLINES);
}

function normalizeDeclaredYears(value: unknown): number[] {
  if (!Array.isArray(value)) return [];

  const years = new Set<number>();
  for (const item of value) {
    if (typeof item !== 'number') continue;
    if (!Number.isInteger(item)) continue;
    if (item < 1900 || item > 9999) continue;
    years.add(item);
  }

  return Array.from(years).sort((a, b) => b - a);
}

function normalizeLeadDays(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_REMINDER_LEAD_DAYS;
  }

  const rounded = Math.round(value);
  if (rounded < MIN_REMINDER_LEAD_DAYS) return MIN_REMINDER_LEAD_DAYS;
  if (rounded > MAX_REMINDER_LEAD_DAYS) return MAX_REMINDER_LEAD_DAYS;
  return rounded;
}

export interface TaxReminderSettingsInput {
  leadDays?: unknown;
  customDeadlines?: unknown;
  declaredYears?: unknown;
}

/**
 * Turn whatever is stored (or typed) into usable settings: an unusable stored
 * row must never block the reminder, so every field falls back to its default
 * instead of throwing.
 */
export function normalizeTaxReminderSettings(
  input: TaxReminderSettingsInput | null | undefined
): TaxReminderSettings {
  return {
    leadDays: normalizeLeadDays(input?.leadDays),
    customDeadlines: normalizeCustomDeadlines(input?.customDeadlines),
    declaredYears: normalizeDeclaredYears(input?.declaredYears),
  };
}

function annualDeadline(fiscalYear: number): TaxDeadline {
  return {
    key: `islr-annual:${fiscalYear}`,
    kind: 'islr-annual',
    label: ANNUAL_ISLR_RETURN_LABEL,
    fiscalYear,
    dueDate: annualIslrDueDate(fiscalYear),
  };
}

/**
 * Every deadline the reminder horizon can reach from `today`: the annual
 * returns of the previous and the current fiscal year (the only two the
 * `MAX_REMINDER_LEAD_DAYS` window can touch) plus the user's own dates.
 */
function candidateDeadlines(
  today: string,
  customDeadlines: readonly CustomTaxDeadline[]
): TaxDeadline[] {
  const todayYear = Number(today.slice(0, 4));
  const byKey = new Map<string, TaxDeadline>();

  for (const fiscalYear of [todayYear - 1, todayYear]) {
    const deadline = annualDeadline(fiscalYear);
    byKey.set(deadline.key, deadline);
  }

  for (const custom of customDeadlines) {
    const deadline: TaxDeadline = {
      // The date is part of the key: moving a date to another day is a new
      // deadline and deserves its own reminder.
      key: `custom:${custom.id}:${custom.date}`,
      kind: 'custom',
      label: custom.label,
      // A custom date resolves with the year it falls in: the page groups them
      // by fiscal year and "declarada" is answered per year.
      fiscalYear: Number(custom.date.slice(0, 4)),
      dueDate: custom.date,
    };
    if (!byKey.has(deadline.key)) byKey.set(deadline.key, deadline);
  }

  return Array.from(byKey.values());
}

/**
 * The deadlines inside the reminder horizon, soonest first. This is what the
 * page lists ("faltan N días"), whether or not the reminder window is open yet.
 */
export function upcomingTaxDeadlines(input: {
  today: string;
  settings: TaxReminderSettingsInput | TaxReminderSettings;
}): UpcomingTaxDeadline[] {
  dayKeyToUtcMs(input.today);
  const settings = normalizeTaxReminderSettings(input.settings);
  const declared = new Set(settings.declaredYears);

  return candidateDeadlines(input.today, settings.customDeadlines)
    .map((deadline) => {
      const daysRemaining = daysBetweenDayKeys(input.today, deadline.dueDate);
      return {
        ...deadline,
        daysRemaining,
        isResolved: declared.has(deadline.fiscalYear),
        isReminderDue:
          !declared.has(deadline.fiscalYear) &&
          isWithinLeadWindow(daysRemaining, settings.leadDays) &&
          daysRemaining <= MAX_REMINDER_LEAD_DAYS,
      };
    })
    .filter(
      (deadline) =>
        deadline.daysRemaining >= 0 &&
        deadline.daysRemaining <= MAX_REMINDER_LEAD_DAYS
    )
    .sort(
      (a, b) => a.dueDate.localeCompare(b.dueDate) || a.key.localeCompare(b.key)
    );
}

/** The reminders to send today: inside the lead window and still unresolved. */
export function pendingReminders(input: {
  today: string;
  settings: TaxReminderSettingsInput | TaxReminderSettings;
}): UpcomingTaxDeadline[] {
  return upcomingTaxDeadlines(input).filter(
    (deadline) => deadline.isReminderDue
  );
}

export interface TaxReminderNotification {
  title: string;
  message: string;
  type: 'info';
  action_url: string;
}

/**
 * The one Spanish phrasing of "how far away is it", shared by the notification
 * and by the page so both always say the same thing.
 */
export function formatDaysRemaining(daysRemaining: number): string {
  if (daysRemaining === 0) return 'vence hoy';
  if (daysRemaining === 1) return 'falta 1 día';
  return `faltan ${daysRemaining} días`;
}

/** The in-app notification that announces one deadline. */
export function buildTaxReminderNotification(
  deadline: UpcomingTaxDeadline
): TaxReminderNotification {
  return {
    title: `${deadline.label}: ${formatDaysRemaining(deadline.daysRemaining)}`,
    message: `Vence el ${formatDeadlineDate(
      deadline.dueDate
    )} (año fiscal ${deadline.fiscalYear}). Marca el año como declarado en Impuestos cuando presentes la declaración.`,
    type: 'info',
    action_url: TAX_PAGE_PATH,
  };
}
