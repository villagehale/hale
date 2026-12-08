/**
 * VIL-777 · what became of one authentic inbound, in the only vocabulary the counter
 * (`inbound_routed`) and the route log may use. A text that went nowhere is one of two
 * shapes, and neither can lose its reason: a named drop IS its reason, and `ignored`
 * exists only as a pair with one. Enums only: never a sender, an id, a chat or a word.
 */

import type { InboundRouteOutcome, NamedInboundOutcome } from './inbound-route';

/** A drop whose name already says why. The counter repeats it as the reason. */
export const NAMED_DROPS = [
  'malformed',
  'invalid_number',
  'rate_limited',
  'duplicate',
  'not_a_parent',
  'email_handle_unsent',
  'email_handle_running',
  'intake_running',
  'opt_out_reread',
  'location_stopped',
  'location_ignored',
  'location_handle_not_phone',
  'location_not_waiting',
  'location_unread',
] as const;
export type NamedDrop = (typeof NAMED_DROPS)[number];

/** The closed set an `ignored` inbound takes its reason from. */
export const IGNORE_REASONS = [
  ...NAMED_DROPS,
  // the 1:1 door and the intake machine
  'email_handle',
  'email_handle_chat_unknown',
  'email_handle_known_chat',
  'no_channel_owner',
  'no_open_conversation',
  'group_turn_during_intake',
  'opted_out',
  // The quiet-group guard only. A failed 1:1 read is handed to the coach (VIL-931).
  'opt_out_unread',
  'group_trigger_unwritten',
  'calendar_reply_unsent',
  // Hale's own outgoing copies, and what Linq sends that is not a text
  'self_echo',
  'own_signal',
  'unhandled_event',
  'typing_indicator',
  'reaction',
  'poll_vote',
  'participant_change',
  'chat_created',
  'chat_background',
  'line_status_not_ours',
  'poll_option_unknown',
  'poll_sender_unknown',
  'poll_vote_not_taken',
  // the group door
  'group_opt_out',
  'group_unknown_sender',
  'group_mixed_family',
  'group_unclaimed',
  'group_claim_refused',
  'group_turn_reader_off',
  'group_turn_unread',
  'group_not_addressed',
  'group_duty_statement',
  'group_coach_refused',
  'group_shared_quiet',
  'group_roster_quiet',
  'group_coparent_quiet',
  'group_experience_quiet',
  'group_plan_quiet',
  'group_seat_needs_own_reply',
] as const;
export type IgnoreReason = (typeof IGNORE_REASONS)[number];

export interface IgnoredInbound {
  outcome: 'ignored';
  reason: IgnoreReason;
}

export function ignoredFor(reason: IgnoreReason): IgnoredInbound {
  return { outcome: 'ignored', reason };
}

/** A resend the intake machine dropped. Linq still gets `intake`, as it did for the first
 * delivery; the counter and the log say `duplicate`. */
export const INTAKE_RESEND = { outcome: 'intake', countedAs: 'duplicate' } as const;

/** Linq retries a 503. These outcomes are that ask: the turn is still owed, or another
 * delivery of it is still inside its lease. A finished turn is not in this set. */
const LINQ_REDELIVERS = new Set<string>([
  'email_handle_unsent',
  'email_handle_running',
  'intake_running',
  'opt_out_reread',
  'group_reminder_retry',
]);

export function linqRedelivers(outcome: InboundRouteOutcome | string): boolean {
  const name = typeof outcome === 'string' ? outcome : outcome.outcome;
  return LINQ_REDELIVERS.has(name);
}

/** What a counter is handed: `ignored` never travels without its reason. */
export type CountedInbound =
  | [outcome: NamedInboundOutcome]
  | [outcome: 'ignored', reason: IgnoreReason];

/** A group turn's own `count`, with the reason an `ignored` one is filed under. */
export function countedFor(
  count: NamedInboundOutcome | 'ignored',
  reason: IgnoreReason,
): CountedInbound {
  return count === 'ignored' ? ['ignored', reason] : [count];
}

export function countedInbound(outcome: InboundRouteOutcome): CountedInbound {
  if (typeof outcome === 'string') return [outcome];
  return outcome.outcome === 'ignored' ? ['ignored', outcome.reason] : [outcome.countedAs];
}

/** The one word the HTTP body carries. */
export function inboundOutcomeName(outcome: InboundRouteOutcome): NamedInboundOutcome | 'ignored' {
  return typeof outcome === 'string' ? outcome : outcome.outcome;
}

/** Why a counted inbound was dropped, or null when it was not. The types allow only the
 * closed set; anything else a caller forces through is a word, never content or nothing. */
export function dropReason(...counted: CountedInbound): IgnoreReason | 'unclassified' | null {
  const [outcome, reason] = counted;
  if (outcome !== 'ignored') return NAMED_DROPS.find((name) => name === outcome) ?? null;
  return IGNORE_REASONS.find((word) => word === reason) ?? 'unclassified';
}

/** A sender the phone door cannot key on. An address is an Apple ID, which Linq delivers
 * as the handle; everything else is not a number Hale can text. */
export function senderNotAPhone(handle: string): 'email_handle' | 'invalid_number' {
  return handle.includes('@') ? 'email_handle' : 'invalid_number';
}
