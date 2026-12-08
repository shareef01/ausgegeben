import { occurrenceDate, type RecurringTemplate } from '@/services/recurrence';
import { fromMinorUnits, toMinorUnits } from '@/utils/money';

export interface UpcomingOccurrence {
  /** `${templateId}_${date}`: unique per scheduled occurrence. */
  key: string;
  templateId: string;
  date: string;
  amount: number;
  categoryId: string;
  note: string;
}

/** Upper bound per template, so a daily template over a long window stays cheap. */
const MAX_PER_TEMPLATE = 62;

/**
 * Scheduled expense occurrences dated from `fromIso` to `toIso` (inclusive), in date order.
 *
 * Every occurrence in the window counts, not only each template's next date: a weekly bill
 * is due four or five times in 30 days, and the Record card used to show it once, so its
 * "upcoming" total understated what was actually scheduled. Dates come from the same
 * anchored arithmetic the materializer uses (`occurrenceDate`), starting at the template's
 * cursor, so nothing already materialized is counted again.
 */
export function upcomingRecurringExpenses(
  templates: RecurringTemplate[],
  fromIso: string,
  toIso: string,
): { items: UpcomingOccurrence[]; count: number; total: number } {
  const items: UpcomingOccurrence[] = [];
  for (const t of templates) {
    if (!t.enabled || t.transactionType !== 'expense' || !Number.isInteger(t.nextIndex)) continue;
    for (let index = t.nextIndex, n = 0; n < MAX_PER_TEMPLATE; index++, n++) {
      const date = occurrenceDate(t, index);
      if (date === null || date > toIso) break;
      if (date < fromIso) continue; // overdue: catch-up records it, it is not "upcoming"
      items.push({ key: `${t.id}_${date}`, templateId: t.id, date, amount: t.amount, categoryId: t.categoryId, note: t.note });
    }
  }
  items.sort((a, b) => a.date.localeCompare(b.date) || a.templateId.localeCompare(b.templateId));
  const totalMinor = items.reduce((acc, item) => acc + toMinorUnits(item.amount), 0);
  return { items, count: items.length, total: fromMinorUnits(totalMinor) };
}
