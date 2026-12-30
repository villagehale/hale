import type { ReadClaim } from '~/lib/channel/reconcile/claim-reader';
import type { Segment } from '~/lib/channel/reconcile/sentences';
import { scriptedClaimReader } from '~/lib/testing/claim-reader';

/**
 * Mechanics stub for the claim-kind read (rule #8). What the model actually reads is
 * the claim-read eval. This fixture returns the kinds the unit tests hand it, keyed
 * by the real claim shapes those tests send.
 */
export function claimsForTestSegments(segments: readonly Segment[]): ReadClaim[] {
  return segments.flatMap((segment) => claimsForTestSentence(segment.index, segment.text));
}

function claimsForTestSentence(segment: number, text: string): ReadClaim[] {
  const claims: ReadClaim[] = [];
  const add = (kind: ReadClaim['kind']) => {
    claims.push({ segment, kind, row: 'none' });
  };
  const said = text.replaceAll('’', "'");

  if (
    said.includes("I'll text you back") ||
    said.includes("I'm looking") ||
    said.includes("I'm still looking") ||
    said.includes("I'll keep looking") ||
    said.includes("I'll come back") ||
    said.includes("I'll text you what I find") ||
    said.includes("I'll keep digging") ||
    said.includes("I'm checking details") ||
    said.includes("I'll text you the good ones")
  ) {
    add('activity_followup');
  }
  if (
    said.includes("I'll stop") ||
    said.includes("I'll cut the one sec") ||
    said.includes('one-sec messages')
  ) {
    add('self_referential');
  }
  if (
    said.includes("I'll send an invite") ||
    said.includes("I'll send them an invite") ||
    said.includes("I'll invite them")
  ) {
    add('co_parent_invite');
  }

  const seasonWatch =
    said.includes("I'm watching that morning") ||
    said.includes('watching Markham fall registration') ||
    said.includes('watching sign-ups') ||
    said.includes('registration opens') ||
    said.includes("I'll text you before");
  const classWatch =
    said.includes("I'm watching that class") ||
    said.includes("I'm watching that page") ||
    said.includes('watching the waitlist') ||
    said.includes('Saturday morning swim page') ||
    said.includes('summer camp page') ||
    said.includes('fall soccer class') ||
    said.includes('a seat opens') ||
    said.includes('a space opens') ||
    said.includes('when it opens up') ||
    said.includes('when a spot opens');
  if (seasonWatch) {
    add('registration_watch');
  } else if (classWatch) {
    add('spot_watch');
  }

  if (
    said.includes('is booked') ||
    said.includes('on your calendar') ||
    said.includes("I've added")
  ) {
    add('scheduled_event');
  }
  return claims;
}

export const scriptedClaimKindReader = scriptedClaimReader(claimsForTestSegments);
