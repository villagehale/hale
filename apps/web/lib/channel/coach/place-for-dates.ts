import { type Database, schema } from '@hale/db';
import { and, eq, gte, lte } from 'drizzle-orm';
import { readActivityPlace } from '~/lib/channel/activity/place';
import { householdTimezone } from '~/lib/channel/household-timezone';
import { addDaysToKey, dayKeyIn } from '~/lib/plan/spine';
import { type KnownTravelHome, isAwayDestination, readTravelHome } from '~/lib/travel/away';

/**
 * Where the family is on the dates a turn is answering (E5).
 *
 * A place the parent names, when it is not already home, wins. Otherwise a trip
 * or a calendar city that covers those dates, then the saved active area, then
 * home. A trip does not change home: once its dates have passed it does not apply.
 * Dates the caller could not determine do not pull a trip in.
 *
 * A calendar location counts only when it is a city, not a venue or a street.
 * "Holy Cross" and "15 Wright Ave" are not where the family travelled.
 */

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A venue word in a calendar location. A city name does not carry one. */
const VENUE =
  /\b(centre|center|church|school|library|mall|pool|park|hall|club|gym|arena|community|hotel|inn|resort|museum|theatre|theater)\b/i;

export type PlaceSource = 'named' | 'trip' | 'calendar' | 'active_area' | 'home';

export interface DatedPlace {
  town: string;
  source: PlaceSource;
}

export interface TripSpan {
  city: string;
  startsOn: string;
  endsOn: string;
}

export interface CalendarPlace {
  place: string;
  date: string;
}

export interface FamilyPlaceInput {
  /** A place the parent named in this turn, already the tool's `area`. */
  named?: string | null;
  /** The dates the question is about, `YYYY-MM-DD`. Empty skips trip and calendar. */
  dates: readonly string[];
  trips: readonly TripSpan[];
  calendarPlaces: readonly CalendarPlace[];
  activeArea?: string | null;
  home: KnownTravelHome;
  /** The postal town, when home is the GTA list rather than one city. */
  homeTown?: string | null;
}

/** The day key at the front of `YYYY-MM-DD` or `YYYY-MM-DD (Weekday)`, or null. */
export function isoDay(value: string | null | undefined): string | null {
  if (!value) return null;
  const day = value.trim().slice(0, 10);
  return ISO_DAY.test(day) ? day : null;
}

/**
 * The dates a find or a weather lookup is about, from the tool arguments.
 *
 * Explicit `YYYY-MM-DD` wins. A window the tools already use (`today`,
 * `tomorrow`, `this weekend`) is the backstop when the model did not pass a
 * date. Anything else is unknown, and an unknown day does not move the family.
 */
export function datesForAsk(input: {
  date?: string | null;
  dates?: readonly string[] | null;
  window?: string | null;
  today?: string | null;
}): string[] {
  const explicit = [...(input.dates ?? []), ...(input.date ? [input.date] : [])]
    .map((day) => day.trim())
    .filter((day) => ISO_DAY.test(day));
  if (explicit.length > 0) return [...new Set(explicit)].sort();
  const window = (input.window ?? '').trim();
  const inWindow = window.match(/\d{4}-\d{2}-\d{2}/g) ?? [];
  if (inWindow.length > 0) return [...new Set(inWindow)].sort();
  const today = isoDay(input.today);
  if (today === null || window === '') return [];
  const word = window.toLowerCase();
  if (
    word === 'today' ||
    word === 'tonight' ||
    word === 'this morning' ||
    word === 'this afternoon' ||
    word === 'this evening'
  ) {
    return [today];
  }
  if (word === 'tomorrow') return [addDaysToKey(today, 1)];
  if (word.includes('weekend')) return weekendDays(today);
  if (word === 'saturday' || word === 'this saturday') return [upcomingWeekday(today, 6)];
  if (word === 'sunday' || word === 'this sunday') return [upcomingWeekday(today, 0)];
  return [];
}

/** The next `dow` on or after `today` (0 Sunday … 6 Saturday). */
function upcomingWeekday(today: string, dow: number): string {
  const current = new Date(`${today}T12:00:00Z`).getUTCDay();
  return addDaysToKey(today, (dow - current + 7) % 7);
}

/** Saturday and Sunday of the week `today` sits in. Sunday is that day alone. */
export function weekendDays(today: string): string[] {
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
  if (dow === 0) return [today];
  if (dow === 6) return [today, addDaysToKey(today, 1)];
  const untilSaturday = 6 - dow;
  return [addDaysToKey(today, untilSaturday), addDaysToKey(today, untilSaturday + 1)];
}

/**
 * A calendar location that is a city. A street (any digit), a venue, or two
 * words with no region ("Holy Cross") is not one. "Honolulu" and
 * "Honolulu, HI" are.
 */
export function cityFromCalendarPlace(location: string): string | null {
  const trimmed = location.trim();
  if (trimmed === '' || /\d/.test(trimmed)) return null;
  const comma = trimmed.indexOf(',');
  const head = (comma === -1 ? trimmed : trimmed.slice(0, comma)).trim();
  if (head === '') return null;
  const words = head.split(/\s+/);
  if (comma === -1 && words.length !== 1) return null;
  if (words.length > 3) return null;
  if (VENUE.test(head)) return null;
  return head;
}

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

function coveringTrip(trips: readonly TripSpan[], dates: readonly string[]): TripSpan | null {
  const hits = trips.filter((trip) =>
    dates.some((day) => day >= trip.startsOn && day <= trip.endsOn),
  );
  if (hits.length === 0) return null;
  return hits.reduce((best, trip) => {
    const days = dates.filter((day) => day >= trip.startsOn && day <= trip.endsOn).length;
    const bestDays = dates.filter((day) => day >= best.startsOn && day <= best.endsOn).length;
    if (days !== bestDays) return days > bestDays ? trip : best;
    return trip.startsOn > best.startsOn ? trip : best;
  });
}

function coveringCalendar(
  places: readonly CalendarPlace[],
  dates: readonly string[],
  home: KnownTravelHome,
): string | null {
  const wanted = new Set(dates);
  const counts = new Map<string, number>();
  for (const row of places) {
    if (!wanted.has(row.date)) continue;
    const city = cityFromCalendarPlace(row.place);
    if (city === null || !isAwayDestination(city, home)) continue;
    counts.set(city, (counts.get(city) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [city, count] of counts) {
    if (count > bestCount) {
      best = city;
      bestCount = count;
    }
  }
  return best;
}

/** The place for these dates. Null only when nothing names a town at all. */
export function chooseFamilyPlace(input: FamilyPlaceInput): DatedPlace | null {
  const named = clean(input.named);
  if (named && isAwayDestination(named, input.home)) {
    return { town: named, source: 'named' };
  }
  if (input.dates.length > 0) {
    const trip = coveringTrip(input.trips, input.dates);
    if (trip && isAwayDestination(trip.city, input.home)) {
      return { town: trip.city, source: 'trip' };
    }
    const calendar = coveringCalendar(input.calendarPlaces, input.dates, input.home);
    if (calendar) return { town: calendar, source: 'calendar' };
  }
  const active = clean(input.activeArea);
  if (active) return { town: active, source: 'active_area' };
  const homeTown = clean(input.homeTown) ?? (input.home.status === 'city' ? input.home.city : null);
  if (homeTown) return { town: homeTown, source: 'home' };
  return null;
}

async function loadTrips(database: Database, familyId: string): Promise<TripSpan[]> {
  const rows = await database
    .select({
      city: schema.familyTrips.destinationCity,
      startsOn: schema.familyTrips.startsOn,
      endsOn: schema.familyTrips.endsOn,
    })
    .from(schema.familyTrips)
    .where(eq(schema.familyTrips.familyId, familyId));
  return rows;
}

async function loadCalendarPlaces(
  database: Database,
  familyId: string,
  dates: readonly string[],
): Promise<CalendarPlace[]> {
  if (dates.length === 0) return [];
  const zone = await householdTimezone(database, familyId);
  const first = dates.reduce((a, b) => (a < b ? a : b));
  const last = dates.reduce((a, b) => (a > b ? a : b));
  const rows = await database
    .select({
      location: schema.familyEvents.location,
      startsAt: schema.familyEvents.startsAt,
    })
    .from(schema.familyEvents)
    .where(
      and(
        eq(schema.familyEvents.familyId, familyId),
        gte(schema.familyEvents.startsAt, new Date(`${addDaysToKey(first, -1)}T00:00:00Z`)),
        lte(schema.familyEvents.startsAt, new Date(`${addDaysToKey(last, 2)}T00:00:00Z`)),
      ),
    );
  const wanted = new Set(dates);
  const from = addDaysToKey(first, -1);
  const to = addDaysToKey(last, 1);
  return rows.flatMap((row) => {
    if (!row.location) return [];
    const date = dayKeyIn(row.startsAt, zone);
    if (date < from || date > to || !wanted.has(date)) return [];
    return [{ place: row.location, date }];
  });
}

/**
 * The full place for a live lookup: named, then trip or calendar on the dates,
 * then the active area, then home. A home Hale cannot name returns the named
 * place when there is one, and does not guess a trip.
 */
export async function familyPlaceForDates(
  database: Database,
  familyId: string,
  input: { named?: string | null; dates: readonly string[] },
): Promise<DatedPlace | null> {
  const [travelHome, activityPlace, activeRows, trips] = await Promise.all([
    readTravelHome(database, familyId),
    readActivityPlace(database, familyId),
    database
      .select({ city: schema.familyAreas.city })
      .from(schema.familyAreas)
      .where(and(eq(schema.familyAreas.familyId, familyId), eq(schema.familyAreas.isActive, true)))
      .limit(1),
    input.dates.length === 0 ? Promise.resolve([]) : loadTrips(database, familyId),
  ]);
  const homeTown = activityPlace.status === 'known' ? activityPlace.town : null;
  const activeArea = activeRows[0]?.city ?? null;
  if (travelHome.status === 'unknown') {
    const named = clean(input.named);
    if (named) return { town: named, source: 'named' };
    if (activeArea) return { town: activeArea, source: 'active_area' };
    if (homeTown) return { town: homeTown, source: 'home' };
    return null;
  }
  const calendarPlaces = await loadCalendarPlaces(database, familyId, input.dates);
  return chooseFamilyPlace({
    named: input.named,
    dates: input.dates,
    trips,
    calendarPlaces,
    activeArea,
    home: travelHome,
    homeTown,
  });
}
