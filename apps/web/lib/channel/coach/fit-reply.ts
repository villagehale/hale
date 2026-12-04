import { ageInMonths, namesAny } from '@hale/types';
import { hasLinkShape } from '~/lib/format/link-shape';
import type { ReplyChild } from './reply';

/**
 * A pick that does not fit every child the parent asked about, said as if it did,
 * and a week that ends on "nothing is on" with no next step. Both are instructions
 * for a rewrite. Neither is a sentence to send.
 */
export const AGE_FIT_VIOLATION =
  'A pick in the reply does not fit every child they asked about, and the reply does not say which child it leaves out. Say which child it does not fit, or hand over something that fits all of them.';

export const EMPTY_WEEK_VIOLATION =
  'The reply stops at nothing being on this week. Say that, then one real next step in your own words: when the next one starts, a drop-in they can walk into, or that you will keep an eye out for an opening.';

const AGE_BAND = /\bages?\s+(\d{1,2})\s*(?:–|—|-|to)\s*(\d{1,2})\b/i;
const GAP =
  /\b(?:does not fit|doesn't fit|do not fit|don't fit|not for|too young|too old|leaves out|left out|won't work for|will not work for|outside)\b/i;

/** Years in "ages 2 to 4" are whole years. A child fits through the last year named. */
function outsideBand(ageMonths: number, minYears: number, maxYears: number): boolean {
  return ageMonths < minYears * 12 || ageMonths >= (maxYears + 1) * 12;
}

function identifies(reply: string, child: { name: string | null; ageMonths: number }): boolean {
  if (!GAP.test(reply)) return false;
  const name = child.name?.trim();
  if (name && namesAny(reply, [name])) return true;
  const years = Math.floor(child.ageMonths / 12);
  if (years < 1) return /\b(?:infant|baby|under one|under 1)\b/i.test(reply);
  const text = reply.toLowerCase();
  const n = String(years);
  return (
    text.includes(`${n}-year`) ||
    text.includes(`${n} year`) ||
    text.includes(`${n}-yr`) ||
    text.includes(`${n} yr`)
  );
}

/** The reply offers an age band that leaves a child out and does not say so. */
export function ageFitViolation(
  reply: string,
  children: readonly { name: string | null; ageMonths: number }[],
): string | null {
  const band = AGE_BAND.exec(reply);
  if (!band) return null;
  const minYears = Number(band[1]);
  const maxYears = Number(band[2]);
  if (maxYears < minYears) return null;
  const leftOut = children.filter((child) => outsideBand(child.ageMonths, minYears, maxYears));
  if (leftOut.length === 0) return null;
  if (leftOut.every((child) => identifies(reply, child))) return null;
  return AGE_FIT_VIOLATION;
}

/**
 * One sentence that nothing is on this week, with no page and no next step.
 * A second sentence, a page, or a later time is already a next step.
 */
export function emptyWeekViolation(reply: string): string | null {
  const text = reply.replace(/\s+/g, ' ').trim();
  if (!/\bnothing\b/i.test(text)) return null;
  const aboutThisWeek =
    /\b(?:this week|swim-wise)\b/i.test(text) || /\bnothing\b[^.]{0,40}\bstarts\b/i.test(text);
  if (!aboutThisWeek) return null;
  if (hasLinkShape(text)) return null;
  if (/\b(?:besides|except|other than)\b/i.test(text)) return null;
  if (/\b\d{1,2}:\d{2}\b/.test(text)) return null;
  const sentences = text.split(/(?<=[.!?])\s+/).filter((sentence) => sentence.length > 0);
  if (sentences.length >= 2) return null;
  if (
    /\b(?:next week|drop-?in|keep an eye|opening|i'll|i will|let me|watch for|starts in)\b/i.test(
      text,
    )
  ) {
    return null;
  }
  return EMPTY_WEEK_VIOLATION;
}

export function replyFitViolations(input: {
  reply: string;
  children: readonly ReplyChild[];
  now: Date;
}): string[] {
  const aged = input.children.map((child) => ({
    name: child.name,
    ageMonths: ageInMonths(child.dateOfBirth, input.now),
  }));
  return [ageFitViolation(input.reply, aged), emptyWeekViolation(input.reply)].filter(
    (violation): violation is string => violation !== null,
  );
}
