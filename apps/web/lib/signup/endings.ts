/**
 * VIL-874. Every non-registered ending of an auto-registration has someone to tell.
 * The parent hears it from a writer. When that text cannot be written or sent, #ops
 * is paged and nothing is sent. No ending here is silence.
 */

export const SIGNUP_ENDING_IDS = [
  'reached_checkout',
  'payment_not_approved',
  'charge_mismatch',
  'charge_unverified',
  'unknown_charge',
  'rush',
  'waitlist',
  'sold_out',
  'needs_login',
  'needs_human',
  'connector_failed',
  'spend_reserve_reached',
  'error',
  'killed_sweep',
  'take_back_after_submit',
] as const;

export type SignupEndingId = (typeof SIGNUP_ENDING_IDS)[number];

export type SignupEndingLane = 'one_shot' | 'plan';

export interface ParentEnding {
  id: SignupEndingId;
  tell: 'parent';
  writer: 'signup-outcome-reply' | 'plan-reply';
  audience: 'direct_or_group' | 'approving_parent';
}

/** The text could not be written or sent. Nothing goes to the parent. #ops is paged. */
export interface UnheardEnding {
  tell: 'ops';
  page: 'registration_text_unwritten' | 'registration_notice_failed';
}

export function endingFor(id: SignupEndingId, lane: SignupEndingLane): ParentEnding {
  return {
    id,
    tell: 'parent',
    writer: lane === 'plan' ? 'plan-reply' : 'signup-outcome-reply',
    audience: lane === 'plan' ? 'approving_parent' : 'direct_or_group',
  };
}

export function unheardEnding(lane: SignupEndingLane): UnheardEnding {
  return {
    tell: 'ops',
    page: lane === 'plan' ? 'registration_notice_failed' : 'registration_text_unwritten',
  };
}
