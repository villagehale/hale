import { inShape, scrubCardNumbers } from '@hale/types';

/** No longer than the shortest card, so a value a schema takes is never made too long by it. */
export const CARD_MARK = '[card number]';

/**
 * As later code reads a value: the page-words cleaner collapses spaces and controls, and a
 * URL's escapes are the characters they stand for. Either can join digits that stood apart.
 */
function asReadLater(text: string): string {
  return inShape(text)
    .replace(/%(0[9ad]|2[0de]|3\d)/gi, (_, hex: string) => String.fromCharCode(Number(`0x${hex}`)))
    .replace(/[\p{Cc}\s+]+/gu, ' ');
}

function textWithoutCards(text: string): string {
  const left = scrubCardNumbers(text, CARD_MARK);
  const later = asReadLater(left);
  return scrubCardNumbers(later, '') === later ? left : CARD_MARK;
}

/** A number too large to be exact has lost digits, so its check digit tells nothing. */
function cardAsNumber(value: number): boolean {
  return (
    Number.isInteger(value) &&
    (!Number.isSafeInteger(value) || scrubCardNumbers(String(value), '') === '')
  );
}

/**
 * VIL-825 · a Browser Use answer with every card number replaced by {@link CARD_MARK}. A JSON
 * number goes too: the mark is not a number, so the schema refuses the field. Null would pass
 * as "no amount".
 */
export function withoutCardNumbers(value: unknown): unknown {
  if (typeof value === 'string') return textWithoutCards(value);
  if (typeof value === 'number') return cardAsNumber(value) ? CARD_MARK : value;
  if (Array.isArray(value)) return value.map(withoutCardNumbers);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, withoutCardNumbers(item)]),
  );
}
