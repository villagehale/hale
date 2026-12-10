/**
 * The time layer. HARD rule: a timestamp is NEVER formatted against the server's
 * ambient timezone (Vercel runs UTC) or a per-viewer browser guess on the server
 * render — a 3:12pm feed must not read 7:12pm because the box is in UTC. Every
 * surface that renders a stored instant runs it through here with an EXPLICIT
 * IANA timezone (the family's, loaded server-side), so the same instant reads the
 * same way for every viewer and matches the digest email.
 *
 * Two shapes, deliberately distinct:
 *  - INSTANTS (audit occurredAt, drafted-at, a log's occurredAt): a true point in
 *    time. Formatted in the family's zone — `formatTime` / `formatDateTime` /
 *    `formatWhenPhrase` / `formatLongDate`.
 *  - CALENDAR DATES (a plan's scheduledFor, entered via `<input type="date">` and
 *    stored as UTC-midnight): a bare day, NOT an instant. Formatted with
 *    `formatCalendarDate` in UTC, which round-trips the exact day the parent
 *    typed regardless of any viewer's zone — never shifting it a day.
 *
 * Old dates carry the year (`Jun 11, 2025`) so a stale row can't masquerade as
 * this year; a same-year date omits it (`Jun 11`). "This year" is judged in the
 * same zone the value is rendered in, so a Dec-31-evening row near the UTC year
 * boundary is judged by its local year, not UTC's.
 */

/**
 * Web-render fallback when a caller has no family zone in hand. Signup does not
 * use this: a new parent's zone comes from their postal code. The column default
 * is UTC until that write. This constant is only the render fallback.
 */
export const DEFAULT_TIMEZONE = 'America/Toronto';

const LOCALE = 'en-CA';

function yearIn(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat(LOCALE, { year: 'numeric', timeZone }).format(date);
}

/** True when `date`, rendered in `timeZone`, falls in a different calendar year
 * than `now` — the signal to include the year in the display. */
function isOtherYear(date: Date, timeZone: string, now: Date): boolean {
  return yearIn(date, timeZone) !== yearIn(now, timeZone);
}

/**
 * A stable `YYYY-MM-DD` key for the calendar day `iso` falls on IN `timeZone` —
 * so the trail groups rows by the family's local day, and a 1am-ET row near the
 * UTC boundary groups under its local day, not UTC's. `en-CA` renders ISO order.
 */
export function dayKeyOf(iso: string | Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone,
  }).format(new Date(iso));
}

/**
 * `Thursday, Jun 11` — the human heading for a trail day-group, in the family's
 * zone, with the year on other-year days. Also the trail CSV's date column, so an
 * exported row carries its full day, not just the time.
 */
export function formatDayHeading(
  iso: string | Date,
  timeZone: string,
  now: Date = new Date(),
): string {
  const date = new Date(iso);
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    year: isOtherYear(date, timeZone, now) ? 'numeric' : undefined,
    timeZone,
  }).format(date);
}

/** `HH:MM`, 24-hour, in the family's zone. Trail row time-stamp. */
export function formatTime(iso: string | Date, timeZone: string): string {
  return new Intl.DateTimeFormat(LOCALE, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone,
  }).format(new Date(iso));
}

/** `Mon 5, 15:12` (24-hour), in the family's zone, with the year on other-year
 * dates. Approvals drafted-at. */
export function formatDateTime(
  iso: string | Date,
  timeZone: string,
  now: Date = new Date(),
): string {
  const date = new Date(iso);
  return new Intl.DateTimeFormat(LOCALE, {
    month: 'short',
    day: 'numeric',
    year: isOtherYear(date, timeZone, now) ? 'numeric' : undefined,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone,
  }).format(date);
}

/** `Mon 5, 3:12 p.m.` (12-hour), in the family's zone, with the year on
 * other-year dates. Recent-logs "when" phrase. */
export function formatWhenPhrase(
  iso: string | Date,
  timeZone: string,
  now: Date = new Date(),
): string {
  const date = new Date(iso);
  return new Intl.DateTimeFormat(LOCALE, {
    month: 'short',
    day: 'numeric',
    year: isOtherYear(date, timeZone, now) ? 'numeric' : undefined,
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
  }).format(date);
}

/**
 * `Mon 5` for a bare CALENDAR date stored as UTC-midnight (a `<input type="date">`
 * value), with the year on other-year dates. Formatted in UTC so the day the
 * parent typed round-trips exactly — never shifted by the viewer's offset.
 */
export function formatCalendarDate(iso: string | Date, now: Date = new Date()): string {
  const date = new Date(iso);
  return new Intl.DateTimeFormat(LOCALE, {
    month: 'short',
    day: 'numeric',
    year: isOtherYear(date, 'UTC', now) ? 'numeric' : undefined,
    timeZone: 'UTC',
  }).format(date);
}

/**
 * `Sat, Jul 11` for a bare CALENDAR date — the weekday first, because a parent
 * being offered somewhere to turn up plans against the DAY and would otherwise
 * have to look the date up. UTC for the same reason {@link formatCalendarDate}
 * is: a bare day has no instant, and rendering it west of UTC would name the
 * weekday before.
 */
export function formatCalendarDayLabel(iso: string | Date, now: Date = new Date()): string {
  const date = new Date(iso);
  return new Intl.DateTimeFormat(LOCALE, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: isOtherYear(date, 'UTC', now) ? 'numeric' : undefined,
    timeZone: 'UTC',
  }).format(date);
}

/** The parts of the page-corner long-date stamp, computed in the family's zone so
 * a parent at 11pm ET never sees the server's (UTC) "tomorrow". Lower-cased to the
 * surface's typographic style by the caller. */
export interface LongDateParts {
  weekday: string;
  month: string;
  day: string;
  year: string;
}

/**
 * Coarse "found …" freshness phrase for a discovery run, from its stored instant
 * to `now`: "found today", "found yesterday", "found N days ago". Day-grained (a
 * run's recency reads in days, not minutes), and a future stamp (clock skew) reads
 * "found today". Zone-explicit so the day count is the family's local days, not
 * UTC's — the same reason the rest of this layer takes a timezone.
 */
export function foundStamp(iso: string | Date, timeZone: string, now: Date = new Date()): string {
  const then = new Date(iso);
  const startKey = dayKeyOf(then, timeZone);
  const nowKey = dayKeyOf(now, timeZone);
  const days = Math.floor(
    (Date.parse(`${nowKey}T00:00:00Z`) - Date.parse(`${startKey}T00:00:00Z`)) / 86_400_000,
  );
  if (days <= 0) return 'found today';
  if (days === 1) return 'found yesterday';
  return `found ${days} days ago`;
}

/**
 * The wall clock a decider reads, already in the parent's zone:
 * "Thursday 6:00 PM America/New_York". The model must not convert UTC itself.
 */
export function formatSnapshotLocalNow(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone,
  }).formatToParts(now);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? '';
  return `${pick('weekday')} ${pick('hour')}:${pick('minute')} ${pick('dayPeriod').toUpperCase()} ${timeZone}`;
}

/**
 * "Thu Dec 10 at 3:06 PM" — the registration-open clock a parent is told, in
 * `familyZone`. No year. A zone abbreviation is added only when that zone is
 * not `providerZone`: the clock is already the family's, and the abbreviation
 * is there only so a parent whose zone is not the provider's can see which.
 */
export function formatRegistrationOpen(
  iso: string | Date,
  familyZone: string,
  providerZone: string,
): string {
  const date = new Date(iso);
  const parts = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: familyZone,
  }).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? '';
  const clock = [
    `${pick('weekday')} ${pick('month')} ${pick('day')}`,
    `at ${pick('hour')}:${pick('minute')} ${pick('dayPeriod').toUpperCase()}`,
  ].join(' ');
  if (familyZone === providerZone) return clock;
  const abbr =
    new Intl.DateTimeFormat('en-US', { timeZone: familyZone, timeZoneName: 'short' })
      .formatToParts(date)
      .find((part) => part.type === 'timeZoneName')?.value ?? '';
  return abbr ? `${clock} ${abbr}` : clock;
}

export function formatLongDate(date: Date, timeZone: string): LongDateParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone,
  }).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';
  return {
    weekday: pick('weekday').toLowerCase(),
    month: pick('month').toLowerCase(),
    day: pick('day'),
    year: pick('year'),
  };
}

/** `2h 15m` / `1h` / `45m` / `0m` — a whole-minute duration as hours + minutes. */
export function formatDurationMinutes(min: number): string {
  const hours = Math.floor(min / 60);
  const minutes = min % 60;
  if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h`;
  return `${minutes}m`;
}
