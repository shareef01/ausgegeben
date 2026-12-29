import type { AnalyticsPeriodOption } from '@/models/types';
import { localeTag, t, type Locale } from '@/i18n';
import { usePreferencesStore } from '@/services/preferencesStore';

function monthRange(year: number, month: number): [number, number] {
  const start = new Date(year, month, 1, 0, 0, 0, 0).getTime();
  const end = new Date(year, month + 1, 1, 0, 0, 0, 0).getTime();
  return [start, end];
}

function resolveLocale(locale?: Locale): string {
  const loc = locale ?? usePreferencesStore.getState().locale;
  return localeTag(loc);
}

function monthTitle(millis: number, locale?: Locale): string {
  return new Intl.DateTimeFormat(resolveLocale(locale), { month: 'long', year: 'numeric' }).format(new Date(millis));
}

function monthStorageKey(year: number, month: number): string {
  return `month:${year}-${String(month + 1).padStart(2, '0')}`;
}

export function thisMonthRange(now = Date.now()): [number, number] {
  const d = new Date(now);
  return monthRange(d.getFullYear(), d.getMonth());
}

/** True when [dateMillis] falls in the local calendar month containing [now]. */
export function isInThisMonth(dateMillis: number, now = Date.now()): boolean {
  const [start, end] = thisMonthRange(now);
  return dateMillis >= start && dateMillis < end;
}

export function analyticsPeriodOptions(
  monthsBack = 14,
  now = Date.now(),
  locale?: Locale,
): AnalyticsPeriodOption[] {
  const cal = new Date(now);
  cal.setDate(1);
  cal.setHours(0, 0, 0, 0);
  const options: AnalyticsPeriodOption[] = [
    { label: t('periodAllTime'), storageKey: 'all_time', rangeMillis: null },
  ];

  for (let i = 0; i < monthsBack; i++) {
    const year = cal.getFullYear();
    const month = cal.getMonth();
    const range = monthRange(year, month);
    options.push({
      label: monthTitle(range[0], locale),
      storageKey: monthStorageKey(year, month),
      rangeMillis: range,
    });
    cal.setMonth(cal.getMonth() - 1);
  }

  return options;
}

/**
 * Map legacy keys ('this_month' / 'last_month') to their concrete month key so
 * the period picker can mark the matching option as selected. Unknown keys pass
 * through unchanged.
 */
export function normalizeAnalyticsPeriodKey(storageKey: string, now = Date.now()): string {
  const d = new Date(now);
  if (storageKey === 'this_month') return monthStorageKey(d.getFullYear(), d.getMonth());
  if (storageKey === 'last_month') {
    const prev = new Date(d.getFullYear(), d.getMonth() - 1, 1);
    return monthStorageKey(prev.getFullYear(), prev.getMonth());
  }
  return storageKey;
}

export function analyticsDateRangeMillis(storageKey: string, now = Date.now()): [number, number] | null {
  if (storageKey === 'all_time') return null;
  if (storageKey === 'this_month') return thisMonthRange(now);
  if (storageKey === 'last_month') {
    const d = new Date(now);
    const prev = new Date(d.getFullYear(), d.getMonth() - 1, 1);
    return monthRange(prev.getFullYear(), prev.getMonth());
  }
  if (storageKey.startsWith('month:')) {
    const [, ym] = storageKey.split('month:');
    const [y, m] = ym.split('-').map(Number);
    if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) return thisMonthRange(now);
    return monthRange(y, m - 1);
  }
  return thisMonthRange(now);
}

export function previousPeriodRange(
  storageKey: string,
  now = Date.now(),
): { storageKey: string; rangeMillis: [number, number]; toDate: boolean } | null {
  if (storageKey === 'all_time') return null;
  const normalized = normalizeAnalyticsPeriodKey(storageKey, now);
  if (!normalized.startsWith('month:')) return null;
  const [, ym] = normalized.split('month:');
  const [y, m] = ym.split('-').map(Number);
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) return null;
  const priorYear = m === 1 ? y - 1 : y;
  const priorMonth = m === 1 ? 12 : m - 1;
  const priorKey = monthStorageKey(priorYear, priorMonth - 1);
  const priorRange = monthRange(priorYear, priorMonth - 1);
  // A month still in progress is compared with the same days of the prior month
  // (1–7 Nov vs 1–7 Oct), not the whole prior month — otherwise every early-month
  // view reports a large drop in spending that hasn't happened.
  const today = new Date(now);
  const inProgress = today.getFullYear() === y && today.getMonth() === m - 1;
  if (!inProgress) return { storageKey: priorKey, rangeMillis: priorRange, toDate: false };
  const sameDayEnd = new Date(priorYear, priorMonth - 1, today.getDate() + 1, 0, 0, 0, 0).getTime();
  return {
    storageKey: priorKey,
    rangeMillis: [priorRange[0], Math.min(sameDayEnd, priorRange[1])],
    toDate: true,
  };
}

export function formatDateLabel(millis: number, locale?: Locale): string {
  return new Intl.DateTimeFormat(resolveLocale(locale), { weekday: 'short', day: '2-digit', month: 'short' }).format(new Date(millis));
}

/** With the year, for dates that can be long ago. */
export function formatFullDate(millis: number, locale?: Locale): string {
  return new Intl.DateTimeFormat(resolveLocale(locale), { day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(millis));
}

export function formatTime(millis: number, locale?: Locale): string {
  return new Intl.DateTimeFormat(resolveLocale(locale), { hour: '2-digit', minute: '2-digit' }).format(new Date(millis));
}

export function dayKey(millis: number): string {
  const d = new Date(millis);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** e.g. "Today, 14:32" · "Yesterday, 09:15" · "Mon, 14:32" */
export function formatRelativeTimestamp(millis: number, locale?: Locale, now = Date.now()): string {
  const time = formatTime(millis, locale);
  const day = dayKey(millis);
  const today = dayKey(now);
  if (day === today) return `${t('timeToday')}, ${time}`;

  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === dayKey(yesterday.getTime())) return `${t('timeYesterday')}, ${time}`;

  const weekAgo = now - 7 * 86_400_000;
  if (millis >= weekAgo && millis <= now) {
    const weekday = new Intl.DateTimeFormat(resolveLocale(locale), { weekday: 'short' }).format(new Date(millis));
    return `${weekday}, ${time}`;
  }

  return `${formatDateLabel(millis, locale)}, ${time}`;
}

/** Local midnight offset by calendar days, including across daylight-saving changes. */
export function localDayStartMillis(millis: number, days = 0): number {
  const date = new Date(millis);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime();
}

/** `yyyy-mm-dd` of the local calendar day of [millis], for `<input type="date">`. */
export function toDateInputValue(millis: number): string {
  const d = new Date(millis);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * The `yyyy-mm-dd` day from a date input at the local time of day of [timeOfDayFromMillis],
 * so changing only the date keeps the transaction's original time (Android's withLocalTimeOfDay).
 */
export function withDateInputValue(value: string, timeOfDayFromMillis: number): number {
  const [y, m, d] = value.split('-').map(Number);
  const time = new Date(timeOfDayFromMillis);
  return new Date(y, m - 1, d, time.getHours(), time.getMinutes(), time.getSeconds(), time.getMilliseconds()).getTime();
}
