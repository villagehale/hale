import { acceptCalendarDate } from '~/lib/channel/intake/calendar-date';

/**
 * A full birth date a parent volunteered, in their own words.
 *
 * This is not a language detector. It recognizes a date next to a birth word, in the
 * forms parents actually type, and it stores nothing unless the child's name is in
 * the same text. A class date, a link, or "Leo is 6" has no date to store.
 */

const BIRTH_CUE =
  /(?:\bborn\b|\bbirthday\b|\bbirth\s*date\b|\bdate\s+of\s+birth\b|\bd\.?o\.?b\.?\b|出生|生日|(?<![A-Za-z])n(?:ée|ee|é)(?![A-Za-z])|(?<![A-Za-z])naissance(?![A-Za-z]))/i;

const ISO_DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
const CJK_YMD = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g;
const CJK_MDY = /(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(\d{4})\s*年/g;
const NAMED_MDY = /\b([A-Za-zÀ-ÿ.]+)\s+(\d{1,2})(?:st|nd|rd|th)?\b,?\s*(\d{4})\b/gi;
const NAMED_DMY = /\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-zÀ-ÿ.]+)\s+(\d{4})\b/gi;

const MONTHS = new Map<string, number>();

function monthNumber(word: string): number | null {
  const key = word.toLowerCase().replace(/\.$/, '');
  if (MONTHS.size === 0) {
    for (let month = 1; month <= 12; month += 1) {
      const at = new Date(Date.UTC(2024, month - 1, 15));
      for (const locale of ['en', 'fr']) {
        for (const style of ['long', 'short'] as const) {
          const name = new Intl.DateTimeFormat(locale, { month: style, timeZone: 'UTC' })
            .format(at)
            .toLowerCase()
            .replace(/\.$/, '');
          MONTHS.set(name, month);
        }
      }
    }
    MONTHS.set('sept', 9);
  }
  return MONTHS.get(key) ?? null;
}

function civil(year: number, month: number, day: number): string | null {
  if (year < 1000 || month < 1 || day < 1) return null;
  return acceptCalendarDate(
    `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  );
}

/** A child's birth date: in the past, and not a parent's own. */
function inChildhood(date: string, now: Date): boolean {
  const at = new Date(`${date}T12:00:00Z`).getTime();
  if (Number.isNaN(at) || at >= now.getTime()) return false;
  return Number(date.slice(0, 4)) >= now.getUTCFullYear() - 30;
}

export function textMentionsBirth(text: string): boolean {
  return BIRTH_CUE.test(text);
}

/**
 * The one full date in `text`, when the text is about a birth. Null when there is no
 * birth word, no full date, or more than one date that could be the birthday.
 */
export function exactBirthDateIn(text: string, now: Date): string | null {
  if (!textMentionsBirth(text)) return null;
  const found = new Set<string>();
  const keep = (year: number, month: number, day: number) => {
    const date = civil(year, month, day);
    if (date && inChildhood(date, now)) found.add(date);
  };
  for (const match of text.matchAll(ISO_DATE))
    keep(Number(match[1]), Number(match[2]), Number(match[3]));
  for (const match of text.matchAll(CJK_YMD))
    keep(Number(match[1]), Number(match[2]), Number(match[3]));
  for (const match of text.matchAll(CJK_MDY))
    keep(Number(match[3]), Number(match[1]), Number(match[2]));
  for (const match of text.matchAll(NAMED_MDY)) {
    const month = monthNumber(match[1] ?? '');
    if (month !== null) keep(Number(match[3]), month, Number(match[2]));
  }
  for (const match of text.matchAll(NAMED_DMY)) {
    const month = monthNumber(match[2] ?? '');
    if (month !== null) keep(Number(match[3]), month, Number(match[1]));
  }
  if (found.size !== 1) return null;
  return [...found][0] ?? null;
}

function nameIn(text: string, name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (/^[\p{Script=Latin}0-9 .'-]+$/u.test(trimmed)) {
    return new RegExp(`(?<![A-Za-z])${escaped}(?![A-Za-z])`, 'i').test(text);
  }
  return text.toLowerCase().includes(trimmed.toLowerCase());
}

/** The date in `text` when it names this child. Someone else's birthday is not theirs. */
export function birthDateForChild(text: string, childFirstName: string, now: Date): string | null {
  if (!nameIn(text, childFirstName)) return null;
  return exactBirthDateIn(text, now);
}

/**
 * The exact date to store for a child who is not already exact. The newest text wins:
 * callers pass the latest words first. Null when nothing in those words is this child's
 * birthday, or the row is already exact.
 */
export function exactDobToStore(
  child: { name: string | null; dateOfBirth: string; dobPrecision: string },
  texts: readonly string[],
  now: Date,
): string | null {
  if (child.dobPrecision === 'exact' || !child.name) return null;
  for (const text of texts) {
    const date = birthDateForChild(text, child.name, now);
    if (date) return date;
  }
  return null;
}
