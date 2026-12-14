import { acceptCatalogKeywords } from '~/lib/channel/activity/catalog-keyword';
import type { ActivityQuery } from '~/lib/channel/activity/deidentify';
import type { ActivityPick } from '~/lib/channel/activity/lane';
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
/** ActiveNet ignores a larger page, so a keyword read walks a few pages of 20. */
const KEYWORD_PAGE_SIZE = 20;
const KEYWORD_PAGES = 3;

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
export interface TorontoRecClient {
  activeNet(input: {
    keyword: string;
    dateAfter: string | null;
    /** Page of the keyword read. Swim omits it and stays on page 1. */
    page?: number;
  }): Promise<ActiveNetItem[]>;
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
    item.location?.label?.trim(),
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
  const hasMax = typeof item.age_max_year === 'number' && Number.isFinite(item.age_max_year);
  if (!hasMin && !hasMax) return null;
  return {
    min: monthsOf(item.age_min_year, item.age_min_month, hasMin) ?? 0,
    max: monthsOf(item.age_max_year, item.age_max_month, hasMax),
  };
}

function boundsGap(bounds: AgeBounds, months: number): number {
  if (months < bounds.min) return bounds.min - months;
  if (bounds.max !== null && months >= bounds.max) return Math.max(1, months - (bounds.max - 1));
  return 0;
}

/**
 * Months from this child to the row. 0 is an exact fit. A numeric bound wins
 * over the label. A label we cannot read, and no numbers, stays an exact fit:
 * there is no fact to leave the row out on.
 */
function rowAgeGap(row: KeywordRow, ageMonths: readonly number[] | undefined): number | null {
  if (!ageMonths || ageMonths.length === 0) return 0;
  const bounds = structuredAge(row.item);
  if (bounds) {
    let best: number | null = null;
    for (const months of ageMonths) {
      const gap = boundsGap(bounds, months);
      if (best === null || gap < best) best = gap;
    }
    return best;
  }
  let best: number | null = null;
  for (const months of ageMonths) {
    const gap = ageGapMonths(row.pick.ageFit, months);
    if (gap === null) return 0;
    if (best === null || gap < best) best = gap;
  }
  return best;
}

function fitsStructuredOrLabel(
  item: ActiveNetItem,
  ageFit: string,
  ageMonths: readonly number[] | undefined,
): boolean {
  if (!ageMonths || ageMonths.length === 0) return true;
  const bounds = structuredAge(item);
  if (bounds) return ageMonths.some((months) => boundsGap(bounds, months) === 0);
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

/** Same category, a different one, or no category on the row for the model to judge. */
function categoryKind(item: ActiveNetItem, activity: string): 'same' | 'other' | 'unknown' {
  const category = item.category?.trim() ?? '';
  if (activity === '' || category === '') return 'unknown';
  return category.toLowerCase() === activity ? 'same' : 'other';
}

function preferLocal(rows: readonly KeywordRow[], locality: string | null): KeywordRow[] {
  const needle = locality?.trim().toLowerCase() ?? '';
  if (needle === '' || rows.length === 0) return [...rows];
  const local = rows.filter((row) =>
    (row.item.location?.label ?? '').toLowerCase().includes(needle),
  );
  return local.length > 0 ? local : [...rows];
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
 * Exact age fits first, and a row whose dates miss the model's window is not
 * a nearest option. A category the catalog sent has to equal the activity the
 * model named. When none do, the nearest row is marked a different activity.
 * A weekend ask with only weekday sections keeps those and marks them. When
 * nothing fits the age, the closest band is the alternative.
 */
function chooseKeywordPicks(
  items: readonly ActiveNetItem[],
  ageMonths: readonly number[] | undefined,
  window: 'weekend' | null,
  fit: KeywordFit = NO_FIT,
): ActivityPick[] {
  const dated = keywordRows(items).filter((row) => overlapsWindow(row.item, fit));
  const activity = fit.activity?.trim().toLowerCase() ?? '';
  const same = dated.filter((row) => categoryKind(row.item, activity) === 'same');
  const unknown = dated.filter((row) => categoryKind(row.item, activity) === 'unknown');
  const other = dated.filter((row) => categoryKind(row.item, activity) === 'other');
  const pool = same.length > 0 ? same : unknown.length > 0 ? unknown : other;
  const otherActivity = same.length === 0 && unknown.length === 0 && other.length > 0;
  const exact = preferLocal(
    pool.filter((row) => rowAgeGap(row, ageMonths) === 0),
    fit.locality,
  );
  const weekend =
    window === 'weekend' ? exact.filter((row) => weekendDay(row.item.days_of_week)) : exact;
  const weekday =
    window === 'weekend' ? exact.filter((row) => !weekendDay(row.item.days_of_week)) : [];
  const asPicks = (rows: readonly KeywordRow[], alternative?: ActivityPick['alternative']) =>
    sortKeyword(
      rows.map((row) => ({
        ...row.pick,
        ...(otherActivity
          ? { alternative: 'other_activity' as const }
          : alternative
            ? { alternative }
            : {}),
      })),
    ).slice(0, MAX_PICKS);
  if (weekend.length > 0) return asPicks(weekend);
  if (weekday.length > 0) return asPicks(weekday, 'other_session');
  const ranked = preferLocal(pool, fit.locality)
    .map((row) => ({ row, gap: rowAgeGap(row, ageMonths) }))
    .filter(
      (entry): entry is { row: KeywordRow; gap: number } => entry.gap !== null && entry.gap > 0,
    )
    .sort((left, right) => left.gap - right.gap);
  const near = ranked.filter((entry) => entry.gap <= 24);
  const chosen = (near.length > 0 ? near : ranked.slice(0, 1)).map((entry) => entry.row);
  if (chosen.length === 0) return [];
  return asPicks(chosen, 'nearby_age');
}

async function readOneKeyword(
  client: TorontoRecClient,
  keyword: string,
  today: string | null,
  ageMonths: readonly number[] | undefined,
  window: 'weekend' | null,
  fit: KeywordFit,
  signal: AbortSignal | undefined,
): Promise<{ items: ActiveNetItem[]; failed: boolean }> {
  const pull = async (page: number): Promise<ActiveNetItem[] | 'fail'> => {
    if (signal?.aborted) return [];
    try {
      return await client.activeNet({ keyword, dateAfter: today, page });
    } catch (error) {
      if (signal?.aborted) return [];
      console.error({ reason: 'activenet' }, 'activity lane: toronto official read failed');
      void error;
      return 'fail';
    }
  };
  const first = await pull(1);
  if (first === 'fail') return { items: [], failed: true };
  const items = [...first];
  const exact = chooseKeywordPicks(items, ageMonths, window, fit).filter(
    (pick) => !pick.alternative,
  );
  // A page that already fits is the listing. Later pages are not on this wait.
  if (exact.length >= MAX_PICKS || first.length < KEYWORD_PAGE_SIZE) {
    return { items, failed: false };
  }
  // Pages 2 and 3 together: one round trip, not two more waits.
  const rest = await Promise.all([2, 3].slice(0, KEYWORD_PAGES - 1).map((page) => pull(page)));
  for (const rows of rest) {
    if (rows === 'fail') continue;
    items.push(...rows);
  }
  return { items, failed: false };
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
  const picks = chooseKeywordPicks(items, ageMonths, window, fit);
  if (picks.length > 0) return finish(picks);
  if (parts.some((part) => part.failed) && items.length === 0) {
    return { status: 'unavailable', reason: 'activenet' };
  }
  return { status: 'none' };
}

async function readWeekendDropIn(
  client: TorontoRecClient,
  today: string | null,
  ageMonths: readonly number[] | undefined,
): Promise<TorontoRecRead> {
  const skateRead = await readSkate(client, today);
  if (skateRead.failed) {
    console.error({ reason: 'drop_in' }, 'activity lane: toronto official read failed');
  }
  const fitted = preferCaregiver(skateRead.picks).filter((pick) => fitsAge(pick.ageFit, ageMonths));
  const weekend = fitted.filter((pick) => /saturday|sunday/i.test(pick.when ?? ''));
  const weekday = fitted.filter((pick) => !/saturday|sunday/i.test(pick.when ?? ''));
  if (weekend.length > 0) return finish(weekend);
  if (weekday.length > 0) {
    return finish(weekday.map((pick) => ({ ...pick, alternative: 'other_session' as const })));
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
    return readWeekendDropIn(client, today, options.ageMonths);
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

  const swimPicks = keepLatestSession(swimRead.items)
    .filter((item) => fitsStructuredOrLabel(item, item.age_description ?? '', options.ageMonths))
    .map(swimPick)
    .filter((pick): pick is ActivityPick => pick !== null);
  const skatePicks = preferCaregiver(skateRead.picks).filter((pick) =>
    fitsAge(pick.ageFit ?? '', options.ageMonths),
  );

  const picks =
    intent === 'swim'
      ? swimPicks
      : intent === 'skate'
        ? skatePicks
        : [...swimPicks.slice(0, 2), ...skatePicks.slice(0, 1)];
  if (picks.length > 0) return finish(picks);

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

function defaultTorontoRecClient(signal?: AbortSignal): TorontoRecClient {
  return {
    activeNet: async ({ keyword, dateAfter, page: pageNumber }) => {
      const body = {
        activity_search_pattern: {
          activity_keyword: keyword,
          activity_select_param: 2,
          center_ids: [],
          days_of_week: '0000000',
          activity_category_ids: [],
          activity_type_ids: [],
          activity_other_category_ids: [],
          date_before: '',
          date_after: dateAfter ?? '',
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
