import { createHash } from 'node:crypto';
import {
  type ActiveNetSpotReading,
  activeNetSpotRef,
  activeNetSpotRestUrl,
  classifyActiveNetDetail,
  detailFromActiveNetPayload,
} from '~/lib/channel/spots/activenet';
import { zonedLocalInstant } from '~/lib/plan/spine';
import type {
  ClassAvailabilityQuery,
  ClassAvailabilityReading,
  ClassAvailabilityTarget,
} from './class-availability';
import type { RegistrationPageFetch } from './page';
import { DATE_ONLY_WALL_CLOCK, REGISTRATION_TIME_ZONE, quoteKey } from './verify-window';

/**
 * ActiveNet activity pages are a JavaScript shell. Availability lives on the public
 * REST document `/<org>/rest/activity/detail/<id>?locale=en-US`. This maps that
 * document onto the class-availability reading the arming verb and the any-page
 * sweep already consume. A fetch or parse that cannot stand behind a state is
 * `fallback`, so the HTML reader still runs and nothing that used to work regresses.
 */

export const ACTIVE_NET_JSON_ACCEPT = 'application/json';

export type ActiveNetJsonFetch = (url: string) => Promise<RegistrationPageFetch>;

export type ActiveNetClassRead =
  | { outcome: 'reading'; reading: ClassAvailabilityReading }
  | { outcome: 'fallback' };

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function digestOf(jsonText: string): string {
  return createHash('sha256').update(jsonText).digest('hex').slice(0, 32);
}

function sessionOf(detail: Record<string, unknown>, activityId: string): string {
  return textOf(detail.activity_name) || `activity ${activityId}`;
}

function sessionStartsAtOf(detail: Record<string, unknown>): Date | null {
  const first = textOf(detail.first_date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(first)) return null;
  try {
    return zonedLocalInstant(first, DATE_ONLY_WALL_CLOCK, REGISTRATION_TIME_ZONE);
  } catch {
    return null;
  }
}

function mapReading(
  classified: ActiveNetSpotReading,
  detail: Record<string, unknown>,
  jsonText: string,
  activityId: string,
  query: ClassAvailabilityQuery,
  lastDigest: string | null,
): ClassAvailabilityReading | 'fallback' {
  if (classified.state === 'unreadable') return 'fallback';

  const digest = digestOf(jsonText);
  if (lastDigest === digest) return { status: 'unchanged', digest };

  if (classified.state === 'not_registrable') {
    if (classified.reason === 'future') {
      return { status: 'not_registrable', reason: 'not_yet_open', digest };
    }
    if (classified.reason === 'closed') {
      return { status: 'not_registrable', reason: 'closed', digest };
    }
    return { status: 'unknown', reason: 'not_stated' };
  }

  const session = sessionOf(detail, activityId);
  if (query.anchor !== null && quoteKey(session) !== quoteKey(query.anchor)) {
    return { status: 'unknown', reason: 'session_moved' };
  }

  return {
    status: 'read',
    state: classified.state,
    session,
    spotsLeft: classified.state === 'open' ? classified.spotsLeft : null,
    waitlistRoom: classified.state === 'full' && classified.waitlistRoom,
    // The REST document publishes a first date, not a day-and-time the text may print.
    schedule: null,
    sessionStartsAt: sessionStartsAtOf(detail),
    digest,
  };
}

/**
 * Read one ActiveNet activity from REST. `fallback` when the URL is not an ActiveNet
 * activity page, the REST call fails, or the JSON cannot be classified.
 */
export async function readActiveNetClassAvailability(
  target: ClassAvailabilityTarget,
  fetchJson: ActiveNetJsonFetch,
): Promise<ActiveNetClassRead> {
  const ref = activeNetSpotRef(target.sourceUrl);
  if (!ref) return { outcome: 'fallback' };

  const fetched = await fetchJson(activeNetSpotRestUrl(ref));
  if (fetched.outcome !== 'fetched') return { outcome: 'fallback' };

  const jsonText = fetched.body.toString('utf8');
  let payload: unknown;
  try {
    payload = JSON.parse(jsonText) as unknown;
  } catch {
    return { outcome: 'fallback' };
  }

  const detail = detailFromActiveNetPayload(payload);
  if (!detail) return { outcome: 'fallback' };

  const mapped = mapReading(
    classifyActiveNetDetail(detail, ref.activityId),
    detail,
    jsonText,
    ref.activityId,
    { label: target.label, anchor: target.anchor },
    target.lastDigest,
  );
  if (mapped === 'fallback') return { outcome: 'fallback' };
  return { outcome: 'reading', reading: mapped };
}

export { activeNetSpotRef, activeNetSpotRestUrl };
