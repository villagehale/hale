import type { ReadClaim, ReadClaimKind } from './claim-reader';
import type { Segment } from './sentences';

/**
 * VIL-293 / VIL-977 · THE RECONCILIATION PRIMITIVE, half one — what did this message CLAIM?
 *
 * THE INVARIANT: a sentence that asserts Hale has a row must be reconcilable against
 * that row before it reaches a transport. The other half (reconcile.ts) does the
 * reconciling. This half maps the claim reader's structured output onto that span.
 * The model decides the kind. Code does not read the sentence for meaning.
 *
 * FIVE CLAIM FAMILIES were the original taxonomy (see {@link ClaimKind}). The reader
 * now names ten. A kind the reader returns is the kind code acts on.
 *
 * WHAT IT COST TO NOT HAVE THIS (the 2026-08-21/22 audit):
 *   · "I'm watching that morning and I'll text you before it goes live" — nothing was
 *     watching. The registration ladder is a sweep; a coach turn cannot arm it, and no
 *     row existed to say the parent had been told otherwise.
 *   · "I'm checking details on 5 finds nearby - I'll text you the good ones" — the
 *     promise tool was never called, so the 24h sweep could not select the family.
 *   · "I'll cut the one sec messages and just answer" — a promise about Hale's own
 *     wiring, which no ledger can hold and no code path can keep.
 *   · "your well-baby visit is booked" — with nothing on the family's calendar.
 */

/**
 * The kinds a message can claim. The reader is the source of the kind; this union is
 * the reader's {@link ReadClaimKind}, so a mapped claim keeps the kind the model named.
 */
export type ClaimKind = ReadClaimKind;

export interface StateClaim {
  /**
   * The sentence exactly as it appears in the body. It is the SPAN, not a paraphrase,
   * because a lane that cannot re-ask has one honest move left: drop the sentence and
   * send what survives. That only works if the string can be found again.
   */
  sentence: string;
  kind: ClaimKind;
  /**
   * The claim's content words, lowercased — what a `scheduled_event` is matched on.
   * Empty for the promise families, which are matched by KIND against the ledger and
   * never by their words.
   */
  words: readonly string[];
}

/** Words that carry no subject — dropped before a `scheduled_event` is matched against
 * what is actually on the family's calendar. Tokenisation of a span the reader already
 * named, not a reading of what the sentence claims. */
const EMPTY_WORDS = new Set([
  'your',
  'their',
  'this',
  'that',
  'with',
  'from',
  'have',
  'been',
  'there',
  'here',
  'they',
  'them',
  'into',
  'just',
  'still',
  'next',
  'last',
  'week',
  'weeks',
  'today',
  'tomorrow',
  'booked',
  'scheduled',
  'confirmed',
  'calendar',
  'added',
  'already',
  'going',
  'about',
  'what',
  'when',
  'over',
  'well',
  'good',
  'ones',
]);

export function contentWords(sentence: string): string[] {
  return [
    ...new Set(
      sentence
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(' ')
        .filter((word) => word.length >= 4 && !EMPTY_WORDS.has(word)),
    ),
  ];
}

/**
 * Whether this turn was handed a registration window or an opening date.
 * Kept so callers that still pass the flag type-check; the reader decides the kind
 * from the sentences themselves, and this flag is not a second classifier.
 */
export interface StateClaimContext {
  registrationDateHanded?: boolean;
}

/** A successful claim read, as {@link stateClaimsFromRead} needs it. */
export interface ClaimReadSpans {
  segments: readonly Segment[];
  claims: readonly ReadClaim[];
}

/**
 * Map a successful claim read onto the spans reconcile and the send lanes already use.
 *
 * The model named the kind and the sentence index. Code copies the segment text as the
 * span. An index the reader accepted is in range; a missing segment is a caller bug.
 */
export function stateClaimsFromRead(read: ClaimReadSpans): StateClaim[] {
  return read.claims.map((claim) => {
    const segment = read.segments[claim.segment];
    if (!segment) {
      throw new RangeError('claim map: a claim cites a segment that does not exist');
    }
    return {
      sentence: segment.text,
      kind: claim.kind,
      words: claim.kind === 'scheduled_event' ? contentWords(segment.text) : [],
    };
  });
}

/**
 * The claims that are false whatever the database says — the half of the primitive that
 * needs no query and therefore runs at the seams that have no database handle.
 *
 * ONE READER with the full reconcile (reconcile.ts routes the same kind to the same
 * refusal), so a choke point and a coach turn cannot disagree about whether a sentence
 * is sendable.
 */
export function claimsNoLedgerCanBack(claims: readonly StateClaim[]): StateClaim[] {
  // `co_parent_invite` is in this set on purpose. The SMS invite path says it
  // sent only after the SMS door accepts, and that ack does not match this claim.
  // A model sentence ("I'll send an invite", "I'll invite them") has no row
  // that makes it true, on Linq or anywhere else. The dispatch choke has no
  // database, so this is the gate that keeps the sentence off every template.
  return claims.filter(
    (claim) => claim.kind === 'self_referential' || claim.kind === 'co_parent_invite',
  );
}
