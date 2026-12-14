import { createPublicFetch } from '~/lib/channel/public-fetch';
import { zonedNaiveInstant } from '~/lib/registration/sequence/prepare';
import { providerNoticeZone } from './plan/open-clock';
import { untrustedPageWords } from './terms/page-words';
import type { SignupSession } from './types';
import { registrationUrlAllowed } from './url';

/**
 * A parent-pasted ActiveNet activity page.
 *
 * The public page `https://<host>/<org>/activity/search/detail/<id>` is an SPA shell.
 * The activity itself is `https://<host>/<org>/rest/activity/detail/<id>?locale=en-US`:
 * name, season, first and last date, spots. That document does not carry the clock or
 * the fee. The same API publishes those beside it, and this read asks for them in the
 * same breath: meeting times and when registration opens, and the price. The hostname
 * has to end in `.activecommunities.com`. Anything else is not fetched.
 */

const ACTIVE_NET_SUFFIX = '.activecommunities.com';
const DETAIL_PATH = /^\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/activity\/search\/detail\/(\d{1,12})\/?$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const CLOCK = /^(\d{2}):(\d{2})/;
const NAME_MAX = 80;
const LABEL_MAX = 120;
const MAX_SESSIONS = 12;
const BODY_BYTES = 256_000;

export const ACTIVE_NET_DETAIL_TIMEOUT_MS = 6_000;

const WEEKDAY_INDEX: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export interface ActiveNetDetailRef {
  host: string;
  org: string;
  activityId: string;
  /** The page the parent pasted, not the REST document. */
  pageUrl: string;
}

export interface ActiveNetActivityFacts {
  name: string;
  sessions: SignupSession[];
  priceCents: number | null;
  /** ISO 8601 with its offset, or null when the page stated no open. */
  opensAt: string | null;
}

export type ActiveNetFetch = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

const fetchActiveNet: ActiveNetFetch = createPublicFetch({ maxBytes: BODY_BYTES });

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function bodyOf(payload: unknown, key: string): Record<string, unknown> | null {
  return asRecord(asRecord(asRecord(payload)?.body)?.[key]);
}

/** The pasted page, or null when it is not an ActiveNet activity detail URL. */
export function activeNetDetailRef(raw: string): ActiveNetDetailRef | null {
  const allowed = registrationUrlAllowed(raw);
  if (!allowed.ok) return null;
  let url: URL;
  try {
    url = new URL(allowed.href);
  } catch {
    return null;
  }
  if (url.port !== '') return null;
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(ACTIVE_NET_SUFFIX) || host === ACTIVE_NET_SUFFIX.slice(1)) return null;
  const match = DETAIL_PATH.exec(url.pathname);
  const org = match?.[1]?.toLowerCase();
  const activityId = match?.[2];
  if (!org || !activityId) return null;
  return { host, org, activityId, pageUrl: allowed.href };
}

export function activeNetDetailRestUrl(ref: ActiveNetDetailRef): string {
  return `https://${ref.host}/${ref.org}/rest/activity/detail/${ref.activityId}?locale=en-US`;
}

function meetingRestUrl(ref: ActiveNetDetailRef): string {
  return `https://${ref.host}/${ref.org}/rest/activity/detail/meetingandregistrationdates/${ref.activityId}?locale=en-US`;
}

function priceRestUrl(ref: ActiveNetDetailRef): string {
  return `https://${ref.host}/${ref.org}/rest/activity/detail/estimateprice/${ref.activityId}?locale=en-US`;
}

async function readJson(
  fetchPage: ActiveNetFetch,
  url: string,
  signal: AbortSignal,
): Promise<unknown | null> {
  try {
    const response = await fetchPage(url, { signal });
    if (!response.ok) return null;
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

function weekdayIndex(raw: string): number | null {
  const token = raw.trim().slice(0, 3).toLowerCase();
  const index = WEEKDAY_INDEX[token];
  return index === undefined ? null : index;
}

function weekdayLabel(raw: string): string {
  const token = raw.trim().slice(0, 3).toLowerCase();
  const first = token[0];
  if (!first || token.length < 3) return raw.trim();
  return first.toUpperCase() + token.slice(1);
}

function clockLabel(raw: string): string | null {
  const match = CLOCK.exec(raw);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = match[2];
  if (hour > 23 || minute === undefined) return null;
  const suffix = hour >= 12 ? 'pm' : 'am';
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  return minute === '00' ? `${hour12}${suffix}` : `${hour12}:${minute}${suffix}`;
}

function clockRangeLabel(start: string, end: string): string | null {
  const open = clockLabel(start);
  const close = clockLabel(end);
  if (!open) return null;
  if (!close) return open;
  const openSuffix = open.endsWith('am') ? 'am' : 'pm';
  const closeSuffix = close.endsWith('am') ? 'am' : 'pm';
  const shown = openSuffix === closeSuffix ? open.slice(0, -openSuffix.length) : open;
  return `${shown}-${close}`;
}

function monthDay(iso: string): string | null {
  const match = DAY.exec(iso);
  if (!match) return null;
  const month = MONTHS[Number(match[2]) - 1];
  if (!month) return null;
  return `${month} ${Number(match[3])}`;
}

function rangeLabel(start: string, end: string): string | null {
  const open = monthDay(start);
  const close = monthDay(end);
  if (!open) return null;
  if (!close || start === end) return open;
  if (start.slice(0, 7) === end.slice(0, 7)) return `${open}-${Number(end.slice(8))}`;
  return `${open}–${close}`;
}

function pageIsFull(status: unknown): boolean {
  if (typeof status !== 'string') return false;
  const text = status.toLowerCase();
  const openings = /(\d+)\s+openings?/.exec(text);
  if (openings) return Number(openings[1]) === 0;
  return /\bfull\b/.test(text) || text.includes('waitlist') || text.includes('wait list');
}

function priceCentsOf(estimate: Record<string, unknown> | null): number | null {
  if (!estimate) return null;
  if (estimate.free === true) return 0;
  const raw = estimate.estimate_price;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.round(raw * 100);
  if (typeof raw !== 'string') return null;
  if (/^free$/i.test(raw.trim())) return 0;
  const match = /^(?:ca\$|us\$|\$)?(\d+)(?:\.(\d{1,2}))?$/i.exec(raw.trim().replace(/,/g, ''));
  if (!match) return null;
  const dollars = Number(match[1]);
  const cents = Number((match[2] ?? '').padEnd(2, '0') || '0');
  if (!Number.isSafeInteger(dollars) || !Number.isSafeInteger(cents)) return null;
  return dollars * 100 + cents;
}

function addDays(iso: string, days: number): string | null {
  const at = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== iso) return null;
  return new Date(at.getTime() + days * 86_400_000).toISOString().slice(0, 10);
}

function firstWeekday(
  start: string,
  end: string,
  weekday: number,
  exceptions: ReadonlySet<string>,
): string | null {
  if (!DAY.test(start) || !DAY.test(end) || start > end) return null;
  let day = start;
  for (let step = 0; step < 370 && day <= end; step += 1) {
    const at = new Date(`${day}T00:00:00Z`);
    if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day) return null;
    if (at.getUTCDay() === weekday && !exceptions.has(day)) return day;
    const next = addDays(day, 1);
    if (!next) return null;
    day = next;
  }
  return null;
}

function exceptionDays(raw: unknown): Set<string> {
  const days = new Set<string>();
  if (!Array.isArray(raw)) return days;
  for (const item of raw) {
    if (typeof item === 'string' && DAY.test(item)) days.add(item);
  }
  return days;
}

function zonedIso(day: string, time: string, zone: string): string {
  const hm = time.slice(0, 5);
  const at = zonedNaiveInstant(`${day}T${hm}:00`, zone);
  return at ? at.toISOString() : `${day}T${hm}:00`;
}

function cleanLabel(raw: string): string | null {
  return untrustedPageWords(raw, LABEL_MAX);
}

function sessionsFromPatterns(
  activityId: string,
  meeting: Record<string, unknown> | null,
  full: boolean,
  priceCents: number | null,
  zone: string,
): SignupSession[] {
  const patterns = Array.isArray(meeting?.activity_patterns) ? meeting.activity_patterns : [];
  const sessions: SignupSession[] = [];
  const used = new Set<string>();
  for (const pattern of patterns) {
    const row = asRecord(pattern);
    if (!row) continue;
    const startDay = typeof row.beginning_date === 'string' ? row.beginning_date : '';
    const endDay = typeof row.ending_date === 'string' ? row.ending_date : startDay;
    const span = rangeLabel(startDay, endDay);
    const skip = exceptionDays(row.exception_dates);
    const clocks = Array.isArray(row.pattern_dates) ? row.pattern_dates : [];
    for (const clock of clocks) {
      const item = asRecord(clock);
      if (!item || typeof item.weekdays !== 'string' || typeof item.starting_time !== 'string') {
        continue;
      }
      const index = weekdayIndex(item.weekdays);
      if (index === null) continue;
      const day = firstWeekday(startDay, endDay, index, skip);
      const when = clockRangeLabel(
        item.starting_time,
        typeof item.ending_time === 'string' ? item.ending_time : '',
      );
      if (!day || !when) continue;
      const label = cleanLabel(span ? `${weekdayLabel(item.weekdays)} ${when}, ${span}` : when);
      if (!label) continue;
      const base = `${activityId}-${item.weekdays.trim().slice(0, 3).toLowerCase()}-${item.starting_time.slice(0, 5).replace(':', '')}`;
      let id = base.slice(0, 80);
      while (used.has(id)) id = `${base}-${used.size}`.slice(0, 80);
      used.add(id);
      const endTime = typeof item.ending_time === 'string' ? item.ending_time : item.starting_time;
      sessions.push({
        id,
        label,
        startsAt: zonedIso(day, item.starting_time, zone),
        endsAt: zonedIso(day, endTime, zone),
        full,
        priceCents,
      });
      if (sessions.length >= MAX_SESSIONS) return sessions;
    }
  }
  return sessions;
}

function spanSession(
  activityId: string,
  detail: Record<string, unknown>,
  full: boolean,
  priceCents: number | null,
  zone: string,
): SignupSession | null {
  const first = typeof detail.first_date === 'string' ? detail.first_date : '';
  const last = typeof detail.last_date === 'string' ? detail.last_date : first;
  if (!DAY.test(first)) return null;
  const endDay = DAY.test(last) ? last : first;
  const label = cleanLabel(rangeLabel(first, endDay) ?? '');
  if (!label) return null;
  return {
    id: activityId,
    label,
    startsAt: zonedIso(first, '00:00:00', zone),
    endsAt: zonedIso(endDay, '23:00:00', zone),
    full,
    priceCents,
  };
}

function opensAtOf(meeting: Record<string, unknown> | null, zone: string): string | null {
  const rows = meeting?.enrollment_datetimes;
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    const raw = asRecord(row)?.first_daytime_internet;
    if (typeof raw !== 'string') continue;
    const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(raw.trim());
    if (!match?.[1] || !match[2]) continue;
    const at = zonedNaiveInstant(`${match[1]}T${match[2]}:00`, zone);
    if (at) return at.toISOString();
  }
  return null;
}

function factsFrom(
  ref: ActiveNetDetailRef,
  detailPayload: unknown,
  datesPayload: unknown,
  pricePayload: unknown,
): ActiveNetActivityFacts | null {
  const detail = bodyOf(detailPayload, 'detail');
  const name = untrustedPageWords(
    typeof detail?.activity_name === 'string' ? detail.activity_name : null,
    NAME_MAX,
  );
  if (!detail || !name) return null;
  const meeting = bodyOf(datesPayload, 'meeting_and_registration_dates');
  const priceCents = priceCentsOf(bodyOf(pricePayload, 'estimateprice'));
  const full = pageIsFull(detail.space_status);
  const zone = providerNoticeZone(ref.pageUrl, ref.host);
  const fromPatterns = sessionsFromPatterns(ref.activityId, meeting, full, priceCents, zone);
  const span = spanSession(ref.activityId, detail, full, priceCents, zone);
  const sessions = fromPatterns.length > 0 ? fromPatterns : span ? [span] : [];
  if (sessions.length === 0) return null;
  return { name, sessions, priceCents, opensAt: opensAtOf(meeting, zone) };
}

/**
 * Read the activity a parent pasted. Null when the URL is not an ActiveNet detail
 * page, or the activity document did not load. A missing clock or fee still returns
 * the activity when the detail document named it and dated it.
 */
export async function readActiveNetActivity(
  pageUrl: string,
  fetchPage: ActiveNetFetch = fetchActiveNet,
): Promise<ActiveNetActivityFacts | null> {
  const ref = activeNetDetailRef(pageUrl);
  if (!ref) return null;
  const signal = AbortSignal.timeout(ACTIVE_NET_DETAIL_TIMEOUT_MS);
  const [detail, dates, price] = await Promise.all([
    readJson(fetchPage, activeNetDetailRestUrl(ref), signal),
    readJson(fetchPage, meetingRestUrl(ref), signal),
    readJson(fetchPage, priceRestUrl(ref), signal),
  ]);
  return factsFrom(ref, detail, dates, price);
}
