import { type Database, schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { readActivityPlace } from '~/lib/channel/activity/place';
import { type KnownTravelHome, isAwayDestination, readTravelHome } from '~/lib/travel/away';

/**
 * Where the family is on the dates a turn is answering (E5).
 *
 * A place the parent names, when it is not already home, wins. Otherwise a trip
 * that covers those dates (a family_trips row, including a connected flight or
 * hotel), then the saved active area, then home. A trip does not change home:
 * once its dates have passed it does not apply. Dates the caller could not
 * determine do not pull a trip in.
 *
 * This loader does not read family_events. An adult or teen-private event must
 * not set the family's place. `chooseFamilyPlace` still accepts calendar cities
 * a caller has already filtered; production passes none.
 *
 * Dates come from the tool arguments: explicit YYYY-MM-DD, or a YYYY-MM-DD
 * already inside `window`. There is no keyword table for today, tomorrow, or
 * the weekend. The model passes the dates.
 */

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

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
 * Explicit `YYYY-MM-DD` in `dates` or `date`, or a `YYYY-MM-DD` already inside
 * `window`. A window that is only words is unknown, and an unknown day does
 * not move the family. The model passes the dates.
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
  return [];
}

/**
 * A calendar location that is a city. A street (any digit), or more than one
 * word with no region ("Holy Cross", "Georgetown Library"), is not one.
 * "Honolulu" and "Honolulu, HI" are.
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

function townOf(value: string): string {
  return (value.split(',')[0] ?? '').trim();
}

function townKey(value: string): string {
  return townOf(value).toLowerCase();
}

/**
 * The family's own active area or postal town, passed back as `area`, is not a
 * place they are visiting (coach-home-place). It must not beat a trip on the
 * dates, and when no trip covers them it resolves as that area, not as named.
 */
function isOwnTown(named: string, input: FamilyPlaceInput): boolean {
  const key = townKey(named);
  if (key === '') return false;
  const own = [
    input.activeArea,
    input.homeTown,
    input.home.status === 'city' ? input.home.city : null,
  ];
  return own.some((town) => clean(town) !== null && townKey(town as string) === key);
}

/** The place for these dates. Null only when nothing names a town at all. */
export function chooseFamilyPlace(input: FamilyPlaceInput): DatedPlace | null {
  const named = clean(input.named);
  // The named-area check labels a town with its region ("Georgetown, Ontario").
  // Home is judged on the town alone, or every named home town reads as away.
  if (named && !isOwnTown(named, input) && isAwayDestination(townOf(named), input.home)) {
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

/**
 * The full place for a live lookup: named, then a trip on the dates, then the
 * active area, then home. A home Hale cannot name returns the named place when
 * there is one, and does not guess a trip. The calendar is not read.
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
    const ownActive =
      named !== null && activeArea !== null && townKey(named) === townKey(activeArea);
    if (named && !ownActive) return { town: named, source: 'named' };
    if (activeArea) return { town: activeArea, source: 'active_area' };
    if (homeTown) return { town: homeTown, source: 'home' };
    return null;
  }
  return chooseFamilyPlace({
    named: input.named,
    dates: input.dates,
    trips,
    calendarPlaces: [],
    activeArea,
    home: travelHome,
    homeTown,
  });
}
