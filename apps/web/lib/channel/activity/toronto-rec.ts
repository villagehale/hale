import { acceptCatalogKeywords } from '~/lib/channel/activity/catalog-keyword';
import type { ActivityQuery } from '~/lib/channel/activity/deidentify';
import type { ActivityPick } from '~/lib/channel/activity/lane';
import { districtForFacility, facilityKey } from '~/lib/channel/activity/toronto-district';
import { acceptCalendarDate } from '~/lib/channel/intake/calendar-date';
import { ageGapMonths, fitsHouseholdAges } from '~/lib/channel/intake/pick-fit';
import { absoluteHttpsUrl } from '~/lib/format/http-url';

/**
 * City of Toronto recreation, read from the two catalogs that actually list a
 * program: ActiveNet (registered swim) and the city's open drop-in datastore
 * (skating times). Web search of the ActiveNet app returns a shell whose
 * title does not name the class, so the lane cannot stamp a page and the
 * model then invents "Guardian Swim" for a child who has aged out of it.
 *
 * The child's name and age never leave this process (rule #1). ActiveNet is
 * queried by the activity keyword, the days, and the dates. Age, the program
 * name, and the district are applied to the rows that come back. A fetch that
 * fails is named and the lane falls through to web search.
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
/** ActiveNet ignores a larger page, so a keyword read walks pages of 20. */
const KEYWORD_PAGE_SIZE = 20;
/**
 * The city's list is alphabetical, so the named activity often starts after
 * the first pages of description matches. Those pages are one round trip.
 */
const KEYWORD_PAGES = 8;
/** No day selected. The city's list treats this as every day. */
const ALL_DAYS = '0000000';
/**
 * Sunday is the first bit and Saturday the last. 1000000 is Sunday and
 * 0000001 is Saturday on the city's list, so the weekend is both.
 */
const WEEKEND_DAYS = '1000001';

export type TorontoRecStatus = 'skip' | 'picks' | 'none' | 'unavailable';

export interface TorontoRecRead {
  status: TorontoRecStatus;
  picks?: ActivityPick[];
  /** Named when a catalog request failed. Never the subject, a name, or a URL. */
  reason?: string;
  /** The date window was set and the catalog returned no row in it. */
  seasonEmpty?: boolean;
  /** Rows came back, and every age the catalog states excludes this child. */
  ageEmpty?: boolean;
}

export interface ActiveNetItem {
  id?: number;
  name?: string;
  age_description?: string;
  /** Inclusive lower age, in years, when the catalog sent a number. */
  age_min_year?: number;
  age_min_month?: number;
  /** Upper age. The catalog's "less than" bound: a child who has reached it does not fit. */
  age_max_year?: number;
  age_max_month?: number;
  days_of_week?: string;
  time_range?: string;
  date_range?: string;
  date_range_start?: string;
  date_range_end?: string;
  /** The catalog's own category, when the list row has one. */
  category?: string;
  detail_url?: string;
  fee?: { label?: string };
  location?: { label?: string };
  /** Spots still open. 0 is a full section. Absent means the catalog did not say. */
  total_open?: number;
}

/** The model's window and activity, and a Toronto district already stored. */
export interface KeywordFit {
  from: string | null;
  until: string | null;
  activity: string | null;
  locality: string | null;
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
export interface CatalogFacet {
  id: string;
  desc: string;
}

export interface ActiveNetPage {
  items: ActiveNetItem[];
  categories: CatalogFacet[];
  centers: CatalogFacet[];
}

export interface ActiveNetQuery {
  keyword: string;
  dateAfter: string | null;
  /** Last day of the model's window. Absent asks the catalog for no end date. */
  dateBefore?: string | null;
  /**
   * Sunday-first seven bits. `0000000` is every day. `1000001` is the weekend.
   * Never an age.
   */
  daysOfWeek?: string | null;
  /** Page of the keyword read. Swim omits it and stays on page 1. */
  page?: number;
  /** Catalog category ids for this activity. Empty asks every category. */
  categoryIds?: readonly string[];
  /** Catalog centre ids in the parent's district. Empty asks every centre. */
  centerIds?: readonly string[];
}

export interface TorontoRecClient {
  activeNet(input: ActiveNetQuery): Promise<ActiveNetItem[]>;
  /**
   * The same search, plus the category and centre lists the catalog returned.
   * Absent on a test double that only has rows.
   */
  activeNetPage?(input: ActiveNetQuery): Promise<ActiveNetPage>;
  dropIn(courseTitle: string): Promise<DropInRecord[]>;
  location(id: number): Promise<DropInLocation | null>;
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
    placeLabel(item.location?.label),
    item.date_range?.trim(),
  ].filter((part): part is string => Boolean(part));
  return {
    name,
    when: whenParts.length > 0 ? whenParts.join(', ') : null,
    price: item.fee?.label?.trim() || null,
    ageFit: item.age_description?.trim() || '',
    source: 'web',
    sourceName: 'City of Toronto',
    url,
    ...(catalogNamesAdapted(name) ? { adapted: true } : {}),
  };
}

/**
 * The city's own name for a centre the catalog abbreviated. A label that is
 * not on that list stays as the catalog printed it.
 */
function placeLabel(label: string | undefined): string | undefined {
  const text = label?.trim() ?? '';
  if (text === '') return undefined;
  if (!districtForFacility(text)) return text;
  return facilityKey(text).replace(
    /(^|\s)([a-z])/g,
    (_match, space: string, letter: string) => `${space}${letter.toUpperCase()}`,
  );
}

/** The catalog's own name says the program is adapted. Not a scan of a parent's words. */
function catalogNamesAdapted(name: string | null | undefined): boolean {
  const word = (name ?? '').trim().toLowerCase();
  return word === 'adapted' || word.startsWith('adapted ');
}

function keepLatestSession(items: readonly ActiveNetItem[]): ActiveNetItem[] {
  const byName = new Map<string, ActiveNetItem>();
  for (const item of items) {
    const name = item.name?.trim() ?? '';
    if (name === '') continue;
    const current = byName.get(name);
    if (!current || (item.date_range_end ?? '') > (current.date_range_end ?? ''))
      byName.set(name, item);
  }
  return [...byName.values()].sort((left, right) => {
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
  };
}

async function readSwim(
  client: TorontoRecClient,
  today: string | null,
): Promise<{ items: ActiveNetItem[]; failed: boolean }> {
  const dateAfter = today ? nextMonthStart(today) : null;
  const jobs = SWIM_KEYWORDS.flatMap((keyword) => [
    client.activeNet({ keyword, dateAfter: null }),
    ...(dateAfter ? [client.activeNet({ keyword, dateAfter })] : []),
  ]);
  const settled = await Promise.allSettled(jobs);
  const items = settled.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
  return {
    items,
    failed: settled.some((result) => result.status === 'rejected') && items.length === 0,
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
  const locationIds = [...new Set(groups.map((group) => group.locationId))].slice(0, 3);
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
    .filter((item) => fitsStructuredOrLabel(item, item.age_description ?? '', input.ageMonths))
    .map(swimPick)
    .filter((pick): pick is ActivityPick => pick !== null);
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

function finish(picks: readonly ActivityPick[]): TorontoRecRead {
  if (picks.length === 0) return { status: 'none' };
  const kept = picks.slice(0, MAX_PICKS);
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

function hasSpots(item: ActiveNetItem): boolean {
  return item.total_open !== 0;
}

function weekendDay(raw: string | null | undefined): boolean {
  const days = (raw ?? '').toLowerCase();
  return days.includes('sat') || days.includes('sun');
}

interface AgeBounds {
  min: number;
  /** Exclusive. A child who has reached this age does not fit. Null when the catalog set no max. */
  max: number | null;
}

function monthsOf(
  years: number | undefined,
  extra: number | undefined,
  present: boolean,
): number | null {
  if (!present) return null;
  const months = typeof extra === 'number' && Number.isFinite(extra) ? extra : 0;
  return (years ?? 0) * 12 + months;
}

/** The catalog's numeric ages. Null when the row did not send them. */
function structuredAge(item: ActiveNetItem): AgeBounds | null {
  const hasMin = typeof item.age_min_year === 'number' && Number.isFinite(item.age_min_year);
  // The city's list sends 0 years and 0 months when a row has no maximum.
  const maxMonth = item.age_max_month;
  const hasMax =
    typeof item.age_max_year === 'number' &&
    Number.isFinite(item.age_max_year) &&
    (item.age_max_year > 0 || (typeof maxMonth === 'number' && maxMonth > 0));
  if (!hasMin && !hasMax) return null;
  return {
    min: monthsOf(item.age_min_year, item.age_min_month, hasMin) ?? 0,
    max: hasMax ? monthsOf(item.age_max_year, item.age_max_month, true) : null,
  };
}

function boundsGap(bounds: AgeBounds, months: number): number {
  if (months < bounds.min) return bounds.min - months;
  if (bounds.max !== null && months >= bounds.max) return Math.max(1, months - (bounds.max - 1));
  return 0;
}

/**
 * Months from this child to the row. 0 is an exact fit. A numeric bound wins
 * over the label. The program name's own age ("Young Artist (6+)", "ages 5-16")
 * is the bound when the description has none. Null when neither can be read.
 */
function childGap(row: KeywordRow, months: number): number | null {
  const bounds = structuredAge(row.item);
  if (bounds) return boundsGap(bounds, months);
  const fromFit = row.pick.ageFit.trim() === '' ? null : ageGapMonths(row.pick.ageFit, months);
  if (fromFit !== null) return fromFit;
  return ageGapMonths(row.item.name ?? null, months);
}

/**
 * Months from this child to the row. 0 is an exact fit. A numeric bound wins
 * over the label. A label we cannot read, and no numbers, stays an exact fit:
 * there is no fact to leave the row out on. The best child wins, so a class
 * that fits one sibling is kept, and the line says who it misses.
 */
function rowAgeGap(row: KeywordRow, ageMonths: readonly number[] | undefined): number | null {
  if (!ageMonths || ageMonths.length === 0) return 0;
  let best: number | null = null;
  for (const months of ageMonths) {
    const gap = childGap(row, months);
    if (gap === null) continue;
    if (best === null || gap < best) best = gap;
  }
  return best ?? 0;
}

/** Ages this row fits and ages it does not, when the household is split. */
function householdAges(
  row: KeywordRow,
  ageMonths: readonly number[] | undefined,
): { fitsMonths?: number[]; missesMonths?: number[] } {
  if (!ageMonths || ageMonths.length < 2) return {};
  const gaps = ageMonths.map((months) => childGap(row, months));
  if (gaps.some((gap) => gap === null)) return {};
  const fits = ageMonths.filter((_, index) => gaps[index] === 0);
  const misses = ageMonths.filter((_, index) => (gaps[index] ?? 0) > 0);
  if (fits.length === 0 || misses.length === 0) return {};
  return { fitsMonths: fits, missesMonths: misses };
}

/** The program name states an age ("ages 5-16", "Young Artist (6+)") and the description does not. */
function statedAgeGap(name: string | undefined, months: number): number | null {
  return ageGapMonths(name ?? null, months);
}

function fitsStructuredOrLabel(
  item: ActiveNetItem,
  ageFit: string,
  ageMonths: readonly number[] | undefined,
): boolean {
  if (!ageMonths || ageMonths.length === 0) return true;
  const bounds = structuredAge(item);
  if (bounds) return ageMonths.some((months) => boundsGap(bounds, months) === 0);
  if (ageMonths.some((months) => ageGapMonths(ageFit, months) !== null)) {
    return fitsAge(ageFit, ageMonths);
  }
  if (ageMonths.some((months) => statedAgeGap(item.name, months) !== null)) {
    return ageMonths.some((months) => statedAgeGap(item.name, months) === 0);
  }
  return fitsAge(ageFit, ageMonths);
}

function overlapsWindow(item: ActiveNetItem, fit: KeywordFit): boolean {
  if (!fit.from && !fit.until) return true;
  const start = acceptCalendarDate(item.date_range_start) ?? acceptCalendarDate(item.date_range);
  const end = acceptCalendarDate(item.date_range_end) ?? start;
  if (!start && !end) return true;
  const rowStart = start ?? end;
  const rowEnd = end ?? start;
  if (!rowStart || !rowEnd) return true;
  if (fit.until && rowStart > fit.until) return false;
  if (fit.from && rowEnd < fit.from) return false;
  return true;
}

function stem(token: string): string {
  let word = token;
  if (word.length > 4 && word.endsWith('s') && !word.endsWith('ss')) word = word.slice(0, -1);
  if (word.length > 5 && word.endsWith('ing')) word = word.slice(0, -3);
  if (word.length > 4 && word.endsWith('e')) word = word.slice(0, -1);
  return word;
}

/** The catalog name and the activity share a word. "skating" matches "skate", "camps" matches "CampTO". */
function sameStem(word: string, token: string): boolean {
  const left = stem(word);
  const right = stem(token);
  if (left === right) return true;
  const shorter = left.length <= right.length ? left : right;
  const longer = left.length <= right.length ? right : left;
  if (!longer.startsWith(shorter)) return false;
  if (shorter.length >= 4) return true;
  return shorter.length >= 3 && longer.length - shorter.length <= 4;
}

function nameMatchesActivity(name: string, activity: string): boolean {
  const tokens = activity
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .map(stem)
    .filter((token) => token.length >= 3);
  if (tokens.length === 0) return false;
  const words = name
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((word) => word.length > 0);
  return tokens.some((token) => words.some((word) => sameStem(word, token)));
}

/**
 * The city's list does not send a category. A category it did send has to
 * equal the activity. Otherwise the program name has to.
 */
function categoryKind(item: ActiveNetItem, activity: string): 'same' | 'other' | 'unknown' {
  const asked = activity.trim().toLowerCase();
  if (asked === '') return 'unknown';
  const category = item.category?.trim().toLowerCase() ?? '';
  if (category !== '') return category === asked ? 'same' : 'other';
  if (nameMatchesActivity(item.name ?? '', asked)) return 'same';
  if ((item.name ?? '').trim() === '') return 'unknown';
  return 'other';
}

/**
 * Whether this centre is in the district. The city's facility list wins. A
 * label that spells the district is the test double's own name. Unknown is
 * not "another part of the city".
 */
function placeInDistrict(label: string, locality: string): 'in' | 'out' | 'unknown' {
  const district = districtForFacility(label);
  const want = locality.trim().toLowerCase();
  if (district) return district.toLowerCase() === want ? 'in' : 'out';
  if (label.toLowerCase().includes(want)) return 'in';
  return 'unknown';
}

function localitySplit(
  rows: readonly KeywordRow[],
  locality: string | null,
): { rows: KeywordRow[]; areaMiss: boolean } {
  const needle = locality?.trim() ?? '';
  if (needle === '' || rows.length === 0) return { rows: [...rows], areaMiss: false };
  const placed = rows.map((row) => ({
    row,
    where: placeInDistrict(row.item.location?.label ?? '', needle),
  }));
  const local = placed.filter((entry) => entry.where === 'in').map((entry) => entry.row);
  if (local.length > 0) return { rows: local, areaMiss: false };
  const outside = placed.filter((entry) => entry.where === 'out').map((entry) => entry.row);
  if (outside.length > 0) return { rows: outside, areaMiss: true };
  return { rows: [...rows], areaMiss: false };
}

/** The catalog writes a level after " - " or ":". "Learn To Skate - Beginner". "Challenge Swim: Bronze". */
const LEVEL_SPLIT = /\s+-\s+|:\s+/u;

function catalogLevel(name: string): string | null {
  const parts = name
    .split(LEVEL_SPLIT)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length < 2) return null;
  return parts[parts.length - 1] ?? null;
}

function programStem(name: string): string {
  const parts = name.split(LEVEL_SPLIT);
  return (parts[0] ?? name).trim().toLowerCase();
}

/** Catalog level labels that are the first step. Not a reading of the parent's words. */
const ENTRY_LEVELS = new Set(['beginner', 'entry']);

/** Catalog level labels past the first step. A program type such as "House League" is not one. */
const HIGHER_LEVELS = new Set([
  'bronze',
  'silver',
  'gold',
  'platinum',
  'advanced',
  'intermediate',
  'experienced',
]);

/**
 * When the model's activity did not name a level, keep the catalog's entry
 * level. A higher level of another program is not the offer while an entry
 * row is on the page. A page with no entry row is left as it is.
 */
function preferEntry(rows: readonly KeywordRow[], asked: string): KeywordRow[] {
  const tokens = asked
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 1);
  const groups = new Map<string, KeywordRow[]>();
  for (const row of rows) {
    const stem = programStem(row.pick.name);
    const list = groups.get(stem);
    if (list) list.push(row);
    else groups.set(stem, [row]);
  }
  const kept: KeywordRow[] = [];
  for (const list of groups.values()) {
    const named = list.filter((row) => {
      const level = catalogLevel(row.pick.name);
      return level !== null && tokens.includes(level.toLowerCase());
    });
    if (named.length > 0) {
      kept.push(...named);
      continue;
    }
    const entry = list.filter((row) => {
      const level = catalogLevel(row.pick.name);
      return level !== null && ENTRY_LEVELS.has(level.toLowerCase());
    });
    kept.push(...(entry.length > 0 ? entry : list));
  }
  // No level was named. An entry row of any program wins over a higher
  // level of a different program. "Challenge Swim: Bronze" is not the
  // offer when a beginner row is on the page.
  const askedForLevel = kept.some((row) => {
    const level = catalogLevel(row.pick.name);
    return level !== null && tokens.includes(level.toLowerCase());
  });
  if (askedForLevel) return kept;
  const hasEntry = kept.some((row) => {
    const level = catalogLevel(row.pick.name);
    return level !== null && ENTRY_LEVELS.has(level.toLowerCase());
  });
  if (!hasEntry) return kept;
  return kept.filter((row) => {
    const level = catalogLevel(row.pick.name);
    if (!level) return true;
    const label = level.toLowerCase();
    if (ENTRY_LEVELS.has(label)) return true;
    return !HIGHER_LEVELS.has(label);
  });
}

function preferEntryPicks(picks: readonly ActivityPick[], asked: string): ActivityPick[] {
  const wrapped: KeywordRow[] = picks.map((pick) => ({
    item: { name: pick.name },
    pick,
  }));
  const kept = new Set(preferEntry(wrapped, asked).map((row) => row.pick));
  return picks.filter((pick) => kept.has(pick));
}

/** True when every pick is a higher catalog level the ask did not name. */
function picksNeedAnotherPage(picks: readonly ActivityPick[], asked: string): boolean {
  if (picks.length === 0) return false;
  const tokens = asked
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 1);
  return picks.every((pick) => {
    const level = catalogLevel(pick.name);
    if (!level) return false;
    if (tokens.includes(level.toLowerCase())) return false;
    return !ENTRY_LEVELS.has(level.toLowerCase());
  });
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

function keywordRows(items: readonly ActiveNetItem[]): KeywordRow[] {
  const seen = new Set<number>();
  const rows: KeywordRow[] = [];
  for (const item of items) {
    if (!hasSpots(item)) continue;
    if (typeof item.id === 'number') {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
    }
    const pick = swimPick(item);
    if (!pick) continue;
    const price = catalogPrice(item.fee?.label);
    const openings =
      typeof item.total_open === 'number' && item.total_open > 0 ? item.total_open : undefined;
    rows.push({
      item,
      pick: {
        ...pick,
        price,
        ...(openings !== undefined ? { openings } : {}),
      },
    });
  }
  return rows;
}

const NO_FIT: KeywordFit = { from: null, until: null, activity: null, locality: null };

/**
 * Exact age, activity, day, and area first. A category the catalog sent, or
 * the program name when it sent none, has to be the activity. When the date
 * window matches nothing, the closest real row is a different session. A
 * weekend ask with only weekday sections is that too. A row whose age range
 * excludes the child is not offered. A district with no row is a different
 * part of the city, not a local match.
 */
function chooseKeywordPicks(
  items: readonly ActiveNetItem[],
  ageMonths: readonly number[] | undefined,
  window: 'weekend' | null,
  fit: KeywordFit = NO_FIT,
): ActivityPick[] {
  const allowAdapted = catalogNamesAdapted(fit.activity);
  const rows = keywordRows(items).filter((row) => allowAdapted || row.pick.adapted !== true);
  const dated = rows.filter((row) => overlapsWindow(row.item, fit));
  const seasonMiss = dated.length === 0 && rows.length > 0 && Boolean(fit.from || fit.until);
  const poolSource = dated.length > 0 ? dated : rows;
  const activity = fit.activity?.trim().toLowerCase() ?? '';
  const same = poolSource.filter((row) => categoryKind(row.item, activity) === 'same');
  const unknown = poolSource.filter((row) => categoryKind(row.item, activity) === 'unknown');
  const other = poolSource.filter((row) => categoryKind(row.item, activity) === 'other');
  const pool = same.length > 0 ? same : unknown.length > 0 ? unknown : other;
  const otherActivity = same.length === 0 && unknown.length === 0 && other.length > 0;
  const { rows: exact, areaMiss } = localitySplit(
    pool.filter((row) => rowAgeGap(row, ageMonths) === 0),
    fit.locality,
  );
  const weekend =
    window === 'weekend' ? exact.filter((row) => weekendDay(row.item.days_of_week)) : exact;
  const weekday =
    window === 'weekend' ? exact.filter((row) => !weekendDay(row.item.days_of_week)) : [];
  const placeMark = seasonMiss ? 'other_session' : areaMiss ? 'other_area' : undefined;
  const asPicks = (chosen: readonly KeywordRow[], alternative?: ActivityPick['alternative']) =>
    sortKeyword(
      chosen.map((row) => ({
        ...row.pick,
        ...householdAges(row, ageMonths),
        ...(otherActivity
          ? { alternative: 'other_activity' as const }
          : alternative
            ? { alternative }
            : {}),
      })),
    ).slice(0, MAX_PICKS);
  if (weekend.length > 0) return asPicks(preferEntry(weekend, activity), placeMark);
  if (weekday.length > 0) return asPicks(preferEntry(weekday, activity), 'other_session');
  return [];
}

function laterIso(left: string | null, right: string | null): string | null {
  if (!left) return right;
  if (!right) return left;
  return left > right ? left : right;
}

function daysFor(window: 'weekend' | null): string {
  return window === 'weekend' ? WEEKEND_DAYS : ALL_DAYS;
}

function preferListed(picks: readonly ActivityPick[]): ActivityPick[] {
  const seen = new Set<string>();
  const unique = picks.filter((pick) => {
    const key = pick.url ?? `${pick.name}|${pick.when ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const exact = unique.filter((pick) => !pick.alternative);
  return sortKeyword(exact.length > 0 ? exact : unique).slice(0, MAX_PICKS);
}

function categoryIdsFor(categories: readonly CatalogFacet[], activity: string | null): string[] {
  const asked = activity?.trim() ?? '';
  if (asked === '') return [];
  const allowAdapted = catalogNamesAdapted(asked);
  return categories
    .filter((facet) => {
      if (!allowAdapted && catalogNamesAdapted(facet.desc)) return false;
      return nameMatchesActivity(facet.desc, asked);
    })
    .map((facet) => facet.id);
}

function centerIdsFor(centers: readonly CatalogFacet[], locality: string | null): string[] {
  const want = locality?.trim().toLowerCase() ?? '';
  if (want === '') return [];
  return centers
    .filter((facet) => districtForFacility(facet.desc)?.toLowerCase() === want)
    .map((facet) => facet.id);
}

async function readOneKeyword(
  client: TorontoRecClient,
  keyword: string,
  today: string | null,
  ageMonths: readonly number[] | undefined,
  window: 'weekend' | null,
  fit: KeywordFit,
  signal: AbortSignal | undefined,
): Promise<{ items: ActiveNetItem[]; failed: boolean; keyword: string; seasonEmpty?: boolean }> {
  const asked: KeywordFit = { ...fit, activity: fit.activity ?? keyword };
  const constrained = {
    dateAfter: laterIso(today, fit.from),
    dateBefore: fit.until,
  };
  const pull = async (
    page: number,
    dates: { dateAfter: string | null; dateBefore: string | null },
    narrow: { categoryIds: readonly string[]; centerIds: readonly string[] },
  ): Promise<ActiveNetPage | 'fail'> => {
    if (signal?.aborted) return { items: [], categories: [], centers: [] };
    const query: ActiveNetQuery = {
      keyword,
      dateAfter: dates.dateAfter,
      dateBefore: dates.dateBefore,
      daysOfWeek: daysFor(window),
      page,
      ...(narrow.categoryIds.length > 0 ? { categoryIds: narrow.categoryIds } : {}),
      ...(narrow.centerIds.length > 0 ? { centerIds: narrow.centerIds } : {}),
    };
    try {
      if (client.activeNetPage) return await client.activeNetPage(query);
      const items = await client.activeNet(query);
      return { items, categories: [], centers: [] };
    } catch (error) {
      if (signal?.aborted) return { items: [], categories: [], centers: [] };
      console.error({ reason: 'activenet' }, 'activity lane: toronto official read failed');
      void error;
      return 'fail';
    }
  };
  const opened = await pull(1, constrained, { categoryIds: [], centerIds: [] });
  if (opened === 'fail') return { items: [], failed: true, keyword };
  const categoryIds = categoryIdsFor(opened.categories, asked.activity);
  const centerIds = centerIdsFor(opened.centers, fit.locality);
  let narrow = { categoryIds, centerIds };
  let first = opened;
  if (categoryIds.length > 0 || centerIds.length > 0) {
    const again = await pull(1, constrained, narrow);
    if (again === 'fail') return { items: [], failed: true, keyword };
    // Nothing in this district. The city-wide rows are a different area, not a local miss we hide.
    if (again.items.length === 0 && centerIds.length > 0) {
      narrow = { categoryIds, centerIds: [] };
      const wider = await pull(1, constrained, narrow);
      if (wider === 'fail') return { items: [], failed: true, keyword };
      first = wider;
    } else {
      first = again;
    }
  }
  // A dated search that comes back empty is that season, not a winter camp offered as summer.
  if (first.items.length === 0) {
    const seasonEmpty = Boolean(fit.from || fit.until);
    return { items: [], failed: false, keyword, ...(seasonEmpty ? { seasonEmpty: true } : {}) };
  }
  const items = [...first.items];
  const exact = chooseKeywordPicks(items, ageMonths, window, asked).filter(
    (pick) => !pick.alternative,
  );
  // A page of entry-level fits is the listing. A higher level is not, while a
  // later page may still hold the entry class. A short page has no later page.
  const askedLevel = asked.activity ?? keyword;
  if (
    first.items.length < KEYWORD_PAGE_SIZE ||
    (exact.length >= MAX_PICKS && !picksNeedAnotherPage(exact, askedLevel))
  ) {
    return { items, failed: false, keyword };
  }
  // The rest of the pages together: one round trip, not one wait per page.
  const rest = await Promise.all(
    Array.from({ length: KEYWORD_PAGES - 1 }, (_, index) => pull(index + 2, constrained, narrow)),
  );
  for (const rows of rest) {
    if (rows === 'fail') continue;
    items.push(...rows.items);
  }
  return { items, failed: false, keyword };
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
  fit: KeywordFit,
  signal?: AbortSignal,
): Promise<TorontoRecRead> {
  const words = acceptCatalogKeywords([...keywords]);
  if (words.length === 0) return { status: 'skip' };
  const parts = await Promise.all(
    words.map((keyword) => readOneKeyword(client, keyword, today, ageMonths, window, fit, signal)),
  );
  const items = parts.flatMap((part) => part.items);
  const picks = preferListed(
    parts.flatMap((part) =>
      chooseKeywordPicks(part.items, ageMonths, window, {
        ...fit,
        activity: fit.activity ?? part.keyword,
      }),
    ),
  );
  if (picks.length > 0) return finish(picks);
  if (parts.some((part) => part.failed) && items.length === 0) {
    return { status: 'unavailable', reason: 'activenet' };
  }
  if (parts.some((part) => part.seasonEmpty) && items.length === 0) {
    return { status: 'none', seasonEmpty: true };
  }
  if (ageExcludes(items, ageMonths)) return { status: 'none', ageEmpty: true };
  return { status: 'none' };
}

/** A catalog row states an age, and none of those ages include this child. */
function ageExcludes(
  items: readonly ActiveNetItem[],
  ageMonths: readonly number[] | undefined,
): boolean {
  if (!ageMonths || ageMonths.length === 0) return false;
  const rows = keywordRows(items);
  if (rows.length === 0) return false;
  let excluded = false;
  for (const row of rows) {
    const gap = rowAgeGap(row, ageMonths);
    if (gap === 0) return false;
    if (gap !== null && gap > 0) excluded = true;
  }
  return excluded;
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
    /** Season, activity category, and a stored Toronto district. */
    fit?: Partial<KeywordFit>;
    /** Stops every keyword read together. Absent, each fetch keeps its own timeout. */
    signal?: AbortSignal;
  } = {},
): Promise<TorontoRecRead> {
  if (!isTorontoTown(query.town)) return { status: 'skip' };
  const intent = options.program ?? 'none';
  if (intent === 'none') return { status: 'skip' };
  const client = options.client ?? defaultTorontoRecClient(options.signal);
  const today = todayOf(query);
  const fit: KeywordFit = {
    from: options.fit?.from ?? null,
    until: options.fit?.until ?? null,
    activity: options.fit?.activity ?? null,
    locality: options.fit?.locality ?? null,
  };
  const words = acceptCatalogKeywords(
    options.keywords && options.keywords.length > 0
      ? [...options.keywords]
      : (options.keyword ?? ''),
  );
  if (intent === 'keyword') {
    if (words.length === 0) return { status: 'skip' };
    return readKeywordCatalog(client, words, today, options.ageMonths, null, fit, options.signal);
  }
  if (intent === 'weekend') {
    if (words.length > 0) {
      return readKeywordCatalog(
        client,
        words,
        today,
        options.ageMonths,
        'weekend',
        fit,
        options.signal,
      );
    }
    // No activity word. The weekend is the day mask on ActiveNet, not the drop-in map.
    const open = await readOneKeyword(
      client,
      '',
      today,
      options.ageMonths,
      'weekend',
      fit,
      options.signal,
    );
    if (open.failed && open.items.length === 0)
      return { status: 'unavailable', reason: 'activenet' };
    const picks = preferListed(chooseKeywordPicks(open.items, options.ageMonths, 'weekend', fit));
    if (picks.length > 0) return finish(picks);
    if (open.seasonEmpty) return { status: 'none', seasonEmpty: true };
    if (ageExcludes(open.items, options.ageMonths)) return { status: 'none', ageEmpty: true };
    return { status: 'none' };
  }

  const swimRead =
    intent === 'swim' || intent === 'both'
      ? await readSwim(client, today)
      : { items: [], failed: false };
  const skateRead =
    intent === 'skate' || intent === 'both'
      ? await readSkate(client, today)
      : { picks: [], failed: false, hadRows: false };
  if (swimRead.failed)
    console.error({ reason: 'activenet' }, 'activity lane: toronto official read failed');
  if (skateRead.failed)
    console.error({ reason: 'drop_in' }, 'activity lane: toronto official read failed');

  const allowAdapted = catalogNamesAdapted(fit.activity);
  const swimPicks = keepLatestSession(swimRead.items)
    .filter((item) => fitsStructuredOrLabel(item, item.age_description ?? '', options.ageMonths))
    .map(swimPick)
    .filter((pick): pick is ActivityPick => pick !== null)
    .filter((pick) => allowAdapted || pick.adapted !== true);
  const skatePicks = preferCaregiver(skateRead.picks).filter((pick) =>
    fitsAge(pick.ageFit ?? '', options.ageMonths),
  );

  const picked =
    intent === 'swim'
      ? swimPicks
      : intent === 'skate'
        ? skatePicks
        : [...swimPicks.slice(0, 2), ...skatePicks.slice(0, 1)];
  const picks = preferEntryPicks(picked, fit.activity ?? '');
  if (picks.length > 0) return finish(picks);
  if ((intent === 'swim' || intent === 'both') && ageExcludes(swimRead.items, options.ageMonths)) {
    return { status: 'none', ageEmpty: true };
  }

  const asked = [
    intent === 'swim' || intent === 'both'
      ? { failed: swimRead.failed, rows: swimRead.items.length > 0, reason: 'activenet' }
      : null,
    intent === 'skate' || intent === 'both'
      ? { failed: skateRead.failed, rows: skateRead.hadRows, reason: 'drop_in' }
      : null,
  ].filter((entry): entry is { failed: boolean; rows: boolean; reason: string } => entry !== null);
  // A catalog that answered, with nothing this age, must not be re-invented by the model.
  if (asked.some((entry) => entry.rows)) return { status: 'none' };
  const failed = asked.find((entry) => entry.failed);
  if (failed) return { status: 'unavailable', reason: failed.reason };
  return { status: 'skip' };
}

/** The ActiveNet search body. Age is not a field on it (rule #1). */
export function activeNetSearchPattern(input: {
  keyword: string;
  dateAfter: string | null;
  dateBefore: string | null;
  daysOfWeek: string;
  categoryIds?: readonly string[];
  centerIds?: readonly string[];
}): {
  activity_search_pattern: {
    activity_keyword: string;
    activity_select_param: 2;
    center_ids: string[];
    days_of_week: string;
    activity_category_ids: string[];
    activity_type_ids: never[];
    activity_other_category_ids: never[];
    date_before: string;
    date_after: string;
  };
  activity_transfer_pattern: Record<string, never>;
} {
  const days = /^[01]{7}$/u.test(input.daysOfWeek) ? input.daysOfWeek : ALL_DAYS;
  return {
    activity_search_pattern: {
      activity_keyword: input.keyword,
      activity_select_param: 2,
      center_ids: [...(input.centerIds ?? [])],
      days_of_week: days,
      activity_category_ids: [...(input.categoryIds ?? [])],
      activity_type_ids: [],
      activity_other_category_ids: [],
      date_before: input.dateBefore ?? '',
      date_after: input.dateAfter ?? '',
    },
    activity_transfer_pattern: {},
  };
}

function catalogFacets(raw: unknown): CatalogFacet[] {
  if (!Array.isArray(raw)) return [];
  const facets: CatalogFacet[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = (item as { id?: unknown }).id;
    const desc = (item as { desc?: unknown }).desc;
    if ((typeof id === 'string' || typeof id === 'number') && typeof desc === 'string') {
      const text = desc.trim();
      if (text !== '') facets.push({ id: String(id), desc: text });
    }
  }
  return facets;
}

function defaultTorontoRecClient(signal?: AbortSignal): TorontoRecClient {
  const pageOf = async (input: ActiveNetQuery): Promise<ActiveNetPage> => {
    const body = activeNetSearchPattern({
      keyword: input.keyword,
      dateAfter: input.dateAfter,
      dateBefore: input.dateBefore ?? null,
      daysOfWeek: input.daysOfWeek ?? ALL_DAYS,
      categoryIds: input.categoryIds,
      centerIds: input.centerIds,
    });
    const page = {
      page_number: input.page ?? 1,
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
    const listed = (
      payload as {
        body?: {
          activity_items?: ActiveNetItem[];
          filters?: { categories?: unknown; centers?: unknown };
        };
      }
    ).body;
    return {
      items: Array.isArray(listed?.activity_items) ? listed.activity_items : [],
      categories: catalogFacets(listed?.filters?.categories),
      centers: catalogFacets(listed?.filters?.centers),
    };
  };
  return {
    activeNet: async (input) => (await pageOf(input)).items,
    activeNetPage: pageOf,
    dropIn: async (courseTitle) => {
      const url = new URL(CKAN);
      url.searchParams.set('resource_id', DROP_IN_RESOURCE);
      url.searchParams.set('limit', '80');
      url.searchParams.set('filters', JSON.stringify({ 'Course Title': courseTitle }));
      const payload = await readJson(url.toString());
      const records = (payload as { result?: { records?: DropInRecord[] } }).result?.records;
      return Array.isArray(records) ? records : [];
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
