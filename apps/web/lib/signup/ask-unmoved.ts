/**
 * A Yes that did not move a sign-up ask. The coach may answer, and must not
 * say the registration is being filled. The check is on Hale's own outgoing
 * text (REVIEW.md): a question may still ask, and a statement that the fill
 * has started may not.
 */

const START_CLAIM =
  /\bI(?:'ll| will)\s+(?:get\b[\s\S]{0,80}?\bfilled in|fill(?:\s+(?:it|this|that))?\s+in|sign\b[\s\S]{0,40}?\bup|start\b[\s\S]{0,40}?\b(?:sign-?up|registration))\b/i;

function sentencesOf(reply: string): string[] {
  return reply
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== '');
}

/** One statement that a sign-up is under way. A question is still an ask. */
function sentenceClaimsStart(sentence: string): boolean {
  if (sentence.includes('?')) return false;
  return START_CLAIM.test(sentence);
}

/**
 * Hale's reply states that a sign-up is under way. A question in the same reply
 * does not hide that statement.
 */
export function claimsSignupStarted(reply: string): boolean {
  return sentencesOf(reply).some(sentenceClaimsStart);
}

/** Drop the sentences that claim a start. A question stays. */
export function withoutSignupStartClaims(reply: string): string {
  return sentencesOf(reply)
    .filter((sentence) => !sentenceClaimsStart(sentence))
    .join(' ')
    .trim();
}

export const SIGNUP_ASK_UNMOVED_REJECTION =
  'signup ask unmoved: this reply says a sign-up started, and the parent has not approved one';
