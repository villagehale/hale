/**
 * VIL-777 · what became of one authentic inbound, in the only vocabulary the counter
 * (`inbound_routed`) and the route log may use. A text that went nowhere is one of two
 * shapes, and neither can lose its reason: a named drop IS its reason, and `ignored`
 * exists only as a pair with one. Enums only: never a sender, an id, a chat or a word.
 */

/** A drop whose name already says why. The counter repeats it as the reason. */
export const NAMED_DROPS = [
  'malformed',
  'invalid_number',
  'rate_limited',
  'duplicate',
  'not_a_parent',
  'opt_out_held',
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
  'no_channel_owner',
  'no_open_conversation',
  'group_turn_during_intake',
  'opted_out',
  'opt_out_unread',
  'opt_out_hold_unwritten',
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

/** What a counter is handed: `ignored` never travels without its reason. */
export type Counted<Named extends string> =
  | [outcome: Exclude<Named, 'ignored'>]
  | [outcome: 'ignored', reason: IgnoreReason];

/** A group turn's own `count`, with the reason an `ignored` one is filed under. */
export function countedFor<Named extends string>(
  count: Named,
  reason: IgnoreReason,
): Counted<Named> {
  return count === 'ignored' ? ['ignored', reason] : [count as Exclude<Named, 'ignored'>];
}

export function countedInbound<Named extends string>(
  outcome: Named | IgnoredInbound,
): Counted<Named | 'ignored'> {
  return typeof outcome === 'string'
    ? [outcome as Exclude<Named, 'ignored'>]
    : [outcome.outcome, outcome.reason];
}

/** The one word the HTTP body carries. */
export function inboundOutcomeName<Named extends string>(
  outcome: Named | IgnoredInbound,
): Named | 'ignored' {
  return typeof outcome === 'string' ? outcome : outcome.outcome;
}

/** The same outcome for a log line, with its reason when it has one. */
export function loggedInbound(outcome: string | IgnoredInbound): {
  outcome: string;
  reason?: IgnoreReason;
} {
  return typeof outcome === 'string' ? { outcome } : { ...outcome };
}

export function dropReason(...counted: Counted<string>): IgnoreReason | null {
  if (counted[0] === 'ignored') return counted[1] ?? null;
  return NAMED_DROPS.find((name) => name === counted[0]) ?? null;
}

/** A sender the phone door cannot key on. An address is an Apple ID, which Linq delivers
 * as the handle; everything else is not a number Hale can text. */
export function senderNotAPhone(handle: string): 'email_handle' | 'invalid_number' {
  return handle.includes('@') ? 'email_handle' : 'invalid_number';
}
