/**
 * A reply that cannot be an answer to the calendar offer Hale just asked.
 *
 * Whether the words are a new request is the calendar reader's decision, in whatever
 * language they are in. This check is only the shape of the text: a link, or a
 * question mark. "yes please sign him up" and "帮我报名" are still answers when the
 * reader says so.
 */

import { hasLinkShape } from '~/lib/format/link-shape';

export type NotAnAnswer = 'link' | 'question';

const QUESTION_MARK = /[?？]/;

/** Null when the words might still be an answer ("yes", "sounds good", "好的"). */
export function notAnAnswer(text: string): NotAnAnswer | null {
  const body = text.trim();
  if (body.length === 0) return null;
  if (hasLinkShape(body)) return 'link';
  if (QUESTION_MARK.test(body)) return 'question';
  return null;
}
