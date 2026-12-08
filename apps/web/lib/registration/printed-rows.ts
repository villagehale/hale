import { namesAny } from '@hale/types';
import type { LiveRegistrationDate, VerifiedRegistrationReading } from './live-reading';
import { type SeasonRegistrationWindow, datesPrintedIn, pinYearByWeekday } from './verify-window';

/**
 * VIL-943 · a registration table the page prints as rows, read without the model.
 *
 * After the tags are stripped, each row is the label cell and the date cell in
 * order: "Winter Recreation: Toronto, East York and Etobicoke Tuesday, December 8,
 * 7 a.m." The year is not in the cell. It is pinned from the printed weekday,
 * inside the season window, including a morning that has already opened.
 *
 * Only a row whose label names the season being asked is kept, so an aquatic
 * course on the same table is not a winter morning. A row that names no district
 * (free centres, older adults) stays unlabelled; the district sentence ignores it.
 * The page prints no zone word. Toronto's clocks are America/Toronto, the same
 * kind of host map as a portal login page. Any other host is not guessed, and
 * the model reads it.
 */

const LABEL_CAP = 240;

const WEEKDAYS = 'Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday';
const MONTHS =
  'January|February|March|April|May|June|July|August|September|October|November|December';

const SEASONS = ['winter', 'spring', 'summer', 'fall'] as const;
type Season = (typeof SEASONS)[number];

export interface PrintedRegistrationContext {
  sourceUrl: string;
  checkedAt: Date;
  cycleLabel: string;
  season: SeasonRegistrationWindow;
}

function weekdayOpenings(): RegExp {
  return new RegExp(
    String.raw`\b((?:${WEEKDAYS}),\s+(?:${MONTHS})\s+\d{1,2}(?:,\s+\d{1,2}(?::\d{2})?\s*[ap]\.?\s*m\.?)?)`,
    'gi',
  );
}

function seasonOf(cycleLabel: string): Season | null {
  if (namesAny(cycleLabel, ['winter'])) return 'winter';
  if (namesAny(cycleLabel, ['spring'])) return 'spring';
  if (namesAny(cycleLabel, ['summer'])) return 'summer';
  if (namesAny(cycleLabel, ['fall', 'autumn'])) return 'fall';
  return null;
}

function labelHasSeason(label: string, season: Season): boolean {
  if (season === 'fall') return namesAny(label, ['fall', 'autumn']);
  return namesAny(label, [season]);
}

/** Toronto's register page names the city and prints no zone. Other hosts are not guessed. */
function printedClockZone(sourceUrl: string, pageText: string): string | null {
  let host: string;
  try {
    host = new URL(sourceUrl).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }
  if (host !== 'toronto.ca' && !host.endsWith('.toronto.ca')) return null;
  if (!namesAny(pageText, ['Toronto'])) return null;
  return 'America/Toronto';
}

/**
 * The season's printed rows, or null when this page is not that table. Null sends
 * the text on to the model. A verified reading is the rows alone: the model is not
 * asked to confirm a date the page already printed.
 */
export function readPrintedRegistrationRows(
  pageText: string,
  context: PrintedRegistrationContext,
): VerifiedRegistrationReading | null {
  const season = seasonOf(context.cycleLabel);
  if (season === null) return null;

  const dates: LiveRegistrationDate[] = [];
  let previousEnd = 0;
  for (const match of pageText.matchAll(weekdayOpenings())) {
    const phrase = match[0];
    const start = match.index;
    if (start === undefined) continue;
    const end = start + phrase.length;
    const gapStart = Math.max(previousEnd, start - LABEL_CAP);
    const label = pageText.slice(gapStart, start);
    const row = pageText.slice(gapStart, end).trim();
    previousEnd = end;
    if (!labelHasSeason(label, season)) continue;
    if (datesPrintedIn(row) !== 1) continue;
    const pinned = pinYearByWeekday(phrase, context.checkedAt, context.season);
    if (!pinned) continue;
    dates.push({
      kind: 'unclassified_open',
      date: pinned.date,
      time: pinned.time,
      evidence: [phrase, row],
      yearFrom: 'printed_weekday',
    });
  }
  if (dates.length === 0) return null;
  const timeZone = printedClockZone(context.sourceUrl, pageText);
  if (timeZone === null) return null;
  return {
    sourceUrl: context.sourceUrl,
    checkedAt: context.checkedAt,
    reader: 'printed',
    status: 'verified',
    timeZone,
    dates,
    partialDates: [],
  };
}
