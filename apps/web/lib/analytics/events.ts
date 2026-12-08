/**
 * The product-analytics event catalog and its privacy gate (hard rule #1).
 *
 * Hale handles children's data, so analytics MUST never carry PII or any
 * child/teen content. Events are restricted to the key-loop steps below and
 * their properties to coarse, non-identifying primitives (booleans, counts,
 * enum-like kinds). `buildEvent` is the single chokepoint every capture call
 * goes through: it drops any property whose key looks identifying or whose value
 * is a non-primitive, so an accidental `{ name }` or `{ message }` can never
 * leave the client. Pure + exported so the redaction is unit-tested.
 */

/**
 * RETIRED with the F14 pivot, and deleted rather than kept as dead names: nothing in
 * apps/web fired them, so there was no call site to protect and no way to reuse one by
 * accident. Their historical rows survive in PostHog, which is where that data lives.
 *
 *   sign_up, preview_submitted  — the pre-pivot marketing funnel; the site owns its own
 *                                 catalog now (apps/site/lib/analytics/events.ts).
 *   waitlist_signup             — same, and the app never had a waitlist form.
 *   party_invite_created        — never a capture; the string is an audit actionTaken
 *                                 (lib/party/store.ts) and stays there.
 *
 * Everything from `first_activity_added` through `plan_upgrade_started` was on the same
 * retirement list and STAYED in the catalog: the app is the receipts room (D4/D20),
 * and /plan, /settings, and /family still render. /village and /coach do not. An event
 * name that a live surface still captures is instrumentation, not debris.
 */
export type AnalyticsEvent =
  | 'signup_completed'
  // Web phone-code door (apps/web /sign-in). Never a phone number, never a code.
  // login_failed.reason is a closed category the UI already knows
  // (rate_limited / invalid_request / connection_error / code_rejected / expired)
  // — never no_claimable_account / not_a_parent, which would be an account oracle.
  | 'login_phone_submitted'
  | 'login_code_sent'
  | 'login_code_verified'
  | 'login_failed'
  | 'signup_started'
  | 'first_activity_added'
  | 'first_ask'
  | 'first_invite'
  | 'add_to_week'
  | 'endorse'
  | 'share'
  | 'ask_hale'
  | 'village_save'
  | 'plan_notify_requested'
  | 'plan_upgrade_started'
  // F11 · reminders (VIL-223 · D1): one reminder message (a T-1h ping or a batched
  // T-24h evening) enqueued to a parent. Coarse props only (offset enum + event count).
  | 'reminder_sent'
  // F11 · X1 loop metrics (VIL-227): the taxonomy at the A2 dispatch seam. One
  // channel_messages ledger row emits exactly one of the two below — 'sent' maps to
  // loop_message_sent, every other terminal status (failed + each suppression
  // reason) maps to loop_message_failed with `reason` carrying the ledger status.
  | 'loop_message_sent'
  | 'loop_message_failed'
  // The UNDO primitive (reverse-calendar.ts) reversing an executed placement.
  | 'loop_undo'
  // A loop-category CASL email unsubscribe landing (app/unsubscribe/page.tsx).
  | 'loop_stop'
  // F14 · M10 the viral loop (VIL-245). Two coarse steps: a guest answers a host's
  // invite without an account, and a guest follows the one soft line to Hale. Keyed on
  // the INVITE, never on a guest — a party guest is a non-user who agreed to tell a
  // host they were coming, not a person Hale identifies.
  | 'rsvp_submitted'
  | 'rsvp_guest_cta'
  // F14 · the messaging-first funnel's two ends (M2 · lib/channel/intake/machine.ts).
  // A parent who texts the number is greeted (`intake_started`) and, some texts later,
  // has a family (`intake_completed`) — the pair that says whether the ONE way into
  // this product actually works, now that the web wizard is deleted.
  //
  // Both are keyed on the INTAKE SESSION id: a random row id minted before there is an
  // account, so the two steps join into a funnel without a phone number, a name, or a
  // hash of either ever reaching PostHog (hard rule #1). `source_code` on the completed
  // step is the acquisition tag the marketing site set; it is ABSENT when nobody handed
  // out a card, which is its own bucket rather than a code that means "none".
  | 'intake_started'
  | 'intake_completed'
  // Launch product analytics (POSTHOG_PRODUCT_EVENTS_ENABLED). Keyed on the HMAC of
  // the family id (POSTHOG_ID_SALT). Never a phone, a name, or message text.
  | 'message_inbound'
  | 'message_outbound'
  | 'task_completed'
  | 'group_chat_created'
  | 'group_chat_member_added'
  | 'onboarding_step'
  | 'onboarding_completed'
  | 'family_signed_up'
  // Launch error events (POSTHOG_ERROR_TRACKING_ENABLED). Same hashing. Closed
  // enum properties only — $exception rides beside them via captureSafeException.
  | 'send_failed'
  | 'message_unanswered'
  | 'turn_failed'
  | 'registration_run_failed'
  // The inbound canary's failures and deferrals. Not an error-tracking event:
  // a canary must not open a Prod $exception. The probe still needs a signal.
  | 'canary_health'
  // The quiet failures — one per seam that can break without anybody being told. Their
  // payloads are assembled by `captureAgentError` from a closed union, never by a call
  // site, so a lane, an enum-valued class and a hashed family id are the only things
  // that can ride on them (lib/analytics/server-capture.ts).
  | 'agent_turn_failed'
  | 'agent_send_failed'
  | 'agent_relay_refused'
  | 'agent_reply_trimmed'
  | 'agent_commitment_failed'
  // A sentence Hale wrote and was not allowed to send: it claimed a row that does not
  // exist and could not be made to (lib/channel/reconcile). The class is the refusal
  // reason, so the rate says WHICH claim the model keeps inventing.
  | 'agent_claim_refused'
  // VIL-581 · the claim reader in shadow: one per read, comparing it with the regex
  // gate's decision on the same body. Lane, outcome and verdict enums, counts and the
  // hashed family only (lib/channel/reconcile/claim-shadow.ts).
  | 'agent_claim_shadow'
  // VIL-581 · the claim reader could not finish a read, so the send was not decided
  // from that body. Class is the named failure (unreachable, no_time_zone, …);
  // hashed family only (lib/analytics/server-capture.ts, lane `claim_read`).
  | 'agent_claim_read_failed'
  // A drain handler threw (lib/cron/drain.ts). Class is the cause token
  // (`pg_23505`, `query_timeout`). Hashed family when the job carried one.
  | 'agent_drain_failed'
  // A proactive decision or send failed (lib/channel/proactive). Class is the
  // cause token or `send_failed` / `send_late`. Hashed family when one is known.
  | 'agent_proactive_failed'
  // One per coach `search_village` (lib/channel/coach/find-search-timing.ts).
  // Query this name for p50/p90 of `search_village_ms` and `to_offer_ms`.
  // Hashed family and turn, durations, and the model route. No parent copy.
  | 'coach_find_search_timing'
  // An inbound webhook that threw before it could answer — a parent experiences that
  // as silence (VIL-331). Carries the route and the error class only, and is fired
  // from a leg that never touches the database, because the failure it exists to
  // report is usually the database being gone (lib/channel/webhook-alert.ts).
  | 'webhook_route_failed'
  // One per authentic inbound message, whatever became of it — the counter that makes
  // the SILENCE outcomes (rate_limited, unknown_sender, not_a_parent, ignored,
  // malformed…) visible as rates, so an operator can tell "nobody texts us" from "we
  // refuse everyone" (2026-09-03 audit; rule #11). Carries the door, the outcome
  // enum and a drop's closed `reason` only, assembled by `captureInboundRouted` — never a
  // sender, an id, or a word of the message.
  | 'inbound_routed'
  // PostHog SMS funnel (2026-10 ticket). All keyed on the intake session id before a
  // family exists, or the hashed family id after — never a phone number.
  // The first inbound a number ever sends Hale, with the acquisition code it carried.
  | 'first_text_received'
  // The first plan/loop message delivered after intake completed.
  | 'family_activated'
  // An inbound that answers a Hale message within 48h.
  | 'parent_replied'
  // One Sunday digest delivered.
  | 'weekly_digest_sent'
  // A message the model could not write, so nothing was sent (no fixed fallback copy).
  | 'compose_deferred'
  // Portal (apps/web) surface events. Property: `surface` only.
  | 'portal_gmail_connected'
  | 'portal_calendar_connected'
  | 'portal_export_requested'
  | 'portal_delete_requested'
  | 'portal_family_edited'
  | 'portal_passport_viewed'
  // Stripe checkout.session.completed, hashed family id, UTMs/gclid/fbclid only.
  | 'purchase'
  // VIL-871 · one per authorized-signup run, from the rows the run wrote (SIGNUP_RUN_RECORD_ENABLED,
  // lib/signup/run-record.ts). Hashed family id; lane, host, city and closed codes only.
  | 'signup_run_finished'
  // The web funnel's checkout steps (FUNNEL_ATTRIBUTION_ENABLED, lib/analytics/funnel.ts).
  // Hashed family id; plan, period and the first-touch attribution keys only.
  // checkout_completed is the same act as `purchase`; the funnel reads this one.
  | 'checkout_started'
  | 'checkout_completed';

/** A coarse, non-identifying property value. No objects, no arrays — only primitives. */
export type EventProperty = string | number | boolean;
export type EventProperties = Record<string, EventProperty>;

/**
 * Property-key fragments that signal personal or child/teen data. A property
 * whose key contains any of these is dropped before the event is sent — defence
 * in depth behind the typed call sites, so a future careless caller still can't
 * leak PII.
 */
const ATTRIBUTION_PROPERTY_KEYS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'gclid',
  'fbclid',
  'msclkid',
  'source_code',
]);

const FORBIDDEN_KEY_FRAGMENTS = [
  'name',
  'email',
  'phone',
  'address',
  'dob',
  'birth',
  'child',
  'teen',
  'message',
  'content',
  'body',
  'text',
  'question',
  'answer',
  'note',
  'location',
  'lat',
  'lng',
  'postal',
  'ip',
  'token',
] as const;

function isForbiddenKey(key: string): boolean {
  const lower = key.toLowerCase();
  return FORBIDDEN_KEY_FRAGMENTS.some((fragment) => lower.includes(fragment));
}

function isCoarseValue(value: unknown): value is EventProperty {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

export interface BuiltEvent {
  event: AnalyticsEvent;
  properties: EventProperties;
}

/**
 * Build a sanitized event: keep only coarse primitive properties whose key is
 * not identifying. Anything else is silently dropped — the event still fires
 * (we want the count), just without the offending property.
 */
export function buildEvent(
  event: AnalyticsEvent,
  properties: Record<string, unknown> = {},
): BuiltEvent {
  const safe: EventProperties = {};
  for (const [key, value] of Object.entries(properties)) {
    if (!ATTRIBUTION_PROPERTY_KEYS.has(key) && isForbiddenKey(key)) continue;
    if (!isCoarseValue(value)) continue;
    safe[key] = value;
  }
  return { event, properties: safe };
}
