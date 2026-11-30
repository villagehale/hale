import { redactSpans } from './place-token.js';

/**
 * A payment card's number in free text (VIL-846), read on the same shape as a place or a
 * phone: a digit of any script is the digit, any space is a space, any dash is a hyphen.
 *
 * WHAT IT HOLDS: 13 to 19 digits with at most one space, dot or hyphen between two of them,
 * that a card network issues and whose check digit fits. Both, because one in ten numbers has a
 * check digit that fits by chance, and an order number or a time must stay readable.
 */

const FEWEST_DIGITS = 13;
const MOST_DIGITS = 19;

/** Visa, Mastercard, Amex, Diners, JCB, Discover, UnionPay and Maestro, by first digits and
 * length. */
const ISSUED = new RegExp(
  `^(?:${[
    '4\\d{12}(?:\\d{3}){0,2}',
    '(?:5[1-5]\\d{2}|222[1-9]|22[3-9]\\d|2[3-6]\\d{2}|27[01]\\d|2720)\\d{12}',
    '3[47]\\d{13}',
    '3(?:0[0-59]|[689]\\d)\\d{11,16}',
    '35(?:2[89]|[3-8]\\d)\\d{12,15}',
    '(?:5[06-9]|6\\d)\\d{11,17}',
  ].join('|')})$`,
);

function checkDigitFits(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    const digit = Number(digits[digits.length - 1 - i]);
    const doubled = i % 2 === 1 ? digit * 2 : digit;
    sum += doubled > 9 ? doubled - 9 : doubled;
  }
  return sum % 10 === 0;
}

const DIGITS_APART = /\d(?:[ .-]?\d)*/g;
const DIGIT = /\d/;

/** Each card in a shape. A card starts and ends where a group of digits does, so the group
 * before it (an order number) and the one after it (its security code) are not read into it. */
function* cards(shape: string): Iterable<readonly [start: number, end: number]> {
  for (const run of shape.matchAll(DIGITS_APART)) {
    const at: number[] = [];
    for (let i = 0; i < run[0].length; i += 1) {
      if (DIGIT.test(run[0][i] as string)) at.push(run.index + i);
    }
    const startsGroup = (i: number) => i === 0 || (at[i] as number) - (at[i - 1] as number) > 1;
    const endFrom = (i: number) => (startsGroup(i) ? cardFrom(shape, at, i, startsGroup) : 0);
    for (let first = 0; first < at.length; first += 1) {
      let end = endFrom(first);
      if (end === 0) continue;
      // A phone and the start of a card can pass for one, and the card still goes whole.
      for (let i = first + 1; i < end; i += 1) end = Math.max(end, endFrom(i));
      yield [at[first] as number, (at[end - 1] as number) + 1];
      first = end - 1;
    }
  }
}

/** Where the card that starts at digit `first` ends, longest first. 0: there is none. */
function cardFrom(
  shape: string,
  at: readonly number[],
  first: number,
  startsGroup: (i: number) => boolean,
): number {
  for (let end = Math.min(first + MOST_DIGITS, at.length); end >= first + FEWEST_DIGITS; end -= 1) {
    if (end < at.length && !startsGroup(end)) continue;
    const digits = at
      .slice(first, end)
      .map((i) => shape[i])
      .join('');
    if (ISSUED.test(digits) && checkDigitFits(digits)) return end;
  }
  return 0;
}

/** `text` with every card number replaced by `replacement`. */
export function scrubCardNumbers(text: string, replacement: string): string {
  return redactSpans(text, cards, replacement);
}
