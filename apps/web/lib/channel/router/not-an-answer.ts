/**
 * A reply that is not an answer to the question Hale just asked.
 *
 * The calendar reader is shown the current text and the offer, and the skill already
 * says a new request is not a yes. It said yes anyway, at high confidence, and a
 * consequential offer accepts high confidence (resolve.ts). The write then does not
 * read the words. This gate runs before either reader: a link, a question, or a new
 * request is not consent, and the offer stays open for a reply that is.
 */

export type NotAnAnswer = 'link' | 'question' | 'new_request';

const URL = /\bhttps?:\/\/\S+/i;
const QUESTION_MARK = /[?？]/;
const ZH_QUESTION = /[吗麼么呢]\s*$/u;
const NEW_REQUEST =
  /(?:\b(?:can|could|would|will)\s+you\b|\b(?:sign|register|enroll|enrol)\b|\bhelp\s+me\b|帮|帮忙|报名|注册|预约)/iu;

/** Null when the words might still be an answer ("yes", "sounds good", "好的"). */
export function notAnAnswer(text: string): NotAnAnswer | null {
  const body = text.trim();
  if (body.length === 0) return null;
  if (URL.test(body)) return 'link';
  if (QUESTION_MARK.test(body) || ZH_QUESTION.test(body)) return 'question';
  if (NEW_REQUEST.test(body)) return 'new_request';
  return null;
}
