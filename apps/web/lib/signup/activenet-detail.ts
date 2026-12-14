import { createPublicFetch } from '~/lib/channel/public-fetch';
import { registrationRedirectAllowed } from '~/lib/registration/page';
import { zonedNaiveInstant } from '~/lib/registration/sequence/prepare';
import { providerNoticeZone } from './plan/open-clock';
import {
  MAX_PAGE_QUOTE_CHARS,
  MAX_PREREQUISITE_QUOTE_CHARS,
  untrustedPageWords,
} from './terms/page-words';
import type { SignupSession } from './types';
import { registrationUrlAllowed } from './url';

/**
 * A parent-pasted ActiveNet activity page.
 *
 * The public page `https://<host>/<org>/activity/search/detail/<id>` is an SPA shell.
 * The activity itself is `https://<host>/<org>/rest/activity/detail/<id>?locale=en-US`:
 * name, season, first and last date, spots, ages. That document does not carry the clock
 * or the fee. The same API publishes those beside it, and this read asks for them in the
 * same breath: meeting times and when registration opens, and the price. A refund or
 * withdrawal policy and a prerequisite are taken from those documents. A document
 * that names no prerequisite has none. A prerequisite field that is there but cannot
 * be read stays unconfirmed. The public page is a script shell, so a policy that lives in its
 * `page_*_header` or `page_*_footer` content is read from there when the documents
 * state none. The hostname has to end in `.activecommunities.com`. Anything else is
 * not fetched.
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
  /**
   * The place a parent can picture. The center's name when the page's
   * location line is empty. Never the street. Null when the page names none.
   */
  venue?: string | null;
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
  return {
    name,
    sessions,
    priceCents,
    opensAt: opensAtOf(meeting, zone),
    venue: venueFrom(detail),
  };
}

/** A blank location line is not a place. The center's name is. The street is not. */
function venueFrom(detail: Record<string, unknown>): string | null {
  const described = untrustedPageWords(
    typeof detail.location_description === 'string' ? detail.location_description : null,
    NAME_MAX,
  );
  if (described) return described;
  if (!Array.isArray(detail.centers)) return null;
  for (const row of detail.centers) {
    const center = asRecord(row);
    const name = untrustedPageWords(
      typeof center?.name === 'string' ? center.name : null,
      NAME_MAX,
    );
    if (name) return name;
  }
  return null;
}

/**
 * Read the activity a parent pasted. Null when the URL is not an ActiveNet detail
 * page, or the activity document did not load. A missing clock or fee still returns
 * the activity when the detail document named it and dated it.
 */
interface ActiveNetDocuments {
  detail: unknown;
  dates: unknown;
  price: unknown;
  html: string;
}

async function readText(
  fetchPage: ActiveNetFetch,
  url: string,
  signal: AbortSignal,
): Promise<string> {
  try {
    const response = await fetchPage(url, { signal });
    if (response.ok) return await response.text();
    // The public page answers 302 to the same URL with ?locale= added. One hop,
    // and only a host the registration fetch already allows.
    if (response.status < 300 || response.status >= 400) return '';
    const location = response.headers.get('location');
    if (!location) return '';
    let target: string;
    try {
      target = new URL(location, url).href;
    } catch {
      return '';
    }
    if (!registrationRedirectAllowed(url, target)) return '';
    const next = await fetchPage(target, { signal });
    if (!next.ok) return '';
    return await next.text();
  } catch {
    return '';
  }
}

async function fetchDocuments(
  ref: ActiveNetDetailRef,
  fetchPage: ActiveNetFetch,
  withHtml: boolean,
): Promise<ActiveNetDocuments> {
  const signal = AbortSignal.timeout(ACTIVE_NET_DETAIL_TIMEOUT_MS);
  const [detail, dates, price, html] = await Promise.all([
    readJson(fetchPage, activeNetDetailRestUrl(ref), signal),
    readJson(fetchPage, meetingRestUrl(ref), signal),
    readJson(fetchPage, priceRestUrl(ref), signal),
    withHtml ? readText(fetchPage, ref.pageUrl, signal) : Promise.resolve(''),
  ]);
  return { detail, dates, price, html };
}

/**
 * One read per page for the live fetcher, kept for the rest of this turn.
 * Activity and terms ask for the same three documents; the second caller waits
 * on the first, and the shell rides along so a refund in the header is not a
 * second round trip. A read that finished during the reply is not fetched again.
 */
const DOCUMENT_HOLD_MS = 30_000;
const heldDocuments = new Map<string, { at: number; docs: Promise<ActiveNetDocuments> }>();

function documentsFor(
  pageUrl: string,
  fetchPage: ActiveNetFetch,
  withHtml: boolean,
): Promise<ActiveNetDocuments | null> {
  const ref = activeNetDetailRef(pageUrl);
  if (!ref) return Promise.resolve(null);
  if (fetchPage !== fetchActiveNet) return fetchDocuments(ref, fetchPage, withHtml);
  const now = Date.now();
  const held = heldDocuments.get(ref.pageUrl);
  if (held && now - held.at < DOCUMENT_HOLD_MS) return held.docs;
  const started = fetchDocuments(ref, fetchPage, true).then((docs) => {
    if (docs.detail == null) heldDocuments.delete(ref.pageUrl);
    return docs;
  });
  heldDocuments.set(ref.pageUrl, { at: now, docs: started });
  return started;
}

/** Starts the page read. A later activity or terms read joins this one. */
export function primeActiveNetRead(pageUrl: string): void {
  void documentsFor(pageUrl, fetchActiveNet, true).catch(() => undefined);
}

export async function readActiveNetActivity(
  pageUrl: string,
  fetchPage: ActiveNetFetch = fetchActiveNet,
): Promise<ActiveNetActivityFacts | null> {
  const ref = activeNetDetailRef(pageUrl);
  if (!ref) return null;
  const docs = await documentsFor(pageUrl, fetchPage, false);
  if (!docs) return null;
  return factsFrom(ref, docs.detail, docs.dates, docs.price);
}

/** The band a terms ask can re-check. Weeks are left unread: the ask's rule is years and months. */
export interface ActiveNetAgeRule {
  MinAge: number | null;
  MinAgeMonths: number | null;
  MaxAge: number | null;
  MaxAgeMonths: number | null;
  StartDateValue: string | null;
}

export interface ActiveNetTermFacts {
  activityId: string;
  name: string | null;
  priceCents: number | null;
  refundQuote: string | null;
  ageBand: string | null;
  ageRule: ActiveNetAgeRule | null;
  /** `start` when the documents take the age on the session's first day. Otherwise today. */
  ageAsOf: 'start' | 'today';
  prerequisite: { required: 'yes' | 'no' | 'unknown'; quote: string | null };
  currency: 'cad' | 'usd' | null;
  tax: 'included' | 'plus_tax' | 'unknown';
}

const POLICY_KEY = /refund|withdraw|cancell/i;
const PREREQ_KEY = /prereq/i;
const NO_PREREQUISITE = /^(?:none|no|n\/a|not required|no prerequisite|none required)\.?$/i;
/** The documents take the age on the first day only when they say so. */
const AGE_AT_START =
  /\b(?:as of|at|on) the (?:activity |program |session )?(?:start(?: date)?|first (?:class|day|session)|activity date)\b/i;

function stripTags(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(?:p|div|li|h[1-6])>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function wholeYears(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 120) {
    return null;
  }
  return value;
}

function wholePart(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 52) return 0;
  return value;
}

/** `p.m.` stays in its sentence. A following capital starts the next one. */
function sentences(text: string): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const parts = cleaned.split(/(?<=[.!?])\s+/);
  const out: string[] = [];
  let buf = '';
  for (const part of parts) {
    buf = buf ? `${buf} ${part}` : part;
    if (/(?:^|\s)[ap]\.m\.$/i.test(buf)) continue;
    out.push(buf);
    buf = '';
  }
  if (buf) out.push(buf);
  return out.map((sentence) => sentence.trim()).filter(Boolean);
}

/**
 * A withdrawal or refund sentence. A how-to that only mentions the word, and a
 * non-resident surcharge, are not the policy.
 */
function policyScore(sentence: string): number {
  const text = sentence.toLowerCase();
  if (!/\b(refunds?|withdrawals?|withdraw|cancellations?|cancelled|canceled)\b/.test(text)) {
    return 0;
  }
  if (
    /\bnon-?resident\b/.test(text) &&
    !/\b(prorat\w*|administration fee|admin fee)\b/.test(text)
  ) {
    return 0;
  }
  let score = 1;
  if (/\b(prorat\w*|administration fee|admin fee)\b/.test(text)) score += 2;
  if (/\b(before the|day before|prior to)\b/.test(text)) score += 1;
  return score;
}

function quoteOf(raw: string, maxChars: number): string | null {
  const quote = untrustedPageWords(stripTags(raw), maxChars);
  return quote && quote.length >= 12 ? quote : null;
}

function walk(value: unknown, visit: (key: string, value: unknown) => void): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit);
    return;
  }
  const record = asRecord(value);
  if (!record) return;
  for (const [key, inner] of Object.entries(record)) {
    visit(key, inner);
    if (inner && typeof inner === 'object') walk(inner, visit);
  }
}

function policySentences(raw: string): string[] {
  return sentences(stripTags(raw)).filter((sentence) => policyScore(sentence) >= 2);
}

function refundQuoteFromDocuments(roots: readonly unknown[]): string | null {
  let named = '';
  const scored: string[] = [];
  for (const root of roots) {
    walk(root, (key, value) => {
      if (typeof value !== 'string') return;
      if (POLICY_KEY.test(key)) {
        const quote = quoteOf(value, MAX_PAGE_QUOTE_CHARS);
        if (quote && quote.length > named.length) named = quote;
        return;
      }
      if (value.length < 40) return;
      scored.push(...policySentences(value));
    });
  }
  if (named) return named;
  if (scored.length === 0) return null;
  return untrustedPageWords(scored.join(' '), MAX_PAGE_QUOTE_CHARS);
}

/** Policy sentences from the shell's header and footer content, which `stripHtml` never sees. */
export function refundQuoteFromActiveNetHtml(html: string): string | null {
  const picked: string[] = [];
  const fields = /"page_[a-z0-9_]+_(?:header|footer)"\s*:\s*"((?:\\.|[^"\\])*)"/gi;
  for (const match of html.matchAll(fields)) {
    const raw = match[1];
    if (!raw) continue;
    let text: unknown;
    try {
      text = JSON.parse(`"${raw}"`);
    } catch {
      continue;
    }
    if (typeof text !== 'string' || !text.trim()) continue;
    picked.push(...policySentences(text));
  }
  if (picked.length === 0) return null;
  return untrustedPageWords(picked.join(' '), MAX_PAGE_QUOTE_CHARS);
}

function prerequisiteFrom(roots: readonly unknown[]): ActiveNetTermFacts['prerequisite'] {
  let quote: string | null = null;
  let saidYes = false;
  let saidNo = false;
  let unreadable = false;
  const note = (value: string) => {
    const cleaned = untrustedPageWords(stripTags(value), MAX_PREREQUISITE_QUOTE_CHARS);
    if (!cleaned) {
      if (value.trim()) unreadable = true;
      return;
    }
    if (NO_PREREQUISITE.test(cleaned)) saidNo = true;
    else if (!quote) quote = cleaned;
  };
  for (const root of roots) {
    walk(root, (key, value) => {
      if (!PREREQ_KEY.test(key)) return;
      if (typeof value === 'boolean') {
        if (value) saidYes = true;
        else saidNo = true;
        return;
      }
      if (typeof value === 'string') {
        if (!value.trim()) unreadable = true;
        else note(value);
        return;
      }
      if (value == null) {
        unreadable = true;
        return;
      }
      if (!Array.isArray(value)) {
        unreadable = true;
        return;
      }
      if (value.length === 0) {
        saidNo = true;
        return;
      }
      let noted = false;
      for (const item of value) {
        if (typeof item !== 'string') continue;
        note(item);
        noted = true;
      }
      if (!noted) unreadable = true;
    });
  }
  if (quote) return { required: 'yes', quote };
  if (saidYes && !saidNo) return { required: 'yes', quote: null };
  if (saidNo && !saidYes) return { required: 'no', quote: null };
  // A loaded activity that publishes no prerequisite has none. A field that is
  // present but cannot be read is the case that stays unconfirmed.
  if (unreadable) return { required: 'unknown', quote: null };
  return { required: 'no', quote: null };
}

function ageTakenAtStart(detail: Record<string, unknown>, firstDate: string): boolean {
  const description = typeof detail.age_description === 'string' ? detail.age_description : '';
  if (AGE_AT_START.test(description)) return true;
  let atStart = false;
  walk(detail, (key, value) => {
    if (atStart || !/age/i.test(key) || key === 'age_description') return;
    if (typeof value === 'boolean' && /start|first/i.test(key) && value) atStart = true;
    if (typeof value !== 'string' || value.length > 160) return;
    if (AGE_AT_START.test(value)) atStart = true;
    if (DAY.test(value.trim()) && value.trim() === firstDate) atStart = true;
  });
  return atStart;
}

function ageFrom(detail: Record<string, unknown>): {
  band: string | null;
  rule: ActiveNetAgeRule | null;
  asOf: ActiveNetTermFacts['ageAsOf'];
} {
  const description = typeof detail.age_description === 'string' ? detail.age_description : '';
  const band = untrustedPageWords(stripTags(description), MAX_PAGE_QUOTE_CHARS);
  const first = typeof detail.first_date === 'string' ? detail.first_date : '';
  const asOf: ActiveNetTermFacts['ageAsOf'] = ageTakenAtStart(detail, first) ? 'start' : 'today';
  const minWeek = wholePart(detail.age_min_week);
  const maxWeek = wholePart(detail.age_max_week);
  const minYear = wholeYears(detail.age_min_year);
  const maxYear = wholeYears(detail.age_max_year);
  const start = DAY.test(first) ? `${first}T00:00` : null;
  if (
    minWeek > 0 ||
    maxWeek > 0 ||
    (minYear === null && maxYear === null) ||
    (asOf === 'start' && !start)
  ) {
    return { band, rule: null, asOf };
  }
  const exclusive = /less than/i.test(description);
  let maxAge: number | null = null;
  let maxMonths: number | null = null;
  if (maxYear !== null) {
    const inclusive = maxYear * 12 + wholePart(detail.age_max_month) - (exclusive ? 1 : 0);
    if (inclusive < 0) return { band, rule: null, asOf };
    maxAge = Math.floor(inclusive / 12);
    maxMonths = inclusive % 12;
  }
  return {
    band,
    rule: {
      MinAge: minYear,
      MinAgeMonths: minYear === null ? null : wholePart(detail.age_min_month),
      MaxAge: maxAge,
      MaxAgeMonths: maxMonths,
      StartDateValue: start,
    },
    asOf,
  };
}

function currencyOf(estimate: Record<string, unknown> | null): 'cad' | 'usd' | null {
  if (!estimate) return null;
  const price = estimate.estimate_price;
  if (typeof price === 'string') {
    if (/^(?:ca\$|c\$)/i.test(price.trim()) || /\bcad\b/i.test(price)) return 'cad';
    if (/^us\$/i.test(price.trim()) || /\busd\b/i.test(price)) return 'usd';
  }
  for (const [key, value] of Object.entries(estimate)) {
    if (!/currency/i.test(key) || typeof value !== 'string' || value.length > 40) continue;
    if (/^cad$/i.test(value.trim())) return 'cad';
    if (/^usd$/i.test(value.trim())) return 'usd';
  }
  return null;
}

function taxOf(estimate: Record<string, unknown> | null): ActiveNetTermFacts['tax'] {
  if (!estimate) return 'unknown';
  for (const [key, value] of Object.entries(estimate)) {
    if (!/tax/i.test(key)) continue;
    if (typeof value === 'boolean' && /included/i.test(key)) return value ? 'included' : 'plus_tax';
    if (typeof value !== 'string' || value.length > 80) continue;
    const text = value.toLowerCase();
    if (/plus tax|tax extra|excluding tax|\+ tax|not included/.test(text)) return 'plus_tax';
    if (/included|no tax|tax inclusive/.test(text)) return 'included';
  }
  return 'unknown';
}

/**
 * Price, refund, age and prerequisite from the three public documents and, when the
 * documents state no refund, from the shell's header and footer. Null when the activity
 * document itself is missing: a price with no activity is not a program.
 */
export function termsFromActiveNetDocuments(input: {
  activityId: string;
  detail: unknown;
  dates: unknown;
  price: unknown;
  html?: string;
}): ActiveNetTermFacts | null {
  const detail = bodyOf(input.detail, 'detail');
  if (!detail) return null;
  const estimate = bodyOf(input.price, 'estimateprice');
  const roots = [detail, estimate, bodyOf(input.dates, 'meeting_and_registration_dates')];
  const age = ageFrom(detail);
  const name = untrustedPageWords(
    typeof detail.activity_name === 'string' ? detail.activity_name : null,
    NAME_MAX,
  );
  const fromDocuments = refundQuoteFromDocuments(roots);
  return {
    activityId: input.activityId,
    name,
    priceCents: priceCentsOf(estimate),
    refundQuote: fromDocuments ?? refundQuoteFromActiveNetHtml(input.html ?? ''),
    ageBand: age.band,
    ageRule: age.rule,
    ageAsOf: age.asOf,
    prerequisite: prerequisiteFrom(roots),
    currency: currencyOf(estimate),
    tax: taxOf(estimate),
  };
}

/**
 * The terms documents for a pasted activity page. Null when the URL is not an ActiveNet
 * detail page, or the activity document did not load. `html` is the shell, when one was fetched.
 */
export async function readActiveNetTermFacts(
  pageUrl: string,
  fetchPage: ActiveNetFetch = fetchActiveNet,
  html = '',
): Promise<ActiveNetTermFacts | null> {
  const ref = activeNetDetailRef(pageUrl);
  if (!ref) return null;
  const docs =
    html.length > 0
      ? await documentsFor(pageUrl, fetchPage, false)
      : await documentsFor(pageUrl, fetchPage, true);
  if (!docs) return null;
  return termsFromActiveNetDocuments({
    activityId: ref.activityId,
    detail: docs.detail,
    dates: docs.dates,
    price: docs.price,
    html: html.length > 0 ? html : docs.html,
  });
}
