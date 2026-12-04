import { asciiSpaces } from '~/lib/channel/intake/radar-decide';
import { openTimeIsPublished } from './sequence/schedule';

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
