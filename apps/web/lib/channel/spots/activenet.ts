import { activeNetRegistrationHost } from '~/lib/signup/activenet-host';
import type { SpotState } from './availability';

/**
 * ActiveNet activity pages are a JavaScript shell. Availability lives on the
 * public REST document `/<tenant>/rest/activity/detail/<id>`, which is what this
 * reader fetches. A page that cannot be classified is unreadable, never a state:
 * an empty shell is not a class that says it is full.
 */

const ACTIVE_NET_SUFFIX = '.activecommunities.com';
const TENANT = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';
const ACTIVITY_ID = String.raw`\d{1,12}`;
const DETAIL_PATHS = [
  new RegExp(`^/(${TENANT})/activity/search/detail/(${ACTIVITY_ID})/?$`, 'i'),
  new RegExp(`^/(${TENANT})/activity/detail/(${ACTIVITY_ID})/?$`, 'i'),
  new RegExp(`^/(${TENANT})/Activity_Search/(${ACTIVITY_ID})/?$`, 'i'),
  // US catalogs publish `/Activity_Search/<slug>/<id>` as the public page.
  new RegExp(
    `^/(${TENANT})/Activity_Search/[A-Za-z0-9][A-Za-z0-9._-]{0,200}/(${ACTIVITY_ID})/?$`,
    'i',
  ),
];

const BODY_BYTES = 256_000;

export const ACTIVE_NET_SPOT_TIMEOUT_MS = 15_000;
export const ACTIVE_NET_SPOT_USER_AGENT = 'hale-spot-watch/1.0';
export const ACTIVE_NET_SPOT_HEADERS = {
  Accept: 'application/json',
  'User-Agent': ACTIVE_NET_SPOT_USER_AGENT,
} as const;

export interface ActiveNetSpotRef {
  host: string;
  tenant: string;
  activityId: string;
  pageUrl: string;
}

export type ActiveNetSpotFetch = (
  url: string,
  init: { signal: AbortSignal; headers: Record<string, string> },
) => Promise<Response>;

export type ActiveNetSpotReading =
  | {
      state: SpotState;
      waitlistRoom: boolean;
      /** Null when the document says the class is open and does not print a count. */
      spotsLeft: number | null;
      schedule: string | null;
    }
  | { state: 'not_registrable'; reason: 'closed' | 'future' | 'offline' }
  | {
      state: 'unreadable';
      reason: 'not_activenet' | 'fetch_failed' | 'bad_payload' | 'wrong_activity' | 'inconsistent';
    };

const defaultFetch: ActiveNetSpotFetch = (url, init) =>
  fetch(url, {
    method: 'GET',
    headers: init.headers,
    redirect: 'error',
    signal: init.signal,
  });

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function whole(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** The pasted page, or null when it is not an ActiveNet activity URL. */
export function activeNetSpotRef(raw: string): ActiveNetSpotRef | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.port !== '') return null;
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(ACTIVE_NET_SUFFIX) || host === ACTIVE_NET_SUFFIX.slice(1)) return null;
  for (const path of DETAIL_PATHS) {
    const match = path.exec(url.pathname);
    const tenant = match?.[1]?.toLowerCase();
    const activityId = match?.[2];
    if (tenant && activityId) {
      // Toronto's catalog host has no REST API. The same activity is on anc.
      return {
        host: activeNetRegistrationHost(host),
        tenant,
        activityId,
        pageUrl: url.href,
      };
    }
  }
  return null;
}

export function activeNetSpotRestUrl(ref: ActiveNetSpotRef): string {
  return `https://${ref.host}/${ref.tenant}/rest/activity/detail/${ref.activityId}?locale=en-US`;
}

export function detailFromActiveNetPayload(payload: unknown): Record<string, unknown> | null {
  const root = asRecord(payload);
  if (!root) return null;
  const nested = asRecord(asRecord(root.body)?.detail);
  if (nested) return nested;
  return asRecord(root.detail);
}

function statusText(detail: Record<string, unknown>): string {
  return `${textOf(detail.space_status)} ${textOf(detail.space_message)} ${textOf(
    detail.enrollment_status,
  )}`.toLowerCase();
}

function mentionsWaitlist(status: string): boolean {
  return (
    status.includes('waitlist') || status.includes('wait list') || status.includes('waiting list')
  );
}

function mentionsWaitlistFull(status: string): boolean {
  return (
    status.includes('waitlist full') ||
    status.includes('wait list full') ||
    status.includes('waiting list full')
  );
}

/** Open seats, 0 when the class is full, or `'unlimited'` when the page says so and prints no count. */
function openingsOf(detail: Record<string, unknown>): number | 'unlimited' | null {
  const counted = whole(detail.total_open);
  const status = textOf(detail.space_status);
  const fromStatus = /(\d+)\s+(?:openings?|spaces?)\s+remaining/i.exec(status);
  const spoken = fromStatus ? Number(fromStatus[1]) : null;
  if (counted !== null && spoken !== null && counted !== spoken) return null;
  if (counted !== null) return counted;
  if (spoken !== null) return spoken;
  const lowered = status.toLowerCase();
  if (/\bunlimited\s+openings?\b/.test(lowered)) return 'unlimited';
  if (/\bfull\b/.test(lowered) || mentionsWaitlist(lowered)) return 0;
  return null;
}

function windowOf(detail: Record<string, unknown>): 'closed' | 'future' | 'offline' | null {
  const status = statusText(detail);
  if (
    detail.registration_closed === true ||
    status.includes('registration closed') ||
    status.includes('enrollment closed') ||
    status.includes('activity closed') ||
    status.includes('cancelled') ||
    status.includes('canceled')
  ) {
    return 'closed';
  }
  if (
    detail.future_registration === true ||
    status.includes('not started') ||
    status.includes('not yet open') ||
    status.includes('coming soon') ||
    status.includes('registration opens')
  ) {
    return 'future';
  }
  if (detail.online_registration === false || status.includes('offline')) return 'offline';
  return null;
}

function waitlistOf(detail: Record<string, unknown>): { room: boolean; full: boolean } {
  const status = `${textOf(detail.space_status)} ${textOf(detail.space_message)}`.toLowerCase();
  const listed =
    detail.wait_list === true ||
    detail.waitlist === true ||
    detail.space_type === 3 ||
    mentionsWaitlist(status);
  const onList = whole(detail.num_on_wait_list) ?? whole(detail.waitlist_count);
  const maxList = whole(detail.max_wait_list) ?? whole(detail.waitlist_capacity);
  const spotsLeft = whole(detail.waitlist_spots_left);
  const fullByCount =
    (spotsLeft !== null && spotsLeft === 0 && listed) ||
    (onList !== null && maxList !== null && maxList > 0 && onList >= maxList);
  const full = mentionsWaitlistFull(status) || fullByCount;
  if (!listed && !full) return { room: false, full: false };
  if (full) return { room: false, full: true };
  if (spotsLeft !== null) return { room: spotsLeft > 0, full: spotsLeft === 0 };
  if (onList !== null && maxList !== null)
    return { room: onList < maxList, full: onList >= maxList };
  return { room: true, full: false };
}

function scheduleOf(detail: Record<string, unknown>): string | null {
  const first = textOf(detail.first_date);
  return /^\d{4}-\d{2}-\d{2}$/.test(first) ? first : null;
}

export function classifyActiveNetDetail(
  detail: Record<string, unknown>,
  activityId: string,
): ActiveNetSpotReading {
  const named = detail.activity_id;
  if (named !== undefined && named !== null && String(named) !== activityId) {
    return { state: 'unreadable', reason: 'wrong_activity' };
  }
  const window = windowOf(detail);
  if (window) return { state: 'not_registrable', reason: window };

  const openings = openingsOf(detail);
  if (openings === null) return { state: 'unreadable', reason: 'bad_payload' };

  const waitlist = waitlistOf(detail);
  const schedule = scheduleOf(detail);
  if (openings === 'unlimited' || openings > 0) {
    const status = textOf(detail.space_status).toLowerCase();
    if (/\bfull\b/.test(status) && !status.includes('remaining')) {
      return { state: 'unreadable', reason: 'inconsistent' };
    }
    return {
      state: 'open',
      waitlistRoom: waitlist.room,
      spotsLeft: openings === 'unlimited' ? null : openings,
      schedule,
    };
  }
  if (waitlist.full) {
    return { state: 'waitlist_full', waitlistRoom: false, spotsLeft: 0, schedule };
  }
  return { state: 'full', waitlistRoom: waitlist.room, spotsLeft: 0, schedule };
}

async function readJson(
  fetchPage: ActiveNetSpotFetch,
  url: string,
  timeoutMs: number,
): Promise<unknown | null> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchPage(url, { signal, headers: { ...ACTIVE_NET_SPOT_HEADERS } });
    if (!response.ok) return null;
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > BODY_BYTES) return null;
    const body = await response.text();
    if (body.length > BODY_BYTES) return null;
    return JSON.parse(body) as unknown;
  } catch {
    return null;
  }
}

/**
 * Read one ActiveNet activity. Unreadable on a URL this reader does not own, a
 * failed fetch, or a document that does not say how many seats are left.
 */
export async function readActiveNetSpot(
  pageUrl: string,
  fetchPage: ActiveNetSpotFetch = defaultFetch,
  timeoutMs = ACTIVE_NET_SPOT_TIMEOUT_MS,
): Promise<ActiveNetSpotReading> {
  const ref = activeNetSpotRef(pageUrl);
  if (!ref) return { state: 'unreadable', reason: 'not_activenet' };
  const payload = await readJson(fetchPage, activeNetSpotRestUrl(ref), timeoutMs);
  if (payload === null) return { state: 'unreadable', reason: 'fetch_failed' };
  const detail = detailFromActiveNetPayload(payload);
  if (!detail) return { state: 'unreadable', reason: 'bad_payload' };
  return classifyActiveNetDetail(detail, ref.activityId);
}
