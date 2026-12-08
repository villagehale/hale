import { pickModel, resolveTaskRoute } from '@hale/agent';
import { type EventProperties, buildEvent } from '~/lib/analytics/events';
import { productClient } from '~/lib/analytics/posthog-node';
import { hashFamilyId } from '~/lib/analytics/server-capture';

/**
 * PostHog event `coach_find_search_timing` — one per coach `search_village`.
 *
 * Query that name. `search_village_ms` is the tool call. `to_offer_ms` is from
 * search start to the `activity.offered` write, and is omitted when that row
 * was not written. `family_hash` and `turn_hash` are `hashFamilyId` digests
 * (rule #1), the same ids other agent events use. `search_wall_fired` means a
 * parallel search was still running at 15s. The search is not stopped.
 * `early_search_used` is true only when the search was already running before
 * the tool. The coach starts it inside the call, so the field is false until
 * that changes.
 *
 * Fire-and-forget. A missing key, a throw, or a slow send must not delay or
 * fail the parent turn. A missing `NEXT_PUBLIC_POSTHOG_KEY` is logged once
 * (rule #11) and the turn still completes.
 */
export const COACH_FIND_SEARCH_TIMING_EVENT = 'coach_find_search_timing' as const;

const TURN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CoachFindSearchTiming {
  familyId: string;
  /** Inbound channel message id. Hashed, and only when it is a UUID. */
  turnId?: string | null;
  searchVillageMs: number;
  /** Null when this call wrote no `activity.offered` row. */
  toOfferMs: number | null;
  earlySearchUsed: boolean;
  searchWallFired: boolean;
  model: string;
  provider: string;
}

/**
 * Passed into `searchVillageTool` by the coach runtime. Tests inject `record`
 * and `now`. Production leaves both unset.
 */
export interface SearchVillageMeasure {
  turnId?: string | null;
  /**
   * Clock time the search began, when it was already running before this tool
   * call. Absent, the search starts inside the call and `early_search_used`
   * is false.
   */
  searchStartedAt?: number;
  record?: (timing: CoachFindSearchTiming) => void;
  now?: () => number;
}

/** The route a search uses when the lane never reports the model that served. */
export function coachFindRouteLabel(): { model: string; provider: string } {
  const route = resolveTaskRoute('parent_reply', process.env, 'runtime');
  return {
    provider: route.provider,
    model: route.model ?? pickModel('extract'),
  };
}

export function coachFindSearchTimingEvent(timing: CoachFindSearchTiming): {
  event: typeof COACH_FIND_SEARCH_TIMING_EVENT;
  distinctId: string;
  properties: EventProperties;
} {
  const familyHash = hashFamilyId(timing.familyId);
  const turnHash =
    timing.turnId && TURN_ID.test(timing.turnId) ? hashFamilyId(timing.turnId) : null;
  const built = buildEvent(COACH_FIND_SEARCH_TIMING_EVENT, {
    family_hash: familyHash,
    ...(turnHash ? { turn_hash: turnHash } : {}),
    search_village_ms: milliseconds(timing.searchVillageMs),
    ...(timing.toOfferMs === null ? {} : { to_offer_ms: milliseconds(timing.toOfferMs) }),
    early_search_used: timing.earlySearchUsed === true,
    search_wall_fired: timing.searchWallFired === true,
    model: token(timing.model),
    provider: token(timing.provider),
  });
  return {
    event: COACH_FIND_SEARCH_TIMING_EVENT,
    distinctId: familyHash,
    properties: built.properties,
  };
}

let missingKeyLogged = false;

/** Test seam. The missing-key warning is once per process. */
export function resetCoachFindSearchTimingForTests(): void {
  missingKeyLogged = false;
}

/**
 * Sends `coach_find_search_timing`. Awaited only by tests. The parent path uses
 * {@link recordCoachFindSearchTiming}, which does not wait.
 */
export async function deliverCoachFindSearchTiming(timing: CoachFindSearchTiming): Promise<void> {
  const client = productClient();
  if (!client) {
    if (!missingKeyLogged) {
      missingKeyLogged = true;
      console.warn(
        'analytics: NEXT_PUBLIC_POSTHOG_KEY is not set — coach_find_search_timing will not be recorded for the life of this process',
      );
    }
    return;
  }
  const built = coachFindSearchTimingEvent(timing);
  client.capture({
    distinctId: built.distinctId,
    event: built.event,
    properties: built.properties,
  });
  await client.flush();
}

/** Fire-and-forget. Never throws, and never waits on PostHog. */
export function recordCoachFindSearchTiming(timing: CoachFindSearchTiming): void {
  void deliverCoachFindSearchTiming(timing).catch((err: unknown) => {
    console.warn(
      { err: err instanceof Error ? err.name : 'unknown' },
      'analytics: coach_find_search_timing failed',
    );
  });
}

function milliseconds(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value));
}

function token(value: string): string {
  const trimmed = value.trim().slice(0, 80);
  return trimmed === '' ? 'unknown' : trimmed;
}
