import type { ActivityQuery } from '~/lib/channel/activity/deidentify';
import type { ActivityPick } from '~/lib/channel/activity/lane';
import { fitsHouseholdAges } from '~/lib/channel/intake/pick-fit';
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
  activeNet(input: { keyword: string; dateAfter: string | null }): Promise<ActiveNetItem[]>;
  dropIn(courseTitle: string): Promise<DropInRecord[]>;
  location(id: number): Promise<DropInLocation | null>;
}

export function isTorontoTown(town: string): boolean {
  return /\btoronto\b/i.test(town);
}

const OTHER_SPORTS = [
  'gymnastics',
  'soccer',
  'dance',
  'music',
  'choir',
  'camp',
  'scout',
  'art',
] as const;

/** Whole word, so "art" does not match inside "start". */
function hasWholeWord(text: string, word: string): boolean {
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf(word, from);
    if (at < 0) return false;
    const beforeOk = at === 0 || !/[a-z]/i.test(text[at - 1] ?? '');
    const afterAt = at + word.length;
    const afterOk = afterAt >= text.length || !/[a-z]/i.test(text[afterAt] ?? '');
    if (beforeOk && afterOk) return true;
    from = afterAt;
  }
  return false;
}

/**
 * Swim and skate are the catalogs we can read. A named other sport (gymnastics)
 * stays on web search, including for a Toronto family. A broad "activities"
 * subject reads both catalogs.
 */
export function torontoRecIntent(subject: string): 'swim' | 'skate' | 'both' | null {
  const text = subject.toLowerCase();
  // Weekday care already searches these subjects on the web. Leave that path alone.
  if (/^after-school activities\b/.test(text) || /^weekday activities\b/.test(text)) return null;
  const swim = /\bswims?\b|\bswimming\b|\baquatics?\b/.test(text);
  const skate = /\bskat(?:e|ing)\b|\bhockey\b/.test(text);
  if (swim && skate) return 'both';
  if (swim) return 'swim';
  if (skate) return 'skate';
  const otherSport = OTHER_SPORTS.some((word) => hasWholeWord(text, word));
  const broad = /\b(activit\w*|programs?|lessons?|classes|recreation|drop-?ins?)\b/.test(text);
  if (broad && !otherSport) return 'both';
  return null;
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
  const url = absoluteHttpsUrl(item.detail_url);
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
  };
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
    const leftAdapted = /^adapted\b/i.test(left.name ?? '') ? 1 : 0;
    const rightAdapted = /^adapted\b/i.test(right.name ?? '') ? 1 : 0;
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
    sourceName: 'City of Toronto',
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

function finish(picks: readonly ActivityPick[]): TorontoRecRead {
  if (picks.length === 0) return { status: 'none' };
  const kept = picks.slice(0, MAX_PICKS);
  console.info(
    { picks: kept.length, withUrl: kept.filter((pick) => pick.url).length },
    'activity lane: toronto official listings',
  );
  return { status: 'picks', picks: [...kept] };
}

export async function readTorontoRec(
  query: ActivityQuery,
  options: { ageMonths?: readonly number[]; client?: TorontoRecClient } = {},
): Promise<TorontoRecRead> {
  if (!isTorontoTown(query.town)) return { status: 'skip' };
  const intent = torontoRecIntent(query.subject);
  if (!intent) return { status: 'skip' };
  const client = options.client ?? defaultTorontoRecClient();
  const today = todayOf(query);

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
    .map(swimPick)
    .filter((pick): pick is ActivityPick => pick !== null)
    .filter((pick) => fitsAge(pick.ageFit ?? '', options.ageMonths));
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

function defaultTorontoRecClient(): TorontoRecClient {
  return {
    activeNet: async ({ keyword, dateAfter }) => {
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
        page_number: 1,
        total_records_per_page: 20,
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
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(FETCH_MS),
    headers: {
      Accept: 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  if (!response.ok) throw new Error(`toronto rec http ${response.status}`);
  return response.json() as Promise<unknown>;
}
