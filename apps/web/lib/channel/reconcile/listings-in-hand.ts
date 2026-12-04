/**
 * A turn that already handed finds, then said the listings could not be pulled.
 * The sentence is a false empty. This is an instruction for a rewrite, not a
 * sentence to send.
 */
export const LISTINGS_IN_HAND =
  'This turn already has finds in hand. Do not say the listings could not be pulled. Hand one of them over.';

/** "I can't pull up this week's listings" while finds are already in hand. */
export function deniesFoundListings(reply: string): boolean {
  const text = reply.replace(/\s+/g, ' ');
  return /\b(?:can(?:not|'t)|could(?:\s+not|n't)|unable to)\b[^.]{0,80}\b(?:pull up|pull|look up|load)\b[^.]{0,40}\b(?:listings?|this week)\b/i.test(
    text,
  );
}
