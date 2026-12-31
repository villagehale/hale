import { stageFromAgeInMonths } from '@hale/types';
import {
  type FindDay,
  type FindTimeOfDay,
  acceptCatalogKeywords,
  acceptFindDay,
  windowDaysConstraint,
  windowIsWeekendDropIn,
  windowMonths,
  windowWeekdayName,
} from '~/lib/channel/activity/catalog-keyword';
import type { ActivityQuery } from '~/lib/channel/activity/deidentify';
import {
  type FindConstraintInput,
  catalogDayFits,
  catalogFeeCeiling,
  catalogFeeFitsMax,
  hasClassFindConstraints,
  rankPicksByConstraints,
  statedFindArea,
} from '~/lib/channel/activity/find-constraints';
import type { ActivityPick } from '~/lib/channel/activity/lane';
import { torontoNeighbourhoodAt } from '~/lib/channel/activity/toronto-place';
import { linkRef } from '~/lib/channel/coach/activity-links';
import { ageGapMonths, fitsHouseholdAges } from '~/lib/channel/intake/pick-fit';
import { absoluteHttpsUrl } from '~/lib/format/http-url';

/**
 * City of Toronto recreation, read from the two catalogs that actually list a
 * program: ActiveNet (registered swim) and the city's open drop-in datastore
 * (skating times). Web search of the ActiveNet app returns a shell whose
 * title does not name the class, so the lane cannot stamp a page and the
 * model then invents "Guardian Swim" for a child who has aged out of it.
 *
 * The child's name and age never leave this process. ActiveNet is queried by
 * program-family keyword; the household age is applied to the rows we got
 * back. A fetch that fails is named and the lane falls through to web search.
 * A fetch that succeeds and then fits nobody returns no picks, so the model
 * is not asked to invent a class.
 */

const ACTIVE_NET =
  'https://anc.ca.apm.activecommunities.com/toronto/rest/activities/list?locale=en-US';
const DROP_IN_RESOURCE = 'c99ec04f-4540-482c-9ee4-efb38774eab4';
const LOCATION_RESOURCE = 'f23ac1ad-6f46-4b59-811f-eb34be9b1f7a';
const CKAN = 'https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action/datastore_search';

/** The drop-in sports map is the city page that returns 200. The old /skating/ paths 404. */
export const TORONTO_DROP_IN_PAGE =
  'https://www.toronto.ca/explore-enjoy/parks-recreation/program-activities/sports/drop-in-sports-map/';

const SWIM_KEYWORDS = ['Ultra Swim', 'Guardian Swim'] as const;
const SKATE_TITLES = ['Leisure Skate: Child with Caregiver', 'Leisure Skate'] as const;
const MAX_PICKS = 3;
const FETCH_MS = 8_000;
/** Drop-in CKAN pages. Leisure Skate is 2240 rows, past the first page of 80. */
const DROP_IN_PAGE_SIZE = 80;
/** Pages after the first are read together, matching the keyword catalog. */
const DROP_IN_PAGE_BATCH = 8;
/**
 * Stop a drop-in title that never returns a short page. 40 pages of 80 is
 * past the live Leisure Skate catalog.
 */
const DROP_IN_PAGE_CAP = 40;
/** ActiveNet ignores a larger page, so a keyword read walks pages of 20. */
const KEYWORD_PAGE_SIZE = 20;
/** Pages after the first are read together, matching the drop-in catalog. */
const KEYWORD_PAGE_BATCH = 8;
/**
 * Stop a named catalog that never returns a short page. 400 pages of 20 is
 * past the live keyword lists and still stops a catalog that never ends.
 */
const KEYWORD_PAGE_CAP = 400;
/**
 * An empty-keyword search runs only with a named day. A FamilyStage band and
 * open spots are ActiveNet filters. Eighty pages covers the live Saturday
 * child-band list and still stops a catalog that never ends.
 */
const UNNAMED_PAGE_CAP = 80;
/** Fee-detail calls on one search. Unknown fees are read only when no priced fit is already in hand. */
const FEE_DETAIL_CAP = 24;
/** After-school starts at 3 PM, the city's own after-school clock. */
const AFTER_SCHOOL_HOUR = 15;

export type TorontoRecStatus = 'skip' | 'picks' | 'none' | 'unavailable';

export interface TorontoRecRead {
  status: TorontoRecStatus;
  picks?: ActivityPick[];
  /** Named when a catalog request failed. Never the subject, a name, or a URL. */
  reason?: string;
}

export interface ActiveNetItem {
  id?: number;
  name?: string;
  age_description?: string;
  days_of_week?: string;
  time_range?: string;
  date_range?: string;
  date_range_end?: string;
  detail_url?: string;
  fee?: { label?: string };
  location?: { label?: string };
  /**
   * ActiveNet list `total_open` is capacity, not remaining spots.
   * Remaining is capacity minus `already_enrolled` when both are present.
   */
  total_open?: number;
  already_enrolled?: number;
}

export interface DropInRecord {
  'Location ID'?: number | string;
  'Course Title'?: string;
  'Age Min'?: string | number;
  'Age Max'?: string | number;
  'Start Hour'?: number | string;
  'Start Minute'?: number | string;
  'End Hour'?: number | string;
  'End Min'?: number | string;
  'First Date'?: string;
  'Last Date'?: string;
  DayOftheWeek?: string;
}

export interface DropInLocation {
  'Location ID'?: number | string;
  'Location Name'?: string;
}

/** What the lane asks the catalogs. Tests record the body and assert the child is absent. */
export interface TorontoRecClient {
  activeNet(input: {
    keyword: string;
    dateAfter: string | null;
    /** Page of the ActiveNet read. Absent stays on page 1. */
    page?: number;
    /**
     * ActiveNet weekday mask, Sunday first. Set from the model's find day so
     * the page walk is already narrowed. Absent leaves every day.
     */
    daysOfWeek?: string | null;
    /** FamilyStage band edges in years. Sent only on an empty-keyword search. */
    minAge?: number | null;
    maxAge?: number | null;
    /** ActiveNet open-spots floor. 1 keeps rows that still have a spot. */
    openSpots?: number | null;
  }): Promise<ActiveNetItem[]>;
  dropIn(courseTitle: string): Promise<DropInRecord[]>;
  location(id: number): Promise<DropInLocation | null>;
  /**
   * Fee-details document for a list row whose fee label is not a dollar amount.
   * Absent, an unknown fee stays unknown.
   */
  feeDetails?(activityId: number): Promise<string | null>;
}

export function isTorontoTown(town: string): boolean {
  return /\btoronto\b/i.test(town);
}

/**
 * Which catalog the lane's model asked for. `keyword` is an ActiveNet word the
 * model chose (music, art, dance, soccer, gymnastics, camp). `none` stays on
 * web search. Swim and skate keep the catalogs they already use.
 */
export type TorontoProgram = 'swim' | 'skate' | 'both' | 'keyword' | 'weekend' | 'none';
export type TorontoDays = 'weekday' | 'weekend';
export type TorontoAccess = 'drop_in' | 'registered';
export type TorontoTime = FindTimeOfDay;

/** Structured constraints the catalog model named. Never read off the parent's text. */
export interface TorontoFindConstraints {
  days?: TorontoDays | null;
  level?: string | null;
  access?: TorontoAccess | null;
  time?: TorontoTime | null;
  /** Drop a class that starts in the middle of the day. */
  avoidMidday?: boolean | null;
  /** Catalog words the model said to leave out. Matched on the program name. */
  exclude?: readonly string[] | null;
  /** Prefer the cheaper listed fee. */
  preferCheap?: boolean | null;
  /** Drop a session whose dates run longer than a short block. */
  shortCommitment?: boolean | null;
  /** The model's find window: a weekday, a month, or a season. */
  window?: string | null;
  /** Named weekday. Saturday is saturday, not the weekend bucket. */
  day?: FindDay | null;
  /** Max listed fee in dollars. */
  maxPrice?: number | null;
}

const ACTIVE_NET_ORIGIN = 'https://anc.ca.apm.activecommunities.com';

/** The drop-in map is one shared city page. The model is told that, in the pick. */
export const TORONTO_DROP_IN_SOURCE = 'City of Toronto drop-in sports map';

/**
 * ActiveNet sometimes returns a path. A parent can only open an absolute https
 * page, so a relative detail_url is resolved against the catalog origin.
 */
function officialPage(raw: string | null | undefined): string | null {
  const direct = absoluteHttpsUrl(raw);
  if (direct) return direct;
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '') return null;
  try {
    return absoluteHttpsUrl(new URL(trimmed, ACTIVE_NET_ORIGIN).href);
  } catch {
    return null;
  }
}

function todayOf(query: ActivityQuery): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(query.today ?? '');
  return match?.[1] ?? null;
}

/** First day of the month after `today`, so a winter session that has not started is requested. */
export function nextMonthStart(iso: string): string {
  const [year, month] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(year ?? 0, month ?? 1, 1));
  return date.toISOString().slice(0, 10);
}

const WEEKDAY_WORD: Record<string, string> = {
  mon: 'Mondays',
  tue: 'Tuesdays',
  wed: 'Wednesdays',
  thu: 'Thursdays',
  fri: 'Fridays',
  sat: 'Saturdays',
  sun: 'Sundays',
};

function weekdayPlural(raw: string): string | null {
  const token = raw.trim().slice(0, 3).toLowerCase();
  return WEEKDAY_WORD[token] ?? null;
}

function clock12(
  hourRaw: number | string | undefined,
  minuteRaw: number | string | undefined,
): string | null {
  const hour = Number(hourRaw);
  const minute = Number(minuteRaw);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  const suffix = hour >= 12 ? 'PM' : 'AM';
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${hour12}:${String(minute).padStart(2, '0')} ${suffix}`;
}

function clockRange(
  startHour: number | string | undefined,
  startMinute: number | string | undefined,
  endHour: number | string | undefined,
  endMinute: number | string | undefined,
): string | null {
  const start = clock12(startHour, startMinute);
  const end = clock12(endHour, endMinute);
  if (!start || !end) return null;
  const startSuffix = start.endsWith(' AM') ? ' AM' : ' PM';
  const endSuffix = end.endsWith(' AM') ? ' AM' : ' PM';
  const startShown = startSuffix === endSuffix ? start.slice(0, -startSuffix.length) : start;
  return `${startShown}-${end}`;
}

function ageFitFromDropIn(
  minRaw: string | number | undefined,
  maxRaw: string | number | undefined,
): string {
  const min = String(minRaw ?? '').trim();
  const max = String(maxRaw ?? '').trim();
  const minNone = min === '' || min.toLowerCase() === 'none' || min === '0';
  const maxNone = max === '' || max.toLowerCase() === 'none';
  if (minNone && maxNone) return 'all ages';
  if (minNone) return `under ${max}`;
  if (maxNone) return `${min}+`;
  return `ages ${min} to ${max}`;
}

function fitsAge(ageFit: string, ageMonths: readonly number[] | undefined): boolean {
  if (!ageMonths || ageMonths.length === 0) return true;
  return fitsHouseholdAges(
    { ageFit },
    ageMonths.map((months) => ({ ageMonths: months, dobPrecision: 'exact' as const })),
  );
}

function swimPick(item: ActiveNetItem): ActivityPick | null {
  const name = item.name?.trim() ?? '';
  const url = officialPage(item.detail_url);
  if (name === '' || !url) return null;
  const day = weekdayPlural(item.days_of_week ?? '');
  const time = item.time_range?.trim() ?? '';
  // A clock with no day is the Downsview failure: the parent cannot tell which day.
  const whenParts = [
    day && time ? `${day} ${time}` : day,
    item.location?.label?.trim(),
    item.date_range?.trim(),
  ].filter((part): part is string => Boolean(part));
  return {
    name,
    when: whenParts.length > 0 ? whenParts.join(', ') : null,
    price: catalogPrice(item.fee?.label),
    ageFit: item.age_description?.trim() || '',
    source: 'web',
    sourceName: 'City of Toronto',
    url,
    ...(typeof item.id === 'number' ? { providerItemId: String(item.id) } : {}),
    ...(item.location?.label?.trim() ? { venue: item.location.label.trim() } : {}),
    ...(catalogNamesAdapted(name) ? { adapted: true } : {}),
  };
}

/** The catalog's own name says the program is adapted. Not a scan of a parent's words. */
function catalogNamesAdapted(name: string | null | undefined): boolean {
  const word = (name ?? '').trim().toLowerCase();
  return word === 'adapted' || word.startsWith('adapted ');
}

/** Keep the latest session of each name at each venue on each day at each clock. */
function keepLatestSession(items: readonly ActiveNetItem[]): ActiveNetItem[] {
  const bySession = new Map<string, ActiveNetItem>();
  for (const item of items) {
    const name = item.name?.trim() ?? '';
    if (name === '') continue;
    const key = `${name}\n${item.location?.label?.trim() ?? ''}\n${item.days_of_week?.trim() ?? ''}\n${item.time_range?.trim() ?? ''}`;
    const current = bySession.get(key);
    if (!current || (item.date_range_end ?? '') > (current.date_range_end ?? ''))
      bySession.set(key, item);
  }
  return [...bySession.values()].sort((left, right) => {
    const leftAdapted = catalogNamesAdapted(left.name) ? 1 : 0;
    const rightAdapted = catalogNamesAdapted(right.name) ? 1 : 0;
    if (leftAdapted !== rightAdapted) return leftAdapted - rightAdapted;
    return (left.name ?? '').localeCompare(right.name ?? '');
  });
}

interface SkateGroup {
  title: string;
  locationId: number;
  day: string;
  start: string;
  end: string;
  ageMin: string | number | undefined;
  ageMax: string | number | undefined;
  first: string;
  last: string;
}

function skateGroups(records: readonly DropInRecord[], today: string | null): SkateGroup[] {
  const groups = new Map<string, SkateGroup>();
  for (const record of records) {
    const title = record['Course Title']?.trim() ?? '';
    const day = weekdayPlural(record.DayOftheWeek ?? '');
    const locationId = Number(record['Location ID']);
    const first = record['First Date']?.slice(0, 10) ?? '';
    const last = record['Last Date']?.slice(0, 10) ?? first;
    if (title === '' || !day || !Number.isFinite(locationId) || first === '') continue;
    if (today && last < today) continue;
    const key = `${title}|${locationId}|${day}|${record['Start Hour']}|${record['Start Minute']}|${record['End Hour']}|${record['End Min']}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        title,
        locationId,
        day,
        start: `${record['Start Hour']}:${record['Start Minute']}`,
        end: `${record['End Hour']}:${record['End Min']}`,
        ageMin: record['Age Min'],
        ageMax: record['Age Max'],
        first,
        last,
      });
      continue;
    }
    if (first < existing.first) existing.first = first;
    if (last > existing.last) existing.last = last;
  }
  return [...groups.values()];
}

function skatePick(group: SkateGroup, locationName: string | null): ActivityPick | null {
  const clocks = clockRange(
    group.start.split(':')[0],
    group.start.split(':')[1],
    group.end.split(':')[0],
    group.end.split(':')[1],
  );
  if (!clocks) return null;
  const place = locationName?.trim() || null;
  const span = group.first === group.last ? group.first : `${group.first} to ${group.last}`;
  return {
    name: place ? `${group.title} at ${place}` : group.title,
    when: `${group.day} ${clocks}, ${span}`,
    price: null,
    ageFit: ageFitFromDropIn(group.ageMin, group.ageMax),
    source: 'web',
    sourceName: TORONTO_DROP_IN_SOURCE,
    access: 'drop_in',
    url: TORONTO_DROP_IN_PAGE,
    ...(place ? { venue: place } : {}),
  };
}

async function readSwim(
  client: TorontoRecClient,
  today: string | null,
): Promise<{ items: ActiveNetItem[]; failed: boolean }> {
  const dateAfter = today ? nextMonthStart(today) : null;
  const swimWalk = { pageCap: KEYWORD_PAGE_CAP, pageBatch: KEYWORD_PAGE_BATCH };
  const jobs = SWIM_KEYWORDS.flatMap((keyword) => [
    readPagedActiveNet(client, keyword, null, undefined, swimWalk),
    ...(dateAfter ? [readPagedActiveNet(client, keyword, dateAfter, undefined, swimWalk)] : []),
  ]);
  const parts = await Promise.all(jobs);
  const items = parts.flatMap((part) => part.items);
  return {
    items,
    failed: parts.some((part) => part.failed) && items.length === 0,
  };
}

async function readSkate(
  client: TorontoRecClient,
  today: string | null,
): Promise<{ picks: ActivityPick[]; failed: boolean; hadRows: boolean }> {
  const settled = await Promise.allSettled(SKATE_TITLES.map((title) => client.dropIn(title)));
  const records = settled.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
  const failed = settled.every((result) => result.status === 'rejected');
  const groups = skateGroups(records, today);
  // Every hall is named, then distance ranking keeps the nearest. Slicing here
  // dropped nearer rinks before the family's area was known.
  const locationIds = [...new Set(groups.map((group) => group.locationId))];
  const names = new Map<number, string | null>();
  await Promise.all(
    locationIds.map(async (id) => {
      try {
        const location = await client.location(id);
        names.set(id, location?.['Location Name']?.trim() || null);
      } catch (error) {
        console.error({ reason: 'location' }, 'activity lane: toronto official read failed');
        names.set(id, null);
        void error;
      }
    }),
  );
  const picks = groups
    .map((group) => skatePick(group, names.get(group.locationId) ?? null))
    .filter((pick): pick is ActivityPick => pick !== null);
  return { picks, failed, hadRows: records.length > 0 };
}

function preferCaregiver(picks: readonly ActivityPick[]): ActivityPick[] {
  return [...picks].sort((left, right) => {
    const leftCare = /caregiver/i.test(left.name) ? 0 : 1;
    const rightCare = /caregiver/i.test(right.name) ? 0 : 1;
    return leftCare - rightCare;
  });
}

/**
 * Turn catalog rows into picks. Exported so a fixture can prove the age cut
 * and the Sunday clock without a network call.
 */
export function picksFromTorontoCatalog(input: {
  intent: 'swim' | 'skate' | 'both';
  swim?: readonly ActiveNetItem[];
  skate?: readonly DropInRecord[];
  locations?: readonly DropInLocation[];
  ageMonths?: readonly number[];
  today?: string | null;
}): ActivityPick[] {
  const today = input.today ?? null;
  const swim = keepLatestSession(input.swim ?? [])
    .map(swimPick)
    .filter((pick): pick is ActivityPick => pick !== null)
    .filter((pick) => fitsAge(pick.ageFit ?? '', input.ageMonths));
  const locations = new Map(
    (input.locations ?? []).map((location) => [
      Number(location['Location ID']),
      location['Location Name'] ?? null,
    ]),
  );
  const skate = preferCaregiver(
    skateGroups(input.skate ?? [], today)
      .map((group) => skatePick(group, locations.get(group.locationId) ?? null))
      .filter((pick): pick is ActivityPick => pick !== null)
      .filter((pick) => fitsAge(pick.ageFit ?? '', input.ageMonths)),
  );
  if (input.intent === 'swim') return swim.slice(0, MAX_PICKS);
  if (input.intent === 'skate') return skate.slice(0, MAX_PICKS);
  return [...swim.slice(0, 2), ...skate.slice(0, 1)].slice(0, MAX_PICKS);
}

function distanceKm(
  left: { lat: number; lng: number },
  right: { lat: number; lng: number },
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(right.lat - left.lat);
  const dLng = toRad(right.lng - left.lng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(left.lat)) * Math.cos(toRad(right.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function memoLocate(
  locate: (label: string) => Promise<{ lat: number; lng: number } | null>,
): (label: string) => Promise<{ lat: number; lng: number } | null> {
  const cache = new Map<string, Promise<{ lat: number; lng: number } | null>>();
  return (label) => {
    const key = label.trim().toLowerCase();
    const hit = cache.get(key);
    if (hit) return hit;
    const pending = locate(label);
    cache.set(key, pending);
    return pending;
  };
}

/** The class at one venue. A later class with the same name at another venue is a different offer. */
export function offeredVenueKey(name: string, venue: string): string {
  return `${name.trim()} @ ${venue.trim()}`;
}

/**
 * True when this class at this venue, or this page, was already offered.
 * A bare class name does not match a later row that has its own venue or page.
 */
export function pickWasOffered(
  pick: ActivityPick,
  offered: readonly string[] | null | undefined,
): boolean {
  if (!offered || offered.length === 0) return false;
  const keys = new Set(offered.map((key) => key.trim().toLowerCase()).filter(Boolean));
  const url = absoluteHttpsUrl(pick.url);
  if (url && keys.has(linkRef(url))) return true;
  const name = pick.name.trim();
  const venue = pick.venue?.trim() ?? '';
  if (name && venue && keys.has(offeredVenueKey(name, venue).toLowerCase())) return true;
  return Boolean(name && !venue && !url && keys.has(name.toLowerCase()));
}

export function omitOfferedPicks(
  picks: readonly ActivityPick[],
  offered: readonly string[] | null | undefined,
): ActivityPick[] {
  if (!offered || offered.length === 0) return [...picks];
  return picks.filter((pick) => !pickWasOffered(pick, offered));
}

/**
 * Unused classes first. When every row was already offered, keep those rows so
 * a later reply can name the closest one and say none is closer.
 */
export function picksAfterOffered(
  picks: readonly ActivityPick[],
  offered: readonly string[] | null | undefined,
): ActivityPick[] {
  const unused = omitOfferedPicks(picks, offered);
  return unused.length > 0 ? unused : [...picks];
}

function pickHasFit(pick: ActivityPick): boolean {
  return !pick.misses || pick.misses.length === 0;
}

/** Mark a returned class that this family was already shown. */
export function markAlreadyShownPicks(
  picks: readonly ActivityPick[],
  offered: readonly string[] | null | undefined,
): ActivityPick[] {
  if (!offered || offered.length === 0) return [...picks];
  return picks.map((pick) =>
    pickWasOffered(pick, offered) ? { ...pick, alreadyShown: true } : pick,
  );
}

/**
 * Rank class finds after already-shown classes. An unused fit still wins, so a
 * later reply does not repeat a class that fits. When nothing unused fits, the
 * closest alternative may be a class already shown: keep that closer miss
 * instead of a worse unused one, and mark it alreadyShown.
 */
export function rankClassPicksAfterOffered(
  candidates: readonly ActivityPick[],
  offered: readonly string[] | null | undefined,
  constraints: FindConstraintInput,
): ActivityPick[] {
  const unused = omitOfferedPicks(candidates, offered);
  if (unused.length === 0) {
    return markAlreadyShownPicks(rankPicksByConstraints(candidates, constraints), offered);
  }
  const unusedRanked = rankPicksByConstraints(unused, constraints);
  if (unusedRanked.some(pickHasFit)) return unusedRanked;
  const allRanked = rankPicksByConstraints(candidates, constraints);
  if (allRanked.some(pickHasFit)) return unusedRanked;
  return markAlreadyShownPicks(allRanked, offered);
}

/**
 * When any pick's name contains a search word, drop the ones that do not.
 * A synonym whose catalog name does not contain the word stays, so gymnastics
 * can still return Tiny Gym. Drum and piano stay those activities: a result
 * whose name is neither is left out, even when it is the only row.
 */
export function preferKeywordNamePicks(
  picks: readonly ActivityPick[],
  keywords: readonly string[] | null | undefined,
): ActivityPick[] {
  const words = (keywords ?? []).map((word) => word.trim().toLowerCase()).filter(Boolean);
  if (words.length === 0) return [...picks];
  const matched = picks.filter((pick) => {
    const name = pick.name.toLowerCase();
    return words.some((word) => nameContainsCatalogWord(name, word));
  });
  if (matched.length > 0) return matched;
  if (words.some((word) => catalogWordIsDrumOrPiano(word))) return [];
  return [...picks];
}

function catalogWordIsDrumOrPiano(word: string): boolean {
  return word.includes('drum') || word.includes('piano');
}

function nameContainsCatalogWord(name: string, word: string): boolean {
  if (name.includes(word)) return true;
  if (word.endsWith('s') && word.length > 3 && name.includes(word.slice(0, -1))) return true;
  return false;
}

async function withPlaceFacts(
  pick: ActivityPick,
  home: { lat: number; lng: number } | null,
  point: { lat: number; lng: number } | null,
): Promise<ActivityPick> {
  const km = home && point ? Math.round(distanceKm(home, point) * 10) / 10 : pick.distanceKm;
  let area = pick.area?.trim() || undefined;
  if (!area && point) {
    area = (await torontoNeighbourhoodAt(point)) ?? undefined;
  }
  return {
    ...pick,
    ...(typeof km === 'number' && Number.isFinite(km) ? { distanceKm: km } : {}),
    ...(area ? { area } : {}),
  };
}

function comparePrice(left: ActivityPick, right: ActivityPick): number {
  const leftPrice = pickPrice(left);
  const rightPrice = pickPrice(right);
  if (leftPrice == null && rightPrice == null) return 0;
  if (leftPrice == null) return 1;
  if (rightPrice == null) return -1;
  return leftPrice - rightPrice;
}

/**
 * Venue distance and neighbourhood, from the same locator distance ranking uses.
 * Alternative ranking needs these facts before it picks the one closest miss.
 */
export async function attachPickPlaceFacts(
  picks: readonly ActivityPick[],
  near: string | null | undefined,
  locate: ((label: string) => Promise<{ lat: number; lng: number } | null>) | undefined,
): Promise<ActivityPick[]> {
  if (!near?.trim() || !locate || picks.length === 0) return [...picks];
  const cached = memoLocate(locate);
  const home = await cached(near.trim());
  const labels = [
    ...new Set(
      picks.flatMap((pick) => {
        const label = pick.venue?.trim();
        return label ? [label] : [];
      }),
    ),
  ];
  const points = new Map<string, { lat: number; lng: number } | null>();
  const queue = [...labels];
  const workers = Array.from({ length: Math.min(8, queue.length) }, async () => {
    while (queue.length > 0) {
      const label = queue.shift();
      if (!label) return;
      points.set(label, await cached(label));
    }
  });
  await Promise.all(workers);
  return Promise.all(
    picks.map(async (pick) => {
      const label = pick.venue?.trim() || null;
      const point = label ? (points.get(label) ?? null) : null;
      return withPlaceFacts(pick, home, point);
    }),
  );
}

/** Nearest first. A pick the locator cannot place stays behind the ones it can. */
export async function rankPicksByDistance(
  picks: readonly ActivityPick[],
  near: string | null | undefined,
  locate: ((label: string) => Promise<{ lat: number; lng: number } | null>) | undefined,
  preferCheap?: boolean | null,
): Promise<ActivityPick[]> {
  if (!near?.trim() || !locate) {
    return rankByPrice(picks, preferCheap);
  }
  const cached = memoLocate(locate);
  const home = await cached(near.trim());
  const labels = [
    ...new Set(
      picks.flatMap((pick) => {
        const label = pick.venue?.trim();
        return label ? [label] : [];
      }),
    ),
  ];
  const points = new Map<string, { lat: number; lng: number } | null>();
  const queue = [...labels];
  const workers = Array.from({ length: Math.min(8, queue.length) }, async () => {
    while (queue.length > 0) {
      const label = queue.shift();
      if (!label) return;
      points.set(label, await cached(label));
    }
  });
  await Promise.all(workers);
  const scored = await Promise.all(
    picks.map(async (pick, index) => {
      const label = pick.venue?.trim() || null;
      const point = label ? (points.get(label) ?? null) : null;
      return {
        pick: await withPlaceFacts(pick, home, point),
        index,
        km: home && point ? distanceKm(home, point) : Number.POSITIVE_INFINITY,
      };
    }),
  );
  if (!home || picks.length < 2) {
    return rankByPrice(
      scored.map((entry) => entry.pick),
      preferCheap,
    );
  }
  scored.sort((left, right) => {
    if (left.km !== right.km) return left.km - right.km;
    if (preferCheap === true) {
      const price = comparePrice(left.pick, right.pick);
      if (price !== 0) return price;
    }
    return left.index - right.index;
  });
  return scored.map((entry) => entry.pick);
}

interface CatalogDropCounts {
  droppedTime: number;
  droppedDay: number;
  droppedLevel: number;
  droppedAge: number;
  droppedPlace: number;
}

function emptyDropCounts(): CatalogDropCounts {
  return { droppedTime: 0, droppedDay: 0, droppedLevel: 0, droppedAge: 0, droppedPlace: 0 };
}

/** Empty or near-empty: no fitting class, or at most one kept row. */
function catalogSearchIsThin(picks: readonly ActivityPick[]): boolean {
  const fitting = picks.filter(pickHasFit);
  return fitting.length <= 1;
}

function logCatalogEmpty(counts: CatalogDropCounts, picks: readonly ActivityPick[]): void {
  if (!catalogSearchIsThin(picks)) return;
  console.info(
    {
      ...counts,
      kept: picks.length,
      fitting: picks.filter(pickHasFit).length,
    },
    'activity lane: toronto catalog empty',
  );
}

function swimDropCounts(
  items: readonly ActiveNetItem[],
  constraints: TorontoFindConstraints | undefined,
  ageMonths: readonly number[] | undefined,
  near: string | null | undefined,
  town: string | null | undefined,
): CatalogDropCounts {
  const counts = emptyDropCounts();
  const stated = statedFindArea(near, town);
  for (const item of items) {
    const pick = swimPick(item);
    if (!pick) continue;
    if (constraints?.day && !catalogDayFits(item.days_of_week, constraints.day))
      counts.droppedDay += 1;
    if (
      constraints?.time &&
      !hourFitsTime(startHour(item.time_range), constraints.time, constraints.avoidMidday)
    ) {
      counts.droppedTime += 1;
    }
    if (constraints?.level && !catalogFitsLevel(item.name, constraints.level))
      counts.droppedLevel += 1;
    if (!fitsAge(pick.ageFit ?? '', ageMonths)) counts.droppedAge += 1;
    if (
      stated &&
      !(
        (pick.venue ?? '').toLowerCase().includes(stated.toLowerCase()) ||
        (pick.area ?? '').toLowerCase().includes(stated.toLowerCase())
      )
    ) {
      counts.droppedPlace += 1;
    }
  }
  return counts;
}

function finish(picks: readonly ActivityPick[], counts?: CatalogDropCounts): TorontoRecRead {
  const kept = picks.slice(0, MAX_PICKS);
  if (counts) logCatalogEmpty(counts, kept);
  if (kept.length === 0) return { status: 'none' };
  console.info(
    { picks: kept.length, withUrl: kept.filter((pick) => pick.url).length },
    'activity lane: toronto official listings',
  );
  return { status: 'picks', picks: [...kept] };
}

function catalogPrice(label: string | undefined): string | null {
  const text = label?.trim() ?? '';
  if (text === '' || /^view fee/i.test(text)) return null;
  return text;
}

/** List capacity minus enrolled. Fixtures that omit enrolled keep `total_open`. */
function catalogOpenings(item: ActiveNetItem): number | undefined {
  if (typeof item.total_open !== 'number') return undefined;
  if (typeof item.already_enrolled === 'number' && Number.isFinite(item.already_enrolled)) {
    return Math.max(0, item.total_open - item.already_enrolled);
  }
  return item.total_open;
}

const FEE_DETAILS =
  'https://anc.ca.apm.activecommunities.com/toronto/rest/activity/detail/estimateprice';

/** Dollar charges from the fee-details document. Percent discounts are not a fee. */
export function feeLabelFromEstimate(payload: unknown): string | null {
  const estimate = (
    payload as {
      body?: {
        estimateprice?: {
          free?: boolean;
          estimate_price?: unknown;
          prices?: { details?: { price?: unknown }[] }[];
        };
      };
    }
  ).body?.estimateprice;
  if (!estimate) return null;
  if (estimate.free === true) return '$0.00';
  if (typeof estimate.estimate_price === 'string') {
    const listed = catalogPrice(estimate.estimate_price);
    if (listed && catalogFeeCeiling(listed) != null) return listed;
  }
  const amounts: number[] = [];
  for (const block of estimate.prices ?? []) {
    for (const detail of block.details ?? []) {
      if (typeof detail.price !== 'string' || detail.price.includes('%')) continue;
      const amount = catalogFeeCeiling(detail.price);
      if (amount != null) amounts.push(amount);
    }
  }
  if (amounts.length === 0) return null;
  const low = Math.min(...amounts);
  const high = Math.max(...amounts);
  if (low === high) return `$${low.toFixed(2)}`;
  return `$${low.toFixed(2)}–$${high.toFixed(2)}`;
}

const FEE_DETAIL_CONCURRENCY = 8;

async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) continue;
      out[index] = await fn(item);
    }
  });
  await Promise.all(workers);
  return out;
}

function needsFeeDetails(
  item: ActiveNetItem,
  constraints: TorontoFindConstraints | undefined,
  ageMonths: readonly number[] | undefined,
): boolean {
  if (constraints?.maxPrice == null) return false;
  if (catalogPrice(item.fee?.label)) return false;
  if (typeof item.id !== 'number') return false;
  const withoutPrice = { ...constraints, maxPrice: null };
  if (!matchesConstraints(item, withoutPrice)) return false;
  const pick = swimPick(item);
  if (!pick || !fitsAge(pick.ageFit, ageMonths)) return false;
  return catalogOpenings(item) !== 0;
}

async function resolveOneFee(
  item: ActiveNetItem,
  client: TorontoRecClient,
): Promise<ActiveNetItem> {
  if (typeof item.id !== 'number') return item;
  try {
    const label = await client.feeDetails?.(item.id);
    if (!label) return item;
    return { ...item, fee: { label } };
  } catch (error) {
    console.error({ reason: 'activenet_fee' }, 'activity lane: toronto fee details unread');
    void error;
    return item;
  }
}

function pricedFitInHand(
  items: readonly ActiveNetItem[],
  constraints: TorontoFindConstraints | undefined,
  ageMonths: readonly number[] | undefined,
  offered?: readonly string[] | null,
): boolean {
  if (constraints?.maxPrice == null) return true;
  for (const item of items) {
    const price = catalogPrice(item.fee?.label);
    if (!price) continue;
    const withoutUnknown = { ...constraints };
    if (!matchesConstraints(item, withoutUnknown)) continue;
    const pick = swimPick(item);
    if (!pick || !fitsAge(pick.ageFit, ageMonths)) continue;
    if (pickWasOffered(pick, offered)) continue;
    if (catalogOpenings(item) === 0) continue;
    const amount = catalogFeeCeiling(price);
    if (amount != null && amount <= constraints.maxPrice) return true;
  }
  return false;
}

async function resolveUnknownFees(
  items: readonly ActiveNetItem[],
  client: TorontoRecClient,
  constraints: TorontoFindConstraints | undefined,
  ageMonths: readonly number[] | undefined,
  offered?: readonly string[] | null,
): Promise<ActiveNetItem[]> {
  if (constraints?.maxPrice == null || !client.feeDetails) return [...items];
  if (pricedFitInHand(items, constraints, ageMonths, offered)) return [...items];
  const wanted = new Set<number>();
  for (const item of items) {
    if (wanted.size >= FEE_DETAIL_CAP) break;
    if (!needsFeeDetails(item, constraints, ageMonths) || typeof item.id !== 'number') continue;
    const pick = swimPick(item);
    if (pick && pickWasOffered(pick, offered)) continue;
    wanted.add(item.id);
  }
  return mapPool(items, FEE_DETAIL_CONCURRENCY, async (item) => {
    if (typeof item.id !== 'number' || !wanted.has(item.id)) return item;
    return resolveOneFee(item, client);
  });
}

function weekendDay(raw: string | null | undefined): boolean {
  const days = (raw ?? '').toLowerCase();
  return days.includes('sat') || days.includes('sun');
}

function namedWeekdayFits(raw: string | null | undefined, weekday: string | null): boolean {
  if (!weekday) return true;
  return (raw ?? '').toLowerCase().includes(weekday.slice(0, 3));
}

const MONTH_LABEL: Record<string, number> = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
};

function parseCatalogDate(raw: string): Date | null {
  const match = /^([A-Za-z]+) (\d{1,2}), (\d{4})$/.exec(raw.trim());
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const month = MONTH_LABEL[match[1].toLowerCase()];
  if (!month) return null;
  const date = new Date(Date.UTC(Number(match[3]), month - 1, Number(match[2])));
  return Number.isFinite(date.getTime()) ? date : null;
}

/** A session overlaps the months the model named. Unparsed dates stay. */
function sessionOverlapsMonths(
  range: string | null | undefined,
  months: readonly number[] | null,
): boolean {
  if (!months || months.length === 0) return true;
  const text = range?.trim() ?? '';
  const match = /^([A-Za-z]+ \d{1,2}, \d{4}) to ([A-Za-z]+ \d{1,2}, \d{4})$/.exec(text);
  if (!match?.[1] || !match[2]) return true;
  const start = parseCatalogDate(match[1]);
  const end = parseCatalogDate(match[2]);
  if (!start || !end || end < start) return true;
  const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
  while (cursor <= last) {
    if (months.includes(cursor.getUTCMonth() + 1)) return true;
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return false;
}

function weekdayDay(raw: string | null | undefined): boolean {
  const days = (raw ?? '').toLowerCase();
  return (
    days.includes('mon') ||
    days.includes('tue') ||
    days.includes('wed') ||
    days.includes('thu') ||
    days.includes('fri')
  );
}

function hourFitsTime(
  hour: number | null,
  time: TorontoTime | null | undefined,
  avoidMidday?: boolean | null,
): boolean {
  if (avoidMidday === true && hour !== null && hour >= 11 && hour < 15) return false;
  if (!time) return true;
  if (hour === null) return true;
  if (time === 'morning') return hour < 12;
  if (time === 'midday') return hour >= 11 && hour < 15;
  if (time === 'afternoon') return hour >= 12 && hour < 17;
  if (time === 'late_afternoon') return hour >= 15 && hour < 18;
  if (time === 'after_school') return hour >= AFTER_SCHOOL_HOUR;
  if (time === 'evening') return hour >= 17;
  return true;
}

function startHour(timeRange: string | null | undefined): number | null {
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)/i.exec((timeRange ?? '').trim());
  if (!match) return null;
  let hour = Number(match[1]);
  const suffix = (match[3] ?? '').toUpperCase();
  if (suffix === 'PM' && hour < 12) hour += 12;
  if (suffix === 'AM' && hour === 12) hour = 0;
  return hour;
}

function catalogNamesLevel(name: string | null | undefined, level: string): boolean {
  const needle = level.trim().toLowerCase();
  if (needle === '') return true;
  return (name ?? '').toLowerCase().includes(needle);
}

/**
 * Map the model's structured level onto the catalog's own names. Swim beginner
 * is Ultra Swim 1 and 2. A name that already carries the level still fits.
 * This reads catalog names and the model's field, not a parent's words.
 */
function catalogFitsLevel(name: string | null | undefined, level: string): boolean {
  if (catalogNamesLevel(name, level)) return true;
  const needle = level.trim().toLowerCase();
  if (needle !== 'beginner') return false;
  return /^ultra swim [12]\b/i.test((name ?? '').trim());
}

function matchesConstraints(
  item: ActiveNetItem,
  constraints: TorontoFindConstraints | undefined,
): boolean {
  if (!constraints) return true;
  if (constraints.days === 'weekday' && !weekdayDay(item.days_of_week)) return false;
  if (constraints.days === 'weekend' && !weekendDay(item.days_of_week)) return false;
  if (!namedWeekdayFits(item.days_of_week, windowWeekdayName(constraints.window))) return false;
  if (!sessionOverlapsMonths(item.date_range, windowMonths(constraints.window))) return false;
  if (!catalogDayFits(item.days_of_week, constraints.day)) return false;
  if (constraints.level && !catalogFitsLevel(item.name, constraints.level)) return false;
  if (!hourFitsTime(startHour(item.time_range), constraints.time, constraints.avoidMidday)) {
    return false;
  }
  if (nameIsExcluded(item.name, constraints.exclude)) return false;
  if (constraints.shortCommitment === true && sessionIsLong(item.date_range)) return false;
  if (!catalogFeeFitsMax(item.fee?.label, constraints.maxPrice)) return false;
  return true;
}

function nameIsExcluded(
  name: string | null | undefined,
  exclude: readonly string[] | null | undefined,
): boolean {
  if (!exclude || exclude.length === 0) return false;
  const hay = (name ?? '').toLowerCase();
  return exclude.some((word) => {
    const needle = word.trim().toLowerCase();
    return needle.length > 0 && hay.includes(needle);
  });
}

/** A session longer than four months is a long commitment. Unparsed dates stay. */
function sessionIsLong(range: string | null | undefined): boolean {
  const text = range?.trim() ?? '';
  const match = /^([A-Za-z]+ \d{1,2}, \d{4}) to ([A-Za-z]+ \d{1,2}, \d{4})$/.exec(text);
  if (!match?.[1] || !match[2]) return false;
  const start = Date.parse(match[1]);
  const end = Date.parse(match[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return false;
  return end - start > 120 * 24 * 60 * 60 * 1000;
}

function pickPrice(pick: ActivityPick): number | null {
  const match = /\$?\s*(\d+(?:\.\d+)?)/.exec(pick.price ?? '');
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function rankByPrice(
  picks: readonly ActivityPick[],
  preferCheap: boolean | null | undefined,
): ActivityPick[] {
  if (preferCheap !== true) return [...picks];
  return [...picks].sort(comparePrice);
}

function skateDayFits(pick: ActivityPick, days: 'weekday' | 'weekend'): boolean {
  const when = pick.when ?? '';
  const weekend = /saturday|sunday/i.test(when);
  return days === 'weekend' ? weekend : !weekend;
}

function skateMatchesConstraints(
  pick: ActivityPick,
  constraints: TorontoFindConstraints | undefined,
): boolean {
  if (!constraints) return true;
  if (constraints.access === 'registered') return false;
  const when = pick.when ?? '';
  if (constraints.days === 'weekday' && !skateDayFits(pick, 'weekday')) return false;
  if (constraints.days === 'weekend' && !skateDayFits(pick, 'weekend')) return false;
  if (!namedWeekdayFits(when, windowWeekdayName(constraints.window))) return false;
  if (!catalogDayFits(when, constraints.day)) return false;
  if (!catalogFeeFitsMax(pick.price, constraints.maxPrice)) return false;
  if (constraints.level && !catalogFitsLevel(pick.name, constraints.level)) return false;
  if (
    !hourFitsTime(
      startHour(when.replace(/^[A-Za-z]+s?\s+/, '')),
      constraints.time,
      constraints.avoidMidday,
    )
  ) {
    return false;
  }
  if (nameIsExcluded(pick.name, constraints.exclude)) return false;
  return true;
}

function householdGap(ageFit: string, ageMonths: readonly number[] | undefined): number | null {
  if (!ageMonths || ageMonths.length === 0) return 0;
  let best: number | null = null;
  for (const months of ageMonths) {
    const gap = ageGapMonths(ageFit, months);
    if (gap === null) return 0;
    if (best === null || gap < best) best = gap;
  }
  return best;
}

function sortKeyword(picks: readonly ActivityPick[]): ActivityPick[] {
  return [...picks].sort((left, right) => {
    const leftAdapted = left.adapted ? 1 : 0;
    const rightAdapted = right.adapted ? 1 : 0;
    if (leftAdapted !== rightAdapted) return leftAdapted - rightAdapted;
    return left.name.localeCompare(right.name);
  });
}

interface KeywordRow {
  item: ActiveNetItem;
  pick: ActivityPick;
}

function keywordRows(
  items: readonly ActiveNetItem[],
  constraints?: TorontoFindConstraints,
): KeywordRow[] {
  const seen = new Set<number>();
  const rows: KeywordRow[] = [];
  for (const item of items) {
    if (!matchesConstraints(item, constraints)) continue;
    if (typeof item.id === 'number') {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
    }
    const pick = swimPick(item);
    if (!pick) continue;
    const price = catalogPrice(item.fee?.label);
    const openings = catalogOpenings(item);
    rows.push({
      item,
      pick: {
        ...pick,
        price,
        access: 'register_at_venue',
        ...(openings !== undefined ? { openings } : {}),
      },
    });
  }
  return rows;
}

function openRows(rows: readonly KeywordRow[]): KeywordRow[] {
  return rows.filter((row) => row.pick.openings !== 0);
}

/**
 * Exact age fits first. A weekend ask with only weekday sections keeps those
 * and marks them. When nothing fits, the closest band is the alternative, so
 * a real row is not reported as nothing.
 */
function chooseKeywordPicks(
  items: readonly ActiveNetItem[],
  ageMonths: readonly number[] | undefined,
  window: 'weekend' | null,
  constraints?: TorontoFindConstraints,
): ActivityPick[] {
  const rows = keywordRows(items, constraints);
  const exact = rows.filter((row) => fitsAge(row.pick.ageFit, ageMonths));
  const weekend =
    window === 'weekend' || windowIsWeekendDropIn(constraints?.window)
      ? exact.filter((row) => weekendDay(row.item.days_of_week))
      : exact;
  const weekday =
    window === 'weekend' || windowIsWeekendDropIn(constraints?.window)
      ? exact.filter((row) => !weekendDay(row.item.days_of_week))
      : [];
  const openWeekend = openRows(weekend);
  const openWeekday = openRows(weekday);
  if (openWeekend.length > 0) {
    return sortKeyword(openWeekend.map((row) => row.pick));
  }
  if (weekend.length > 0) return sortKeyword(weekend.map((row) => row.pick));
  if (openWeekday.length > 0) {
    return sortKeyword(
      openWeekday.map((row) => ({ ...row.pick, alternative: 'other_session' as const })),
    );
  }
  if (weekday.length > 0) {
    return sortKeyword(
      weekday.map((row) => ({ ...row.pick, alternative: 'other_session' as const })),
    );
  }
  const ranked = rows
    .map((row) => ({ row, gap: householdGap(row.pick.ageFit, ageMonths) }))
    .filter(
      (entry): entry is { row: KeywordRow; gap: number } => entry.gap !== null && entry.gap > 0,
    )
    .sort((left, right) => left.gap - right.gap);
  const near = ranked.filter((entry) => entry.gap <= 24);
  const pool = near.length > 0 ? near : ranked.slice(0, 1);
  const openNear = pool.filter((entry) => entry.row.pick.openings !== 0);
  const chosen = (openNear.length > 0 ? openNear : pool).map((entry) => ({
    ...entry.row.pick,
    alternative: 'nearby_age' as const,
  }));
  return sortKeyword(chosen);
}

/** ActiveNet `days_of_week` is seven bits, Sunday first. */
const DAY_MASK: Record<FindDay, string> = {
  sunday: '1000000',
  monday: '0100000',
  tuesday: '0010000',
  wednesday: '0001000',
  thursday: '0000100',
  friday: '0000010',
  saturday: '0000001',
};

function daysOfWeekMask(day: FindDay | null | undefined): string | null {
  return day ? DAY_MASK[day] : null;
}

interface ActiveNetWalk {
  daysOfWeek?: string | null;
  minAge?: number | null;
  maxAge?: number | null;
  openSpots?: number | null;
  pageCap: number;
  pageBatch: number;
}

/**
 * Year edges sent to ActiveNet. Newborn, toddler, and preschool share 0-4:
 * a 0-0 or 4-4 request is an exact age. Teenager stops at the 18-year ceiling.
 */
const STAGE_YEAR_EDGES = {
  newborn: { minAge: 0, maxAge: 4 },
  toddler: { minAge: 0, maxAge: 4 },
  preschool: { minAge: 0, maxAge: 4 },
  child: { minAge: 5, maxAge: 12 },
  teenager: { minAge: 13, maxAge: 17 },
} as const;

/**
 * ActiveNet may see a stage band, never an exact age. The band covers every
 * household age, widened from the youngest stage floor to the oldest stage ceiling.
 */
function householdStageBandYears(
  ageMonths: readonly number[] | undefined,
): { minAge: number; maxAge: number } | null {
  if (!ageMonths || ageMonths.length === 0) return null;
  const edges = ageMonths
    .filter((months) => Number.isFinite(months) && months >= 0)
    .map((months) => STAGE_YEAR_EDGES[stageFromAgeInMonths(months)]);
  if (edges.length === 0) return null;
  return {
    minAge: Math.min(...edges.map((edge) => edge.minAge)),
    maxAge: Math.max(...edges.map((edge) => edge.maxAge)),
  };
}

async function readActiveNetPage(
  client: TorontoRecClient,
  keyword: string,
  dateAfter: string | null,
  page: number,
  walk: ActiveNetWalk,
): Promise<ActiveNetItem[]> {
  return client.activeNet({
    keyword,
    dateAfter,
    page,
    daysOfWeek: walk.daysOfWeek ?? null,
    minAge: walk.minAge ?? null,
    maxAge: walk.maxAge ?? null,
    openSpots: walk.openSpots ?? null,
  });
}

/** Walk ActiveNet pages of 20 until a short page or the page cap. */
async function readPagedActiveNet(
  client: TorontoRecClient,
  keyword: string,
  dateAfter: string | null,
  signal: AbortSignal | undefined,
  walk: ActiveNetWalk,
  onItems?: (items: readonly ActiveNetItem[]) => void,
): Promise<{ items: ActiveNetItem[]; failed: boolean }> {
  const items: ActiveNetItem[] = [];
  if (signal?.aborted) return { items, failed: false };
  try {
    const first = await readActiveNetPage(client, keyword, dateAfter, 1, walk);
    items.push(...first);
    onItems?.(first);
    if (first.length < KEYWORD_PAGE_SIZE) return { items, failed: false };
  } catch (error) {
    if (signal?.aborted) return { items, failed: items.length === 0 };
    console.error({ reason: 'activenet' }, 'activity lane: toronto official read failed');
    void error;
    return { items, failed: items.length === 0 };
  }
  let page = 2;
  while (page <= walk.pageCap) {
    if (signal?.aborted) break;
    const batch: number[] = [];
    for (let offset = 0; offset < walk.pageBatch && page + offset <= walk.pageCap; offset += 1) {
      batch.push(page + offset);
    }
    const settled = await Promise.allSettled(
      batch.map((pageNumber) => readActiveNetPage(client, keyword, dateAfter, pageNumber, walk)),
    );
    let stop = false;
    let batchFailed = false;
    for (const result of settled) {
      if (result.status === 'rejected') {
        if (signal?.aborted) return { items, failed: items.length === 0 };
        console.error({ reason: 'activenet' }, 'activity lane: toronto official read failed');
        batchFailed = true;
        continue;
      }
      items.push(...result.value);
      onItems?.(result.value);
      if (result.value.length < KEYWORD_PAGE_SIZE) stop = true;
    }
    if (batchFailed && items.length === 0) return { items, failed: true };
    if (stop) break;
    page += batch.length;
  }
  return { items, failed: false };
}

async function readOneKeyword(
  client: TorontoRecClient,
  keyword: string,
  today: string | null,
  _ageMonths: readonly number[] | undefined,
  _window: 'weekend' | null,
  signal: AbortSignal | undefined,
  constraints?: TorontoFindConstraints,
  onItems?: (items: readonly ActiveNetItem[]) => void,
  ageMonths?: readonly number[],
): Promise<{ items: ActiveNetItem[]; failed: boolean }> {
  const unnamed = keyword.trim().length === 0;
  const ages = unnamed ? householdStageBandYears(ageMonths) : null;
  const openRequired = Boolean(
    constraints?.day || constraints?.time || constraints?.maxPrice != null,
  );
  return readPagedActiveNet(
    client,
    keyword,
    today,
    signal,
    {
      daysOfWeek: daysOfWeekMask(constraints?.day),
      minAge: ages?.minAge ?? null,
      maxAge: ages?.maxAge ?? null,
      openSpots: unnamed && openRequired ? 1 : null,
      pageCap: unnamed ? UNNAMED_PAGE_CAP : KEYWORD_PAGE_CAP,
      pageBatch: KEYWORD_PAGE_BATCH,
    },
    onItems,
  );
}

/**
 * One ActiveNet word per search, run together under the caller's signal.
 * Rows are merged and deduped, then exact age fits are chosen once, so a
 * synonym that fits the child beats a nearer page that does not.
 */
async function readKeywordCatalog(
  client: TorontoRecClient,
  keywords: readonly string[],
  today: string | null,
  ageMonths: readonly number[] | undefined,
  window: 'weekend' | null,
  signal?: AbortSignal,
  constraints?: TorontoFindConstraints,
  near?: string | null,
  locate?: (label: string) => Promise<{ lat: number; lng: number } | null>,
  offered?: readonly string[] | null,
  town?: string | null,
): Promise<TorontoRecRead> {
  const words = acceptCatalogKeywords([...keywords]);
  // An empty word is the city class catalog: age and a city, with no activity named.
  const searchWords = words.length > 0 ? words : [''];
  const parts = await Promise.all(
    searchWords.map((keyword) =>
      readOneKeyword(
        client,
        keyword,
        today,
        ageMonths,
        window,
        signal,
        constraints,
        undefined,
        ageMonths,
      ),
    ),
  );
  const items = await resolveUnknownFees(
    parts.flatMap((part) => part.items),
    client,
    constraints,
    ageMonths,
    offered,
  );
  const constraintInput = {
    day: constraints?.day,
    time: constraints?.time,
    maxPrice: constraints?.maxPrice,
    ageMonths,
    openSpots: Boolean(constraints?.day || constraints?.time || constraints?.maxPrice != null),
    statedArea: statedFindArea(near, town),
  };
  const classConstrained = hasClassFindConstraints(constraintInput);
  const candidates = classConstrained
    ? keywordRows(items, {
        ...constraints,
        // Day, time, and price stay on the ranker so a miss can still be the
        // one alternative. Window, weekday band, level, and avoid-midday stay
        // on the candidate set.
        day: null,
        time: null,
        maxPrice: null,
      }).map((row) => row.pick)
    : [];
  // Place facts before the alternative pick: area is a stated constraint, and
  // the fee ranker cannot see it until the venue is placed.
  const placedCandidates = classConstrained
    ? await attachPickPlaceFacts(candidates, near, locate)
    : candidates;
  const fitted = classConstrained
    ? rankClassPicksAfterOffered(placedCandidates, offered, constraintInput)
    : chooseKeywordPicks(items, ageMonths, window, constraints);
  // Name order is a catalog concern. The ranker keeps the caller's fit order.
  const namedFits = classConstrained
    ? [...fitted].sort((left, right) => {
        const leftOpen = left.openings !== 0;
        const rightOpen = right.openings !== 0;
        if (leftOpen !== rightOpen) return leftOpen ? -1 : 1;
        return left.name.localeCompare(right.name);
      })
    : fitted;
  const picks = await rankPicksByDistance(
    classConstrained
      ? preferKeywordNamePicks(namedFits, words)
      : picksAfterOffered(preferKeywordNamePicks(namedFits, words), offered),
    near,
    locate,
    constraints?.preferCheap,
  );
  const dropCounts = swimDropCounts(items, constraints, ageMonths, near, town);
  if (picks.length > 0) return finish(picks, dropCounts);
  if (parts.some((part) => part.failed) && items.length === 0) {
    return { status: 'unavailable', reason: 'activenet' };
  }
  logCatalogEmpty(dropCounts, []);
  return { status: 'none' };
}

async function readWeekendDropIn(
  client: TorontoRecClient,
  today: string | null,
  ageMonths: readonly number[] | undefined,
  window?: string | null,
  offered?: readonly string[] | null,
): Promise<TorontoRecRead> {
  const skateRead = await readSkate(client, today);
  if (skateRead.failed) {
    console.error({ reason: 'drop_in' }, 'activity lane: toronto official read failed');
  }
  const fitted = preferCaregiver(skateRead.picks).filter((pick) => fitsAge(pick.ageFit, ageMonths));
  const weekend = picksAfterOffered(
    fitted.filter((pick) => /saturday|sunday/i.test(pick.when ?? '')),
    offered,
  );
  const weekday = picksAfterOffered(
    fitted.filter((pick) => !/saturday|sunday/i.test(pick.when ?? '')),
    offered,
  );
  const wanted = windowWeekdayName(window);
  const matched = wanted ? weekend.filter((pick) => namedWeekdayFits(pick.when, wanted)) : weekend;
  // Rank later: slicing here dropped nearer halls before distance was known.
  if (matched.length > 0) return { status: 'picks', picks: matched };
  if (wanted && weekend.length > 0) {
    return {
      status: 'picks',
      picks: weekend.map((pick) => ({ ...pick, alternative: 'other_session' as const })),
    };
  }
  if (weekend.length > 0) return { status: 'picks', picks: weekend };
  if (weekday.length > 0) {
    return {
      status: 'picks',
      picks: weekday.map((pick) => ({ ...pick, alternative: 'other_session' as const })),
    };
  }
  if (skateRead.hadRows) return { status: 'none' };
  if (skateRead.failed) return { status: 'unavailable', reason: 'drop_in' };
  return { status: 'skip' };
}

export async function readTorontoRec(
  query: ActivityQuery,
  options: {
    ageMonths?: readonly number[];
    client?: TorontoRecClient;
    /** The lane model's field. Absent or `none` does not read a catalog. */
    program?: TorontoProgram;
    /** ActiveNet word for `keyword` and `weekend`. Never a child's name or age. */
    keyword?: string;
    /** Up to three synonyms. When set, they are the search. `keyword` is the fallback. */
    keywords?: readonly string[];
    /** Stops every keyword read together. Absent, each fetch keeps its own timeout. */
    signal?: AbortSignal;
    days?: TorontoFindConstraints['days'];
    level?: TorontoFindConstraints['level'];
    access?: TorontoFindConstraints['access'];
    time?: TorontoFindConstraints['time'];
    avoidMidday?: TorontoFindConstraints['avoidMidday'];
    exclude?: TorontoFindConstraints['exclude'];
    preferCheap?: TorontoFindConstraints['preferCheap'];
    shortCommitment?: TorontoFindConstraints['shortCommitment'];
    /** The model's find window. Never read off the parent's text. */
    window?: string | null;
    day?: TorontoFindConstraints['day'];
    maxPrice?: TorontoFindConstraints['maxPrice'];
    /** Coarse home area used only to rank picks. Never sent to ActiveNet. */
    near?: string | null;
    locate?: (label: string) => Promise<{ lat: number; lng: number } | null>;
    /** Venue keys or page refs already offered. Left out before the three-pick cap. */
    offered?: readonly string[] | null;
  } = {},
): Promise<TorontoRecRead> {
  if (!isTorontoTown(query.town)) return { status: 'skip' };
  let intent = options.program ?? 'none';
  if (intent === 'none') return { status: 'skip' };
  const window = options.window ?? query.window;
  const constraints: TorontoFindConstraints = {
    days: options.days ?? windowDaysConstraint(window),
    level: options.level ?? null,
    access: options.access ?? null,
    time: options.time ?? null,
    avoidMidday: options.avoidMidday ?? null,
    exclude: options.exclude ?? null,
    preferCheap: options.preferCheap ?? null,
    shortCommitment: options.shortCommitment ?? null,
    window,
    day: options.day ?? acceptFindDay(windowWeekdayName(window)),
    maxPrice: options.maxPrice ?? null,
  };
  const client = options.client ?? defaultTorontoRecClient(options.signal);
  const today = todayOf(query);
  let words = acceptCatalogKeywords(
    options.keywords && options.keywords.length > 0
      ? [...options.keywords]
      : (options.keyword ?? ''),
  );
  // A registered skating class is an ActiveNet program, not a drop-in leisure skate.
  if (constraints.access === 'registered' && (intent === 'skate' || intent === 'both')) {
    intent = 'keyword';
    if (words.length === 0) words = ['Learn to Skate'];
  }
  if (intent === 'keyword') {
    if (words.length === 0 && !constraints.day) {
      return { status: 'skip' };
    }
    return readKeywordCatalog(
      client,
      words,
      today,
      options.ageMonths,
      constraints.days === 'weekend' ? 'weekend' : null,
      options.signal,
      constraints,
      options.near,
      options.locate,
      options.offered,
      query.town,
    );
  }
  if (intent === 'weekend') {
    if (words.length > 0) {
      return readKeywordCatalog(
        client,
        words,
        today,
        options.ageMonths,
        'weekend',
        options.signal,
        constraints,
        options.near,
        options.locate,
        options.offered,
        query.town,
      );
    }
    const weekend = await readWeekendDropIn(
      client,
      today,
      options.ageMonths,
      window,
      options.offered,
    );
    if (weekend.status !== 'picks' || !weekend.picks) return weekend;
    return finish(
      await rankPicksByDistance(
        picksAfterOffered(weekend.picks, options.offered),
        options.near,
        options.locate,
        constraints.preferCheap,
      ),
    );
  }

  const swimRead =
    intent === 'swim' || intent === 'both'
      ? await readSwim(client, today)
      : { items: [], failed: false };
  const swimItems = await resolveUnknownFees(
    swimRead.items,
    client,
    constraints,
    undefined,
    options.offered,
  );
  const skateRead =
    intent === 'skate' || intent === 'both'
      ? await readSkate(client, today)
      : { picks: [], failed: false, hadRows: false };
  if (swimRead.failed)
    console.error({ reason: 'activenet' }, 'activity lane: toronto official read failed');
  if (skateRead.failed)
    console.error({ reason: 'drop_in' }, 'activity lane: toronto official read failed');

  const swimCandidates = keepLatestSession(swimItems)
    .map(swimPick)
    .filter((pick): pick is ActivityPick => pick !== null)
    .filter((pick) => !nameIsExcluded(pick.name, constraints.exclude));
  const openRequired = Boolean(constraints.day || constraints.time || constraints.maxPrice != null);
  const swimFits = keepLatestSession(
    swimItems.filter((item) => matchesConstraints(item, constraints)),
  )
    .map(swimPick)
    .filter((pick): pick is ActivityPick => pick !== null)
    .filter((pick) => fitsAge(pick.ageFit ?? '', options.ageMonths))
    .filter((pick) => !nameIsExcluded(pick.name, constraints.exclude))
    .filter((pick) => !openRequired || pick.openings !== 0);
  const swimConstraintInput = {
    day: constraints.day,
    time: constraints.time,
    maxPrice: constraints.maxPrice,
    ageMonths: options.ageMonths,
    openSpots: Boolean(constraints.day || constraints.time || constraints.maxPrice != null),
    statedArea: statedFindArea(options.near, query.town),
  };
  const placedSwimFits = await attachPickPlaceFacts(swimFits, options.near, options.locate);
  const placedSwimCandidates = await attachPickPlaceFacts(
    swimCandidates,
    options.near,
    options.locate,
  );
  // Rank fits here, before distance. runNamedFind ranks again and keeps fit order.
  const swimPicks = hasClassFindConstraints(swimConstraintInput)
    ? rankPicksByConstraints(
        placedSwimFits.length > 0 ? placedSwimFits : placedSwimCandidates,
        swimConstraintInput,
      )
    : swimFits.length > 0
      ? swimFits
      : rankPicksByConstraints(placedSwimCandidates, {
          day: constraints.day,
          time: constraints.time,
          maxPrice: constraints.maxPrice,
          ageMonths: options.ageMonths,
          statedArea: swimConstraintInput.statedArea,
        });
  const skateCandidates = preferCaregiver(skateRead.picks);
  const skateFits = skateCandidates
    .filter((pick) => fitsAge(pick.ageFit ?? '', options.ageMonths))
    .filter((pick) => skateMatchesConstraints(pick, constraints));
  const placedSkateFits = await attachPickPlaceFacts(skateFits, options.near, options.locate);
  const placedSkateCandidates = await attachPickPlaceFacts(
    skateCandidates,
    options.near,
    options.locate,
  );
  const skatePicks = hasClassFindConstraints(swimConstraintInput)
    ? rankPicksByConstraints(
        placedSkateFits.length > 0 ? placedSkateFits : placedSkateCandidates,
        swimConstraintInput,
      )
    : skateFits.length > 0
      ? skateFits
      : rankPicksByConstraints(placedSkateCandidates, {
          day: constraints.day,
          time: constraints.time,
          maxPrice: constraints.maxPrice,
          ageMonths: options.ageMonths,
          statedArea: swimConstraintInput.statedArea,
        });

  const picks = await rankPicksByDistance(
    markAlreadyShownPicks(
      picksAfterOffered(
        intent === 'swim'
          ? swimPicks
          : intent === 'skate'
            ? skatePicks
            : [...swimPicks, ...skatePicks],
        options.offered,
      ),
      options.offered,
    ),
    options.near,
    options.locate,
    constraints.preferCheap,
  );
  const dropCounts = swimDropCounts(
    swimItems,
    constraints,
    options.ageMonths,
    options.near,
    query.town,
  );
  if (picks.length > 0) return finish(picks, dropCounts);

  const asked = [
    intent === 'swim' || intent === 'both'
      ? { failed: swimRead.failed, rows: swimRead.items.length > 0, reason: 'activenet' }
      : null,
    intent === 'skate' || intent === 'both'
      ? { failed: skateRead.failed, rows: skateRead.hadRows, reason: 'drop_in' }
      : null,
  ].filter((entry): entry is { failed: boolean; rows: boolean; reason: string } => entry !== null);
  // A catalog that answered, with nothing this age, must not be re-invented by the model.
  if (asked.some((entry) => entry.rows)) {
    logCatalogEmpty(dropCounts, []);
    return { status: 'none' };
  }
  const failed = asked.find((entry) => entry.failed);
  if (failed) return { status: 'unavailable', reason: failed.reason };
  return { status: 'skip' };
}

function defaultTorontoRecClient(signal?: AbortSignal): TorontoRecClient {
  return {
    activeNet: async ({
      keyword,
      dateAfter,
      page: pageNumber,
      daysOfWeek,
      minAge,
      maxAge,
      openSpots,
    }) => {
      const body = {
        activity_search_pattern: {
          activity_keyword: keyword,
          activity_select_param: 2,
          center_ids: [],
          days_of_week: daysOfWeek && /^[01]{7}$/.test(daysOfWeek) ? daysOfWeek : '0000000',
          activity_category_ids: [],
          activity_type_ids: [],
          activity_other_category_ids: [],
          date_before: '',
          date_after: dateAfter ?? '',
          ...(typeof minAge === 'number' ? { min_age: minAge } : {}),
          ...(typeof maxAge === 'number' ? { max_age: maxAge } : {}),
          ...(typeof openSpots === 'number' ? { open_spots: openSpots } : {}),
        },
        activity_transfer_pattern: {},
      };
      const page = {
        page_number: pageNumber ?? 1,
        total_records_per_page: KEYWORD_PAGE_SIZE,
        order_by: 'Name',
        order_option: 'ASC',
      };
      const payload = await readJson(ACTIVE_NET, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=utf-8',
          page_info: JSON.stringify(page),
        },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
      const items = (payload as { body?: { activity_items?: ActiveNetItem[] } }).body
        ?.activity_items;
      return Array.isArray(items) ? items : [];
    },
    feeDetails: async (activityId) => {
      try {
        const payload = await readJson(`${FEE_DETAILS}/${activityId}?locale=en-US`, {
          ...(signal ? { signal } : {}),
        });
        return feeLabelFromEstimate(payload);
      } catch (error) {
        console.error({ reason: 'activenet_fee' }, 'activity lane: toronto fee details unread');
        void error;
        return null;
      }
    },
    dropIn: async (courseTitle) => {
      const readPage = async (
        offset: number,
      ): Promise<{ records: DropInRecord[]; total: number | null }> => {
        const url = new URL(CKAN);
        url.searchParams.set('resource_id', DROP_IN_RESOURCE);
        url.searchParams.set('limit', String(DROP_IN_PAGE_SIZE));
        url.searchParams.set('offset', String(offset));
        url.searchParams.set('filters', JSON.stringify({ 'Course Title': courseTitle }));
        const payload = await readJson(url.toString(), signal ? { signal } : undefined);
        const result = (payload as { result?: { records?: DropInRecord[]; total?: number } })
          .result;
        const records = Array.isArray(result?.records) ? result.records : [];
        const total = typeof result?.total === 'number' ? result.total : null;
        return { records, total };
      };
      const first = await readPage(0);
      const records = [...first.records];
      if (first.records.length < DROP_IN_PAGE_SIZE) return records;
      if (first.total !== null && records.length >= first.total) return records;
      let offset = first.records.length;
      let pagesRead = 1;
      while (pagesRead < DROP_IN_PAGE_CAP) {
        if (first.total !== null && records.length >= first.total) break;
        const batch: number[] = [];
        for (
          let index = 0;
          index < DROP_IN_PAGE_BATCH && pagesRead + batch.length < DROP_IN_PAGE_CAP;
          index += 1
        ) {
          const nextOffset = offset + index * DROP_IN_PAGE_SIZE;
          if (first.total !== null && nextOffset >= first.total) break;
          batch.push(nextOffset);
        }
        if (batch.length === 0) break;
        const pages = await Promise.all(batch.map((pageOffset) => readPage(pageOffset)));
        let stop = false;
        for (const page of pages) {
          records.push(...page.records);
          pagesRead += 1;
          if (page.records.length < DROP_IN_PAGE_SIZE) stop = true;
        }
        if (stop) break;
        offset += batch.length * DROP_IN_PAGE_SIZE;
      }
      return records;
    },
    location: async (id) => {
      const url = new URL(CKAN);
      url.searchParams.set('resource_id', LOCATION_RESOURCE);
      url.searchParams.set('limit', '1');
      url.searchParams.set('filters', JSON.stringify({ 'Location ID': id }));
      const payload = await readJson(url.toString());
      const records = (payload as { result?: { records?: DropInLocation[] } }).result?.records;
      return records?.[0] ?? null;
    },
  };
}

async function readJson(url: string, init?: RequestInit): Promise<unknown> {
  const timeout = AbortSignal.timeout(FETCH_MS);
  const response = await fetch(url, {
    ...init,
    signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    headers: {
      Accept: 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  if (!response.ok) throw new Error(`toronto rec http ${response.status}`);
  return response.json() as Promise<unknown>;
}
