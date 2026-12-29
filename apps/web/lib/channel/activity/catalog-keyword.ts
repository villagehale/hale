import { hasLinkShape } from '~/lib/format/link-shape';

/** How many catalog words one search may use. More than this waits longer than it helps. */
export const CATALOG_KEYWORD_LIMIT = 3;

export function acceptCatalogKeyword(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\s+/gu, ' ').trim();
  if (trimmed.length < 2 || trimmed.length > 40) return null;
  if (/\d/u.test(trimmed) || /[?？]/u.test(trimmed)) return null;
  if (!/^[\p{L}][\p{L}\s'’-]*$/u.test(trimmed)) return null;
  if (trimmed.split(' ').length > 4) return null;
  return trimmed;
}

/**
 * The words the model chose for one search, capped and deduped. A string is one
 * word. An array is several synonyms. Order is the model's order.
 */
export function acceptCatalogKeywords(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : value == null ? [] : [value];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const word = acceptCatalogKeyword(item);
    if (!word) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(word);
    if (out.length >= CATALOG_KEYWORD_LIMIT) break;
  }
  return out;
}

/**
 * The window the model set for a find. A short phrase: weekend, a weekday, a
 * month, or a season. Digits and a question are not a window. This reads the
 * model's field, not the parent's message.
 */
export function acceptCatalogWindow(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\s+/gu, ' ').trim().toLowerCase();
  if (trimmed.length < 2 || trimmed.length > 40) return null;
  if (/\d/u.test(trimmed) || /[?？]/u.test(trimmed)) return null;
  if (!/^[\p{L}][\p{L}\s'’-]*$/u.test(trimmed)) return null;
  return trimmed;
}

const WEEKDAY_NAMES = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;

const MONTH_INDEX: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};

const SEASON_MONTHS: Record<string, readonly number[]> = {
  winter: [12, 1, 2],
  spring: [3, 4, 5],
  summer: [6, 7, 8],
  fall: [9, 10, 11],
  autumn: [9, 10, 11],
};

function windowWords(window: string | null | undefined): string[] {
  return (window ?? '')
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter((word) => word.length > 0);
}

/** Weekend, Saturday, or Sunday: the drop-in weekend catalog can answer this. */
export function windowIsWeekendDropIn(window: string | null | undefined): boolean {
  const words = windowWords(window);
  return words.some(
    (word) =>
      word === 'weekend' ||
      word === 'saturday' ||
      word === 'sunday' ||
      word === 'sat' ||
      word === 'sun',
  );
}

export function windowDaysConstraint(
  window: string | null | undefined,
): 'weekend' | 'weekday' | null {
  const words = windowWords(window);
  if (words.length === 0) return null;
  if (windowIsWeekendDropIn(window)) return 'weekend';
  if (
    words.some(
      (word) =>
        word === 'weekday' ||
        word === 'weekdays' ||
        WEEKDAY_NAMES.slice(0, 5).includes(word as (typeof WEEKDAY_NAMES)[number]),
    )
  ) {
    return 'weekday';
  }
  return null;
}

/** A single weekday the model named, or null when the window is wider. */
export function windowWeekdayName(window: string | null | undefined): string | null {
  const words = windowWords(window);
  const named = WEEKDAY_NAMES.filter(
    (day) => words.includes(day) || words.includes(day.slice(0, 3)),
  );
  return named.length === 1 ? (named[0] ?? null) : null;
}

/** Months the model's window covers. Null when the window is not a month or season. */
export function windowMonths(window: string | null | undefined): readonly number[] | null {
  const words = windowWords(window);
  const months = new Set<number>();
  for (const word of words) {
    const month = MONTH_INDEX[word];
    if (month) months.add(month);
    const season = SEASON_MONTHS[word];
    if (season) for (const value of season) months.add(value);
  }
  return months.size > 0 ? [...months] : null;
}

/**
 * A live pick stays when its published `when` does not name a month or weekday
 * outside the model's window. An unpublished time stays: the window cannot
 * rule it out. This reads the pick and the model's field, not the parent's text.
 */
export function whenFitsWindow(
  when: string | null | undefined,
  window: string | null | undefined,
): boolean {
  const text = (when ?? '').trim().toLowerCase();
  const weekday = windowWeekdayName(window);
  if (weekday && text.length > 0) {
    const namedDays = WEEKDAY_NAMES.filter(
      (day) => text.includes(day) || text.includes(day.slice(0, 3)),
    );
    if (namedDays.length > 0 && !namedDays.some((day) => day === weekday)) return false;
  }
  const months = windowMonths(window);
  if (!months || months.length === 0 || text.length === 0) return true;
  const namedMonths: number[] = [];
  for (const word of windowWords(text)) {
    const month = MONTH_INDEX[word];
    if (month) namedMonths.push(month);
    const season = SEASON_MONTHS[word];
    if (season) namedMonths.push(...season);
  }
  if (namedMonths.length === 0) return true;
  return monthsCovered(namedMonths).some((month) => months.includes(month));
}

/** Months a published span covers, from the first named month through the last. */
function monthsCovered(named: readonly number[]): number[] {
  const covered = new Set<number>(named);
  if (named.length < 2) return [...covered];
  let cursor = named[0] as number;
  const end = named[named.length - 1] as number;
  while (cursor !== end && covered.size <= 12) {
    cursor = cursor === 12 ? 1 : cursor + 1;
    covered.add(cursor);
  }
  return [...covered];
}

/**
 * A class or style the model said to leave out. Digits stay: a declined class
 * name such as "Guardian Swim 1" is not a catalog search word.
 */
export function acceptFindExclude(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\s+/gu, ' ').trim();
  if (trimmed.length < 2 || trimmed.length > 80) return null;
  if (/[?？]/u.test(trimmed)) return null;
  if (hasLinkShape(trimmed)) return null;
  return trimmed;
}

export function acceptFindExcludes(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : value == null ? [] : [value];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const word = acceptFindExclude(item);
    if (!word) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(word);
    if (out.length >= CATALOG_KEYWORD_LIMIT) break;
  }
  return out;
}

export const FIND_TIME_OF_DAY = [
  'morning',
  'midday',
  'afternoon',
  'late_afternoon',
  'evening',
  'after_school',
] as const;

export type FindTimeOfDay = (typeof FIND_TIME_OF_DAY)[number];

/** The model's time-of-day field. Never read off the parent's message. */
export function acceptFindTimeOfDay(value: unknown): FindTimeOfDay | null {
  return typeof value === 'string' && (FIND_TIME_OF_DAY as readonly string[]).includes(value)
    ? (value as FindTimeOfDay)
    : null;
}

export const FIND_DAY = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;

export type FindDay = (typeof FIND_DAY)[number];

/** The model's weekday field. Never read off the parent's message. */
export function acceptFindDay(value: unknown): FindDay | null {
  return typeof value === 'string' && (FIND_DAY as readonly string[]).includes(value)
    ? (value as FindDay)
    : null;
}

/** The model's max class price, in dollars. Never read off the parent's message. */
export function acceptFindMaxPrice(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value <= 0 || value > 10_000) return null;
  return value;
}

/**
 * Swim and skate stay on the catalogs they already use. Any other word is an
 * ActiveNet keyword. This reads the model's field, not the parent's message.
 */
function catalogKind(word: string): 'swim' | 'skate' | 'keyword' {
  const lower = word.toLowerCase();
  if (lower === 'swim' || lower === 'swimming') return 'swim';
  if (lower === 'skate' || lower === 'skating' || lower === 'hockey') return 'skate';
  return 'keyword';
}

export function catalogForKeyword(
  keyword: string | null,
  window: string | null,
): {
  program: 'swim' | 'skate' | 'keyword' | 'weekend';
  keyword: string | null;
} {
  const choice = catalogForKeywords(keyword ? [keyword] : [], window);
  return { program: choice.program, keyword: choice.keywords[0] ?? null };
}

/**
 * Swim and skate stay on the catalogs they already use when every word is that
 * catalog. Any other word is an ActiveNet keyword, and the search reads all of
 * them. This reads the model's fields, not the parent's message.
 */
export function catalogForKeywords(
  keywords: readonly string[],
  window: string | null,
): {
  program: 'swim' | 'skate' | 'keyword' | 'weekend';
  keywords: string[];
} {
  const words = acceptCatalogKeywords([...keywords]);
  if (words.length === 0) {
    return { program: windowIsWeekendDropIn(window) ? 'weekend' : 'keyword', keywords: [] };
  }
  const kinds = words.map(catalogKind);
  if (kinds.every((kind) => kind === 'swim')) return { program: 'swim', keywords: [] };
  if (kinds.every((kind) => kind === 'skate')) return { program: 'skate', keywords: [] };
  const search = words.filter((word) => catalogKind(word) === 'keyword');
  if (windowIsWeekendDropIn(window)) return { program: 'weekend', keywords: search };
  return { program: 'keyword', keywords: search };
}
