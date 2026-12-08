import { flagValue, isEnabled } from '@hale/flags';
import type { ProactiveSendKind } from '~/lib/channel/outbound-gate';

/**
 * VIL-226 · context-driven cadence. Default off, so today's senders stay
 * exactly as they are until this is armed.
 *
 * `off` — the review reads no family and sends nothing. Sweeps that still send on
 *   their own clock keep doing so until `PROACTIVE_SENDS_PAUSED` is exactly `true`.
 * `shadow` — candidates are queued and the decider's choice is logged; the old path
 *   still sends.
 * `live` — queued kinds wait for the decider, and the decider sends. It arms only
 *   once every class in {@link PROACTIVE_ROUTING} is routed; a requested `live`
 *   while any class is `not_routed` runs as `shadow`, and the review's summary
 *   says so. No mode has a count.
 *
 * Strict equality, no trim: a trailing newline from `vercel env add` must not arm it.
 */

export const PROACTIVE_CADENCE_ENV = 'PROACTIVE_CADENCE';

export type ProactiveCadence = 'off' | 'shadow' | 'live';

/**
 * How each proactive class reaches a phone once `live` is armed.
 *
 * `decider` — its sweep hands the send to the family queue.
 * `immediate` — it sends on its own clock in every mode (brief §1: the registration
 *   ladder and instant spot openings).
 * `not_routed` — its sweep still sends on its own path. It has no count of its own.
 *   Any class here keeps `live` from arming, because live would leave it outside the
 *   decider and the line-health pause.
 *
 * Every kind must be listed, so a new class cannot reach live unclassified.
 */
export const PROACTIVE_ROUTING: Record<ProactiveSendKind, 'decider' | 'immediate' | 'not_routed'> =
  {
    nudge: 'decider',
    registration_sequence: 'immediate',
    village_intro: 'decider',
    followup: 'decider',
    plan_check_in: 'decider',
    activity_followup: 'decider',
    spot_open: 'decider',
    spot_open_instant: 'immediate',
    email_alert: 'decider',
    calendar_alert: 'decider',
    evening_check_in: 'decider',
    mid_activity_ask: 'decider',
    next_day_checkback: 'decider',
    registration_opening: 'decider',
    school_break_ask: 'decider',
    co_parent_departed: 'decider',
    travel_brief: 'decider',
    duty_ask: 'decider',
    // Event-driven, on their own clock: the grant and the execution, not the decider's batch.
    autonomy_armed: 'immediate',
    autonomy_acted: 'immediate',
    // VIL-735 · event-driven as well: the billing notice leg in the drain sends them.
    billing_receipt: 'immediate',
    billing_change: 'immediate',
  };

/** The classes whose sweeps still send on their own, in table order. */
export function unroutedKinds(): ProactiveSendKind[] {
  return (Object.keys(PROACTIVE_ROUTING) as ProactiveSendKind[]).filter(
    (kind) => PROACTIVE_ROUTING[kind] === 'not_routed',
  );
}

/** What the env asks for, before the routing check. */
export function requestedCadence(): ProactiveCadence {
  const value = flagValue('proactive-cadence');
  if (value === 'shadow' || value === 'live') return value;
  return 'off';
}

/** The mode every seam runs in. */
export function proactiveCadence(): ProactiveCadence {
  const requested = requestedCadence();
  if (requested === 'live' && unroutedKinds().length > 0) return 'shadow';
  return requested;
}

/**
 * VIL-701 · credit abort, per-run family cap, mid-run stop, and one #ops page per
 * review. Off unless the env is exactly `true` (no trim): a trailing newline stays off.
 */
export function proactiveReviewGuardsEnabled(): boolean {
  return isEnabled('proactive-review-guards');
}

/**
 * VIL-763 · a proactive text that would mean the same thing as one already sent
 * is not sent. Off unless the env is exactly `true`.
 */
export function proactiveNoRepeatEnabled(): boolean {
  return isEnabled('proactive-no-repeat');
}

/**
 * 2026-12-07 burst · the decider reads each queued line's words and age and may drop the
 * ones that are stale or say the same thing as another, and the writer writes everything
 * still going out, sweep-written lines included, as one short text. Off unless the env
 * is exactly `true`: the decider sees no words, and a sweep-written line in the family's
 * script is sent as that line. Send time drops a past offer and a repeat either way.
 * Lines that fit as one short note, including a group copy, stay one bubble. A stack
 * of calendar openers does not.
 */
export function proactiveBatchWriterEnabled(): boolean {
  return isEnabled('proactive-batch-writer');
}

export const QUEUED_LINE_CONTENT_CLASS_ENV = 'QUEUED_LINE_CONTENT_CLASS_ENABLED';

/**
 * VIL-776 · the hourly review routes each queued line by the content class its sweep
 * stored, so a household line the family group may hear goes to the group. Off unless
 * the env is exactly `true`: every queued line goes 1:1, as before.
 */
export function queuedLineContentClassEnabled(): boolean {
  return isEnabled('queued-line-content-class');
}

/**
 * VIL-701 · per-family daily model-decision cap inside the hourly review. Off unless
 * the env is exactly `true`.
 */
export function familyDecisionCapEnabled(): boolean {
  return isEnabled('proactive-family-decision-cap');
}

/**
 * VIL-705 · refuses every proactive kind, immediate ones included. Replies to an
 * inbound text do not read this. Off unless the env is exactly `true`.
 *
 * Env-only: PostHog can neither pause nor unpause.
 */
export function proactiveSendsPaused(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('proactive-sends-paused', undefined, env);
}
