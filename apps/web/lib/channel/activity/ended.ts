import type { ActivityQuery } from './deidentify';
import type { ActivityPick } from './lane';

/**
 * A same-day pick that has already ended is not a pick (VIL-952, Preview Dec 6: a
 * 10:30 am storytime offered as "free today" at 9:45 PM). The day and the clock are the
 * family's own (`today`, `localTime`), never the model's. Only a clock the page wrote
 * unambiguously counts: an am/pm time, a 24-hour time past noon or written with a
 * leading zero, or a French `14 h 30`. "1:00 to 3:00" with no am/pm is left alone, since
 * it could be either half of the day.
 */

const TODAY_WORDS =
  /\b(today|tonight|this (?:morning|afternoon|evening)|aujourd'hui|ce soir|hoy|esta (?:mañana|tarde|noche))\b|今天|今晚|今日/i;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

interface FamilyDay {
  iso: string;
  weekday: string;
  month: number;
  day: number;
}

function familyDay(today: string | undefined): FamilyDay | null {
  const match = today?.match(/^(\d{4})-(\d{2})-(\d{2})\s*\(([A-Za-z]+)\)/);
  if (!match) return null;
  return {
    iso: `${match[1]}-${match[2]}-${match[3]}`,
    weekday: (match[4] as string).toLowerCase(),
    month: Number(match[2]),
    day: Number(match[3]),
  };
}

function minutesOf(clock: string | undefined): number | null {
  const match = clock?.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** The window asks about today on the family's clock. */
export function asksAboutToday(query: Pick<ActivityQuery, 'window' | 'date' | 'today'>): boolean {
  const day = familyDay(query.today);
  if (!day) return false;
  if (query.date === day.iso) return true;
  const window = query.window ?? '';
  return TODAY_WORDS.test(window) || window.includes(day.iso);
}

/** The pick's own `when` says it is on today's date (or "today"), not another day. */
function whenNamesToday(when: string, day: FamilyDay): boolean {
  const text = when.toLowerCase();
  if (TODAY_WORDS.test(text) || text.includes(day.iso)) return true;
  const month = MONTHS[day.month - 1] as string;
  return new RegExp(`\\b${month}[a-z]*\\.?\\s+${day.day}\\b`).test(text);
}

/** Another day named in `when` (a weekday that is not today, or a range): not just today. */
function namesAnotherDay(when: string, day: FamilyDay): boolean {
  const text = when.toLowerCase();
  return WEEKDAYS.some(
    (name) => name !== day.weekday && new RegExp(`\\b${name.slice(0, 3)}`).test(text),
  );
}

/** The latest clock time `when` states unambiguously, in minutes after midnight. */
export function lastClockMinutes(when: string): number | null {
  const times: number[] = [];
  const meridiem =
    /\b(\d{1,2})(?::(\d{2}))?(?:\s*(?:-|–|to)\s*(\d{1,2})(?::(\d{2}))?)?\s*(a\.?\s?m\.?|p\.?\s?m\.?)(?![a-z])/gi;
  for (const match of when.matchAll(meridiem)) {
    const pm = /^p/i.test(match[5] as string);
    const toMinutes = (hour: string, minute: string | undefined) => {
      const h = Number(hour) % 12;
      return (pm ? h + 12 : h) * 60 + Number(minute ?? 0);
    };
    times.push(toMinutes(match[1] as string, match[2]));
    if (match[3] !== undefined) times.push(toMinutes(match[3], match[4]));
  }
  if (times.length === 0) {
    for (const match of when.matchAll(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g)) {
      const hour = match[1] as string;
      if (Number(hour) >= 13 || hour.startsWith('0'))
        times.push(Number(hour) * 60 + Number(match[2]));
    }
    for (const match of when.matchAll(/\b([01]?\d|2[0-3])\s?h\s?([0-5]\d)?\b/g)) {
      times.push(Number(match[1]) * 60 + Number(match[2] ?? 0));
    }
  }
  return times.length === 0 ? null : Math.max(...times);
}

/** True when the pick runs today on the family's clock and its last stated time has passed. */
export function endedToday(pick: Pick<ActivityPick, 'when'>, query: ActivityQuery): boolean {
  const day = familyDay(query.today);
  const now = minutesOf(query.localTime);
  if (!day || now === null || !pick.when) return false;
  const aboutToday =
    whenNamesToday(pick.when, day) || (asksAboutToday(query) && !namesAnotherDay(pick.when, day));
  if (!aboutToday) return false;
  const last = lastClockMinutes(pick.when);
  return last !== null && last <= now;
}

/** The picks minus any that already ended today; the cut is logged by count only. */
export function withoutEndedToday<T extends Pick<ActivityPick, 'when'>>(
  picks: readonly T[],
  query: ActivityQuery,
): T[] {
  const kept = picks.filter((pick) => !endedToday(pick, query));
  if (kept.length < picks.length) {
    console.info(
      { returned: picks.length, kept: kept.length },
      'activity lane: dropped picks that already ended today',
    );
  }
  return kept;
}
