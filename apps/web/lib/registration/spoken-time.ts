import { openTimeIsPublished } from './sequence/schedule';

/** Intl's narrow no-break space is not GSM-7. Kept here so this module does not
 * import the radar decider (that decider speaks openings through this file). */
function asciiSpaces(text: string): string {
  return text.replace(/[   ]/g, ' ');
}

/**
 * The clock a parent may be told for an opening, or null when the instant is the
 * start of a local day. A date the page printed with no time is stored that way,
 * and naming it "12:00 a.m." or midnight states a minute nobody published.
 *
 * On the hour the minute is dropped (`7 a.m.`). A minute the page printed stays
 * (`6:30 a.m.`).
 */
export function spokenOpeningClock(instant: Date, timeZone: string): string | null {
  if (!openTimeIsPublished(instant, timeZone)) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
  }).formatToParts(instant);
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? '';
  const minute = pick('minute');
  const clock =
    minute === '00'
      ? `${pick('hour')} ${pick('dayPeriod')}`
      : `${pick('hour')}:${minute} ${pick('dayPeriod')}`;
  return asciiSpaces(clock);
}

/**
 * `Tue Dec 8 at 7 a.m.` — the weekday, the date, and the printed clock, in the
 * page's zone. The year is carried only when it is not the year of `now`.
 */
export function spokenOpeningWhen(instant: Date, timeZone: string, now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone,
  }).formatToParts(instant);
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? '';
  const yearNow = new Intl.DateTimeFormat('en-CA', { year: 'numeric', timeZone }).format(now);
  const year = pick('year') === yearNow ? '' : `, ${pick('year')}`;
  const date = `${pick('weekday')} ${pick('month')} ${pick('day')}${year}`;
  const clock = spokenOpeningClock(instant, timeZone);
  return asciiSpaces(clock === null ? date : `${date} at ${clock}`);
}

/** A draft that states a midnight clock. A date-only opening never published one. */
const UNPUBLISHED_MIDNIGHT = /\b12(?::00)?\s*a\.?\s*m\.?\b|\bmidnight\b/i;

export function statesUnpublishedMidnight(text: string): boolean {
  return UNPUBLISHED_MIDNIGHT.test(text);
}

/**
 * Refuse a draft that speaks midnight when every opening clock handed to the
 * writer was null. A text that was given a real clock is not this check: that
 * clock is what the writer was told to say.
 */
export function unpublishedMidnightRefusal(
  body: string,
  clocks: readonly (string | null)[],
): 'unpublished_midnight' | null {
  if (clocks.length === 0 || clocks.some((clock) => clock !== null)) return null;
  return statesUnpublishedMidnight(body) ? 'unpublished_midnight' : null;
}

/**
 * What a registration draft is allowed to call the opening. `opensOn` and `alsoOn`
 * are English written dates (`Tuesday, December 8, 2026`). `nowDate` is the send,
 * in the same shape. `clocks` are the printed opening clocks only — never the
 * send time.
 */
export interface OpeningStatementFacts {
  opensOn?: string | null;
  alsoOn?: string | null;
  nowDate?: string | null;
  clocks: readonly (string | null | undefined)[];
}

const WEEKDAYS: readonly { name: string; index: number }[] = [
  ['sunday', 'dimanche'],
  ['monday', 'lundi'],
  ['tuesday', 'mardi'],
  ['wednesday', 'mercredi'],
  ['thursday', 'jeudi'],
  ['friday', 'vendredi'],
  ['saturday', 'samedi'],
].flatMap((names, index) => names.map((name) => ({ name, index })));

const MONTHS: Readonly<Record<string, number>> = {
  january: 1,
  jan: 1,
  janvier: 1,
  february: 2,
  feb: 2,
  février: 2,
  fevrier: 2,
  march: 3,
  mar: 3,
  mars: 3,
  april: 4,
  apr: 4,
  avril: 4,
  may: 5,
  mai: 5,
  june: 6,
  jun: 6,
  juin: 6,
  july: 7,
  jul: 7,
  juillet: 7,
  august: 8,
  aug: 8,
  août: 8,
  aout: 8,
  september: 9,
  sep: 9,
  sept: 9,
  septembre: 9,
  october: 10,
  oct: 10,
  octobre: 10,
  november: 11,
  nov: 11,
  novembre: 11,
  december: 12,
  dec: 12,
  décembre: 12,
  decembre: 12,
};

interface CalendarDay {
  weekday: number;
  month: number;
  day: number;
  year: number | null;
}

function calendarDay(text: string): CalendarDay | null {
  const weekday = WEEKDAYS.map((entry) => entry.name).join('|');
  const month = Object.keys(MONTHS).join('|');
  const match = new RegExp(
    `\\b(${weekday})\\b,?\\s+(${month})\\.?\\s+(\\d{1,2})\\b(?:,?\\s+(\\d{4}))?`,
    'i',
  ).exec(text);
  if (!match || !match[1] || !match[2] || !match[3]) return null;
  const found = WEEKDAYS.find((entry) => entry.name === match[1]?.toLowerCase());
  const monthNumber = MONTHS[match[2].toLowerCase()];
  if (!found || monthNumber === undefined) return null;
  const day = Number(match[3]);
  if (day < 1 || day > 31) return null;
  return {
    weekday: found.index,
    month: monthNumber,
    day,
    year: match[4] ? Number(match[4]) : null,
  };
}

function ymd(day: CalendarDay): string | null {
  if (day.year === null) return null;
  return `${day.year}-${String(day.month).padStart(2, '0')}-${String(day.day).padStart(2, '0')}`;
}

function shiftDay(iso: string, days: number): string {
  const [year, month, day] = iso.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function clockMinutes(hour: number, minute: number, period: string | undefined): number | null {
  if (hour > 23 || minute > 59) return null;
  if (!period) return hour * 60 + minute;
  const meridiem = period.replace(/\./g, '').replace(/\s/g, '').toLowerCase();
  if (hour < 1 || hour > 12) return null;
  const normalized = hour % 12;
  return (meridiem === 'pm' ? normalized + 12 : normalized) * 60 + minute;
}

/** Every clock a draft states, as minutes from midnight. `4:14 in the afternoon`
 * is the afternoon reading. A colon with no meridiem is the morning reading. */
function clocksIn(text: string): number[] {
  const found: number[] = [];
  const pattern = /\b(\d{1,2})(?::(\d{2}))?\s*(a\.?\s*m\.?|p\.?\s*m\.?)\b|\b(\d{1,2}):(\d{2})\b/gi;
  for (const match of text.matchAll(pattern)) {
    const hour = Number(match[1] ?? match[4]);
    const minute = Number(match[2] ?? match[5] ?? 0);
    const period = match[3];
    if (period) {
      const minutes = clockMinutes(hour, minute, period);
      if (minutes !== null) found.push(minutes);
      continue;
    }
    const after = text.slice(match.index ?? 0, (match.index ?? 0) + match[0].length + 24);
    const afternoon = /\b(afternoon|evening|tonight)\b/i.test(after);
    const asIs = clockMinutes(hour, minute, undefined);
    const shifted =
      afternoon && hour >= 1 && hour <= 11 ? clockMinutes(hour + 12, minute, undefined) : null;
    if (shifted !== null) found.push(shifted);
    else if (asIs !== null) found.push(asIs);
  }
  return found;
}

function allowedDays(facts: OpeningStatementFacts): CalendarDay[] {
  return [facts.opensOn, facts.alsoOn].flatMap((value) => {
    const day = value ? calendarDay(value) : null;
    return day ? [day] : [];
  });
}

/**
 * A draft that names a day or a clock the window was not given. The send time is
 * not an opening, and a date-only window has no clock to restate.
 */
export function openingStatementRefusals(
  body: string,
  facts: OpeningStatementFacts,
): Array<'opening_day' | 'opening_clock'> {
  const found: Array<'opening_day' | 'opening_clock'> = [];
  const days = allowedDays(facts);
  if (days.length > 0 && dayDisagrees(body, days, facts.nowDate ?? null)) found.push('opening_day');
  const handed = facts.clocks.flatMap((clock) => (clock ? clocksIn(clock) : []));
  const stated = clocksIn(body);
  if (stated.some((minutes) => !handed.includes(minutes))) found.push('opening_clock');
  return found;
}

function dayDisagrees(body: string, days: readonly CalendarDay[], nowDate: string | null): boolean {
  const weekdays = new Set(days.map((day) => day.weekday));
  for (const match of body.matchAll(
    new RegExp(`\\b(${WEEKDAYS.map((entry) => entry.name).join('|')})\\b`, 'gi'),
  )) {
    const found = WEEKDAYS.find((entry) => entry.name === match[1]?.toLowerCase());
    if (found && !weekdays.has(found.index)) return true;
  }
  const monthNames = Object.keys(MONTHS).join('|');
  const dated = new RegExp(
    `\\b(${monthNames})\\.?\\s+(\\d{1,2})\\b|\\b(\\d{1,2})\\s+(${monthNames})\\b`,
    'gi',
  );
  for (const match of body.matchAll(dated)) {
    const monthName = (match[1] ?? match[4] ?? '').toLowerCase();
    const day = Number(match[2] ?? match[3]);
    const month = MONTHS[monthName];
    if (month === undefined) continue;
    if (!days.some((opening) => opening.month === month && opening.day === day)) return true;
  }
  const now = nowDate ? calendarDay(nowDate) : null;
  const nowIso = now ? ymd(now) : null;
  if (nowIso === null) return false;
  const openingIsos = days.flatMap((day) => {
    const iso = ymd({ ...day, year: day.year ?? now?.year ?? null });
    return iso ? [iso] : [];
  });
  if (/\b(tomorrow|demain)\b/i.test(body) && !openingIsos.includes(shiftDay(nowIso, 1))) {
    return true;
  }
  if (/\b(today|aujourd'hui)\b/i.test(body) && !openingIsos.includes(nowIso)) return true;
  return false;
}

/** True when a verified date is the read's own local minute. That instant is when
 * the page was read, not an opening the page printed. A date with no time is not
 * this: the day can still be the page's. */
export function dateCopiesReadStamp(
  date: { date: string; time: string | null },
  checkedAt: Date,
  timeZone: string,
): boolean {
  if (date.time === null) return false;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(checkedAt);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? '';
  const day = `${part('year')}-${part('month')}-${part('day')}`;
  const clock = `${part('hour')}:${part('minute')}`;
  return date.date === day && date.time === clock;
}

/** True when two instants are the same minute. A window whose open is its own
 * read or insert time has no printed clock. */
export function sameMinute(left: Date, right: Date): boolean {
  return Math.abs(left.getTime() - right.getTime()) < 60_000;
}
