import {
  ANNUAL_ISLR_RETURN_LABEL,
  DEFAULT_REMINDER_LEAD_DAYS,
  MAX_CUSTOM_TAX_DEADLINES,
  MAX_CUSTOM_TAX_DEADLINE_LABEL_LENGTH,
  MAX_REMINDER_LEAD_DAYS,
  TAX_PAGE_PATH,
  annualIslrDueDate,
  buildTaxReminderNotification,
  daysBetweenDayKeys,
  defaultTaxReminderSettings,
  formatDeadlineDate,
  isDayKey,
  isWithinLeadWindow,
  normalizeTaxReminderSettings,
  pendingReminders,
  upcomingTaxDeadlines,
  type TaxReminderSettings,
} from '@/lib/taxes/reminders';

function settings(
  overrides: Partial<TaxReminderSettings> = {}
): TaxReminderSettings {
  return { ...defaultTaxReminderSettings(), ...overrides };
}

describe('annual ISLR deadline', () => {
  it('is due on March 31 of the year after the fiscal year', () => {
    expect(annualIslrDueDate(2026)).toBe('2027-03-31');
    expect(annualIslrDueDate(2027)).toBe('2028-03-31');
    // A leap year must not shift the deadline to April.
    expect(annualIslrDueDate(2028)).toBe('2029-03-31');
  });

  it('counts the days between two day keys', () => {
    // Dec 31 + Jan 31 + Feb 28 + Mar 31 = 90 days of 2027 (not a leap year).
    expect(daysBetweenDayKeys('2026-12-31', '2027-03-31')).toBe(90);
    expect(daysBetweenDayKeys('2027-03-01', '2027-03-31')).toBe(30);
    expect(daysBetweenDayKeys('2028-02-28', '2028-03-31')).toBe(32);
    expect(daysBetweenDayKeys('2027-03-31', '2027-03-31')).toBe(0);
    expect(daysBetweenDayKeys('2027-04-01', '2027-03-31')).toBe(-1);
  });

  it('rejects anything that is not an ISO day key', () => {
    expect(isDayKey('2026-03-31')).toBe(true);
    expect(isDayKey('2026-3-31')).toBe(false);
    expect(isDayKey('31/03/2026')).toBe(false);
    expect(isDayKey('2026-02-30')).toBe(false);
    expect(isDayKey(undefined)).toBe(false);
  });
});

describe('lead window', () => {
  it('includes both boundaries and nothing outside them', () => {
    expect(isWithinLeadWindow(30, 30)).toBe(true);
    expect(isWithinLeadWindow(0, 30)).toBe(true);
    expect(isWithinLeadWindow(31, 30)).toBe(false);
    expect(isWithinLeadWindow(-1, 30)).toBe(false);
  });

  it('treats a zero lead window as "only on the due date"', () => {
    expect(isWithinLeadWindow(0, 0)).toBe(true);
    expect(isWithinLeadWindow(1, 0)).toBe(false);
  });
});

describe('upcoming deadlines from a given today', () => {
  it('returns the annual return of the previous fiscal year inside the window', () => {
    const upcoming = upcomingTaxDeadlines({
      today: '2027-03-01',
      settings: settings({ leadDays: 30 }),
    });

    expect(upcoming).toHaveLength(1);
    expect(upcoming[0]).toMatchObject({
      key: 'islr-annual:2026',
      kind: 'islr-annual',
      label: ANNUAL_ISLR_RETURN_LABEL,
      fiscalYear: 2026,
      dueDate: '2027-03-31',
      daysRemaining: 30,
      isResolved: false,
      isReminderDue: true,
    });
  });

  it('keeps the next deadline listed before the reminder window opens', () => {
    const upcoming = upcomingTaxDeadlines({
      today: '2027-02-28',
      settings: settings({ leadDays: 30 }),
    });

    // 31 days away: still the next deadline, but not reminded yet.
    expect(upcoming).toHaveLength(1);
    expect(upcoming[0].daysRemaining).toBe(31);
    expect(upcoming[0].isReminderDue).toBe(false);
    expect(
      pendingReminders({ today: '2027-02-28', settings: settings() })
    ).toEqual([]);
  });

  it('reminds on the due date and stops the day after', () => {
    const onDueDate = pendingReminders({
      today: '2027-03-31',
      settings: settings({ leadDays: 30 }),
    });
    expect(onDueDate.map((deadline) => deadline.daysRemaining)).toEqual([0]);

    const nextDay = upcomingTaxDeadlines({
      today: '2027-04-01',
      settings: settings({ leadDays: 30 }),
    });
    expect(nextDay).toEqual([]);
  });

  it('rolls into the next fiscal year when the lead window is long enough', () => {
    // 2026-12-31 is exactly 90 days before 2027-03-31.
    const longWindow = upcomingTaxDeadlines({
      today: '2026-12-31',
      settings: settings({ leadDays: MAX_REMINDER_LEAD_DAYS }),
    });
    expect(longWindow.map((deadline) => deadline.key)).toEqual([
      'islr-annual:2026',
    ]);
    expect(longWindow[0].daysRemaining).toBe(90);

    const shortWindow = upcomingTaxDeadlines({
      today: '2026-12-31',
      settings: settings({ leadDays: MAX_REMINDER_LEAD_DAYS - 1 }),
    });
    expect(shortWindow.map((deadline) => deadline.isReminderDue)).toEqual([
      false,
    ]);
  });

  it('drops a fiscal year once the user marked its return as declared', () => {
    const declared = settings({ leadDays: 30, declaredYears: [2026] });
    expect(
      pendingReminders({ today: '2027-03-20', settings: declared })
    ).toEqual([]);

    // The same deadline still shows up as resolved, so the user sees it.
    const upcoming = upcomingTaxDeadlines({
      today: '2027-03-20',
      settings: declared,
    });
    expect(upcoming[0]).toMatchObject({
      isResolved: true,
      isReminderDue: false,
    });

    // A different declared year changes nothing.
    expect(
      pendingReminders({
        today: '2027-03-20',
        settings: settings({ leadDays: 30, declaredYears: [2025] }),
      })
    ).toHaveLength(1);
  });

  it('adds the user-configured dates to the same list', () => {
    const custom = settings({
      leadDays: 10,
      customDeadlines: [
        { id: 'advance', label: 'Anticipo de ISLR', date: '2027-03-05' },
        { id: 'past', label: 'Pago viejo', date: '2026-06-15' },
        { id: 'far', label: 'Declaración definitiva', date: '2027-09-30' },
      ],
    });

    const upcoming = upcomingTaxDeadlines({
      today: '2027-03-01',
      settings: custom,
    });
    expect(upcoming.map((deadline) => deadline.key)).toEqual([
      'custom:advance:2027-03-05',
      'islr-annual:2026',
    ]);
    expect(upcoming[0]).toMatchObject({
      kind: 'custom',
      label: 'Anticipo de ISLR',
      dueDate: '2027-03-05',
      fiscalYear: 2027,
      daysRemaining: 4,
      isReminderDue: true,
    });
    // 31 days away: not reminded yet.
    expect(upcoming[1].isReminderDue).toBe(false);

    const pending = pendingReminders({ today: '2027-03-01', settings: custom });
    expect(pending.map((deadline) => deadline.label)).toEqual([
      'Anticipo de ISLR',
    ]);
  });

  it('resolves a custom date with the fiscal year of its own date', () => {
    const declared = settings({
      leadDays: 30,
      declaredYears: [2027],
      customDeadlines: [
        { id: 'advance', label: 'Anticipo de ISLR', date: '2027-03-05' },
      ],
    });

    expect(
      pendingReminders({ today: '2027-03-01', settings: declared }).map(
        (deadline) => deadline.key
      )
    ).toEqual(['islr-annual:2026']);
  });

  it('gives every deadline of the same year a distinct reminder key', () => {
    const today = '2027-03-20';
    const upcoming = upcomingTaxDeadlines({
      today,
      settings: settings({
        leadDays: 30,
        customDeadlines: [
          { id: 'advance', label: 'Anticipo', date: '2027-03-25' },
        ],
      }),
    });

    const keys = upcoming.map((deadline) => deadline.key);
    expect(new Set(keys).size).toBe(keys.length);
    // The key is stable for the same deadline and year, which is what makes the
    // reminder insert idempotent across runs.
    expect(
      upcomingTaxDeadlines({
        today,
        settings: settings({
          leadDays: 30,
          customDeadlines: [
            { id: 'advance', label: 'Anticipo', date: '2027-03-25' },
          ],
        }),
      }).map((deadline) => deadline.key)
    ).toEqual(keys);
  });
});

describe('reminder settings', () => {
  it('defaults to fifteen days of lead time and no custom dates', () => {
    expect(defaultTaxReminderSettings()).toEqual({
      leadDays: DEFAULT_REMINDER_LEAD_DAYS,
      customDeadlines: [],
      declaredYears: [],
    });
  });

  it('clamps the lead days and drops unusable stored values', () => {
    expect(normalizeTaxReminderSettings({ leadDays: 0 }).leadDays).toBe(1);
    expect(normalizeTaxReminderSettings({ leadDays: 999 }).leadDays).toBe(
      MAX_REMINDER_LEAD_DAYS
    );
    expect(normalizeTaxReminderSettings({ leadDays: 12.7 }).leadDays).toBe(13);
    expect(normalizeTaxReminderSettings({ leadDays: null }).leadDays).toBe(
      DEFAULT_REMINDER_LEAD_DAYS
    );
  });

  it('keeps only deadline-shaped custom dates, deduped by id', () => {
    const normalized = normalizeTaxReminderSettings({
      customDeadlines: [
        { id: 'a', label: '  Anticipo  ', date: '2027-03-05' },
        { id: 'a', label: 'Duplicado', date: '2027-04-05' },
        { id: 'b', label: '', date: '2027-05-05' },
        { id: 'c', label: 'Sin fecha', date: 'marzo' },
        { id: 'd', label: 'Fecha imposible', date: '2027-02-30' },
        'no soy una fecha',
      ],
    });

    expect(normalized.customDeadlines).toEqual([
      { id: 'a', label: 'Anticipo', date: '2027-03-05' },
    ]);
  });

  it('keeps declared years as positive integers, newest first', () => {
    const normalized = normalizeTaxReminderSettings({
      // The column is integer[], so a year that is not a whole number can only
      // come from tampered data: it is dropped instead of being rounded into a
      // year the user never declared.
      declaredYears: [2025, 2025, 2027, 0, -3, 2026, 2026.5, 'x'],
    });

    expect(normalized.declaredYears).toEqual([2027, 2026, 2025]);
  });
});

describe('custom deadline limits', () => {
  it('keeps at most twenty custom dates per user', () => {
    const customDeadlines = Array.from({ length: 30 }, (_, index) => ({
      id: `deadline-${index}`,
      label: `Fecha ${index}`,
      date: `2027-03-${String(index + 1).padStart(2, '0')}`,
    }));

    expect(
      normalizeTaxReminderSettings({ customDeadlines }).customDeadlines
    ).toHaveLength(MAX_CUSTOM_TAX_DEADLINES);
  });

  it('truncates a label longer than the stored limit', () => {
    const [deadline] = normalizeTaxReminderSettings({
      customDeadlines: [
        { id: 'a', label: 'x'.repeat(200), date: '2027-03-05' },
      ],
    }).customDeadlines;

    expect(deadline.label).toHaveLength(MAX_CUSTOM_TAX_DEADLINE_LABEL_LENGTH);
  });
});

describe('reminder copy', () => {
  it('builds a Spanish in-app notification that links to the taxes page', () => {
    const [deadline] = pendingReminders({
      today: '2027-03-16',
      settings: settings({ leadDays: 30 }),
    });

    const notification = buildTaxReminderNotification(deadline);

    expect(notification.title).toContain(ANNUAL_ISLR_RETURN_LABEL);
    expect(notification.title).toContain('15 días');
    expect(notification.message).toContain('31 de marzo de 2027');
    expect(notification.message).toContain('2026');
    expect(notification.type).toBe('info');
    expect(notification.action_url).toBe(TAX_PAGE_PATH);
  });

  it('says "vence hoy" on the due date instead of "quedan 0 días"', () => {
    const [deadline] = pendingReminders({
      today: '2027-03-31',
      settings: settings({ leadDays: 30 }),
    });

    expect(buildTaxReminderNotification(deadline).title).toContain('vence hoy');
  });

  it('formats a day key in Spanish', () => {
    expect(formatDeadlineDate('2027-03-31')).toBe('31 de marzo de 2027');
    expect(formatDeadlineDate('2027-01-05')).toBe('5 de enero de 2027');
  });
});
