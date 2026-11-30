import { addDaysToKey, dayKeyIn, zonedLocalInstant } from '~/lib/plan/spine';
import { WEEKDAYS, type Weekday, weekdayOf } from './coach/weekday';

/**
 * VIL-792 · the one date a page states, read by code off the line the photo read copied
 * from it (`PhotoFacts.whenText`). The coach proposes a day and a time; this is what they
 * must equal, so it reads a printed format and guesses nothing: a second date, a date the
 * named weekday contradicts, a clock with no am/pm, or anything else left on the line once
 * the one date, its weekday and its clock are read ("until", "every", "RSVP by", another
 * time zone, a price) is a named refusal and Hale asks. It never reads a parent's words.
 */

export type PageDateRefusal =
  /** No calendar date: nothing, or only a weekday. */
  | 'no_date'
  /** More than one date: two dates, or the two ends of a range. */
  | 'several_dates'
  /** A date with no clock: an all-day date. */
  | 'no_time'
  /** Digits, a clock or words code cannot place. */
  | 'unclear'
  | 'weekday_mismatch'
  | 'past'
  | 'too_far';

export type PageDate =
  | { status: 'read'; date: string; weekday: Weekday; times: string[] }
  | { status: 'refused'; reason: PageDateRefusal };

/** A date printed without a year is its next occurrence, unless that is this far off: a
 * November page kept until December is about the November that has passed. */
export const YEARLESS_HORIZON_DAYS = 180;
/** A page about a date further off than this is not read as an appointment. */
export const PAGE_DATE_HORIZON_DAYS = 400;

/** The languages a page's month and weekday names are read in. A page in another one
 * still reads when its date is all digits (2026-12-18, 12月18日). */
const LOCALES = ['en-CA', 'fr-CA', 'es-US'] as const;

function fold(text: string): string {
  return text
    .normalize('NFKC')
    .normalize('NFKD')
    .replace(/[\p{M}\p{Cf}]/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

interface Calendar {
  months: ReadonlyMap<string, number>;
  weekdays: ReadonlyMap<string, number>;
  date: RegExp;
}

function names(locale: string, days: Date[], part: 'month' | 'weekday'): Map<string, number> {
  const found = new Map<string, number>();
  for (const style of ['long', 'short'] as const) {
    const format = new Intl.DateTimeFormat(locale, { [part]: style, timeZone: 'UTC' });
    days.forEach((day, index) => found.set(fold(format.format(day)).replace(/\.$/, ''), index));
  }
  return found;
}

function calendarFor(locale: string): Calendar {
  const months = names(
    locale,
    Array.from({ length: 12 }, (_, month) => new Date(Date.UTC(2026, month, 15))),
    'month',
  );
  // November 1, 2026 is a Sunday.
  const weekdays = names(
    locale,
    Array.from({ length: 7 }, (_, day) => new Date(Date.UTC(2026, 10, 1 + day))),
    'weekday',
  );
  const month = [...months.keys()].sort((a, b) => b.length - a.length).join('|');
  const ordinal = '(?:st|nd|rd|th|er)?(?!\\p{L})';
  const year = '(?:,? (?:de )?(\\d{4})(?!\\d))?';
  return {
    months,
    weekdays,
    date: new RegExp(
      [
        // 2026-12-18
        '(?<!\\d)(\\d{4})-(\\d{2})-(\\d{2})(?!\\d)',
        // 2026年12月18日
        '(?:(?<!\\d)(\\d{4})年 ?)?(?<!\\d)(\\d{1,2})月 ?(\\d{1,2})[日号號]',
        // December 18th, 2026
        `(?<!\\p{L})(${month})(?!\\p{L})\\.? (\\d{1,2})(?!\\d|:\\d| ?h(?!\\p{L})| ?[ap]\\.? ?m(?!\\p{L}))${ordinal}${year}`,
        // 18 de diciembre de 2026
        `(?<![\\d:])(\\d{1,2})${ordinal} (?:of |de )?(${month})(?!\\p{L})\\.?${year}`,
      ].join('|'),
      'gu',
    ),
  };
}

let calendars: Calendar[] | null = null;

/** Stand where a date and the clocks were read out, so what is left is what was not read. */
const DATE = '␟';
const TIME = '␞';

/** A one or two digit number and whatever makes it a clock. */
const CLOCK =
  /(?<![\d:.])(\d{1,2})(?:([:.])(\d{2})(?!\d)| ?h(?:(?= )| ?(\d{2})(?!\d))?(?!\p{L}))?(?: ?([ap])\.? ?m(?!\p{L})\.?)?(?![\d:])/gu;
/** What joins the two clocks of one sitting ("6:30 to 8 pm", "18 h - 20 h"). */
const UNTIL = /^ ?(?:-|–|—|to|until|till|a|hasta) ?$/u;
/** What joins two showings on one day. "et" does only between clocks written the French
 * way: after "7 pm" it may be Eastern Time. */
const ALSO = /^ ?(?:,|&|(?:, )?(?:and|y)) ?$/u;
const ALSO_FRENCH = /^ ?et ?$/u;
/** What may stand around one date and its clocks and say nothing more about them. */
const LEADS_TO_DATE = new RegExp(`(?<!\\p{L})(?:(?:on|the|le|el) )+(?=${DATE})`, 'gu');
const LEADS_TO_TIME = new RegExp(`(?<!\\p{L})(?:at|a(?: las?)?) ?(?=${TIME})`, 'gu');
const LEADS_TO_HOURS = new RegExp(`(?<!\\p{L})(?:from|de|desde) (?=${TIME})`, 'gu');
const NOTHING_MORE = new RegExp(`^(?!.*\\.\\.)[ ${DATE}${TIME}.,;:|•·@()]*$`, 'u');
/** With its year written, a date cannot be joined to a clock as a span of days. */
const DASH_AFTER_YEAR = new RegExp(`${DATE} [-–—] (?=\\d)`, 'u');

interface Clock {
  hour: number;
  minute: number;
  half: 'a' | 'p' | null;
  /** Written as a 24-hour clock, so it needs no am/pm. */
  full: boolean;
  french: boolean;
  start: number;
  end: number;
}

function minutesOf(clock: Clock, half: Clock['half']): number | null {
  if (clock.minute > 59) return null;
  if (half === null) return clock.hour > 23 ? null : clock.hour * 60 + clock.minute;
  if (clock.hour < 1 || clock.hour > 12) return null;
  return ((clock.hour % 12) + (half === 'p' ? 12 : 0)) * 60 + clock.minute;
}

interface Clocks {
  times: string[];
  /** The text with the clocks, and what joins them, read out. */
  rest: string;
  hours: boolean;
}

function readClocks(text: string): Clocks | 'no_time' | 'unclear' {
  const clocks: Clock[] = [...text.matchAll(CLOCK)].map((match) => {
    const [whole, hour, point, minute, frenchMinute, half] = match;
    const french = /h/u.test(whole);
    return {
      hour: Number(hour),
      minute: Number(minute ?? frenchMinute ?? 0),
      half: (half as 'a' | 'p' | undefined) ?? null,
      // "20.15" is as likely a price.
      full: half === undefined && (french || (point === ':' && Number(hour) > 12)),
      french,
      start: match.index,
      end: match.index + whole.length,
    };
  });
  if (/\d/u.test(text.replace(CLOCK, TIME))) return 'unclear';
  const [first] = clocks;
  if (!first) return 'no_time';

  const starts: number[] = [];
  let hours = false;
  for (let at = 0; at < clocks.length; at += 1) {
    const clock = clocks[at] as Clock;
    const before = clocks[at - 1];
    if (before) {
      const gap = text.slice(before.end, clock.start);
      const also = ALSO.test(gap) || (before.french && clock.french && ALSO_FRENCH.test(gap));
      // Two ways of writing one: "7 pm, 2h" is a clock and how long it lasts.
      if (!also || before.french !== clock.french) return 'unclear';
    }
    const next = clocks[at + 1];
    const until = next !== undefined && UNTIL.test(text.slice(clock.end, next.start));
    const end = until ? minutesOf(next, next.full ? null : next.half) : null;
    if (until && (end === null || (!next.full && next.half === null))) return 'unclear';
    let start: number | null = null;
    if (clock.half !== null || clock.full) {
      start = minutesOf(clock, clock.half);
    } else if (end !== null && next?.half) {
      // "6:30 to 8 pm" starts in the afternoon; "11 to 1 pm" starts in the morning.
      const same = minutesOf(clock, next.half);
      const morning = next.half === 'p' ? minutesOf(clock, 'a') : null;
      start = same !== null && same < end ? same : morning;
    }
    if (start === null) return 'unclear';
    if (end !== null) {
      if (start >= end) return 'unclear';
      at += 1;
      hours = true;
    }
    const earlier = starts.at(-1);
    if (earlier !== undefined && start < earlier) return 'unclear';
    starts.push(start);
  }
  const last = clocks[clocks.length - 1] as Clock;
  return {
    times: starts.map(
      (minutes) =>
        `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`,
    ),
    rest: `${text.slice(0, first.start)}${TIME}${text.slice(last.end)}`,
    hours,
  };
}

/** What the family's own zone is called at that instant: EST, ET and HNE for Toronto. */
function zoneNames(at: Date, timeZone: string): string[] {
  return LOCALES.flatMap((locale) =>
    (['short', 'shortGeneric'] as const).flatMap((timeZoneName) =>
      new Intl.DateTimeFormat(locale, { timeZone, timeZoneName })
        .formatToParts(at)
        .flatMap((part) => (part.type === 'timeZoneName' ? fold(part.value) : [])),
    ),
  );
}

/** Whether the line says nothing but the one date, its weekday and its clocks. */
function nothingMore(clocks: Clocks, zones: string[], weekdays: ReadonlyMap<string, number>) {
  const left = clocks.rest
    .replace(new RegExp(`${TIME} ?\\(?(\\p{L}+)`, 'u'), (whole, word: string) =>
      zones.includes(word) ? TIME : whole,
    )
    .replace(/\p{L}+/gu, (word) => (weekdays.has(word) ? DATE : word))
    .replace(LEADS_TO_DATE, '')
    .replace(LEADS_TO_TIME, '')
    .replace(LEADS_TO_HOURS, (lead) => (clocks.hours ? '' : lead));
  return NOTHING_MORE.test(left);
}

type Stated = { month: number; day: number; year: number | null };

function statedDate(match: RegExpMatchArray, calendar: Calendar): Stated {
  const [, isoYear, isoMonth, isoDay, cjkYear, cjkMonth, cjkDay, m1, d1, y1, d2, m2, y2] = match;
  if (isoYear) return { year: Number(isoYear), month: Number(isoMonth), day: Number(isoDay) };
  if (cjkMonth) {
    return {
      year: cjkYear ? Number(cjkYear) : null,
      month: Number(cjkMonth),
      day: Number(cjkDay),
    };
  }
  const year = y1 ?? y2;
  return {
    year: year ? Number(year) : null,
    month: (calendar.months.get(m1 ?? m2 ?? '') ?? -1) + 1,
    day: Number(d1 ?? d2),
  };
}

function dayKey(year: number, month: number, day: number): string | null {
  const key = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const at = new Date(`${key}T12:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === key ? key : null;
}

function resolveDay(
  stated: Stated,
  today: string,
): { key: string } | { reason: 'unclear' | 'past' | 'too_far' } {
  if (stated.year !== null) {
    const key = dayKey(stated.year, stated.month, stated.day);
    if (key === null) return { reason: 'unclear' };
    if (key < today) return { reason: 'past' };
    return key > addDaysToKey(today, PAGE_DATE_HORIZON_DAYS) ? { reason: 'too_far' } : { key };
  }
  const thisYear = Number(today.slice(0, 4));
  const next = [thisYear, thisYear + 1]
    .map((year) => dayKey(year, stated.month, stated.day))
    .find((key) => key !== null && key >= today);
  if (!next) return { reason: 'unclear' };
  return next > addDaysToKey(today, YEARLESS_HORIZON_DAYS) ? { reason: 'past' } : { key: next };
}

function readIn(
  calendar: Calendar,
  weekdays: ReadonlyMap<string, number>,
  text: string,
  now: Date,
  timeZone: string,
): PageDate | 'unmatched' {
  const matches = [...text.matchAll(calendar.date)];
  if (matches.length === 0) return 'unmatched';
  if (matches.length > 1) return { status: 'refused', reason: 'several_dates' };
  const onPage = statedDate(matches[0] as RegExpMatchArray, calendar);
  const undated = text.replace(calendar.date, DATE);
  const rest = onPage.year === null ? undated : undated.replace(DASH_AFTER_YEAR, `${DATE} `);
  const words = rest.match(/\p{L}+/gu) ?? [];
  // "may" is a month and an English verb; any month left unread is a date not read.
  if (words.some((word) => calendar.months.has(word) && !calendar.weekdays.has(word))) {
    return { status: 'refused', reason: 'unclear' };
  }
  const day = resolveDay(onPage, dayKeyIn(now, timeZone));
  if ('reason' in day) return { status: 'refused', reason: day.reason };
  const weekday = weekdayOf(day.key, timeZone);
  const stated = words.flatMap((word) => weekdays.get(word) ?? []);
  if (stated.some((index) => WEEKDAYS[index] !== weekday)) {
    return { status: 'refused', reason: 'weekday_mismatch' };
  }
  const clocks = readClocks(rest);
  if (typeof clocks === 'string') return { status: 'refused', reason: clocks };
  const at = (time: string) => zonedLocalInstant(day.key, time, timeZone);
  const zones = zoneNames(at(clocks.times[0] as string), timeZone);
  if (!nothingMore(clocks, zones, weekdays)) return { status: 'refused', reason: 'unclear' };
  const times = clocks.times.filter((time) => at(time).getTime() > now.getTime());
  if (times.length === 0) return { status: 'refused', reason: 'past' };
  return { status: 'read', date: day.key, weekday, times: [...new Set(times)] };
}

/**
 * Read in every language above, and only a reading none of them contradicts is kept:
 * "mar. 14 déc." is a Tuesday in December in one and the fourteenth of March in another.
 */
export function readPageDate(input: {
  whenText: string;
  now: Date;
  timeZone: string;
}): PageDate {
  calendars ??= LOCALES.map(calendarFor);
  const text = fold(input.whenText);
  const weekdays = new Map(calendars.flatMap((calendar) => [...calendar.weekdays]));
  const readings = calendars
    .map((calendar) => readIn(calendar, weekdays, text, input.now, input.timeZone))
    .filter((reading) => reading !== 'unmatched');
  const [first] = readings;
  if (!first) return { status: 'refused', reason: 'no_date' };
  const agreed = readings.every((reading) => JSON.stringify(reading) === JSON.stringify(first));
  return agreed ? first : { status: 'refused', reason: 'unclear' };
}
