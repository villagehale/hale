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

export function acceptCatalogWindow(value: unknown): 'weekend' | null {
  return value === 'weekend' ? 'weekend' : null;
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
  window: 'weekend' | null,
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
  window: 'weekend' | null,
): {
  program: 'swim' | 'skate' | 'keyword' | 'weekend';
  keywords: string[];
} {
  const words = acceptCatalogKeywords([...keywords]);
  if (words.length === 0) {
    return { program: window === 'weekend' ? 'weekend' : 'keyword', keywords: [] };
  }
  const kinds = words.map(catalogKind);
  if (kinds.every((kind) => kind === 'swim')) return { program: 'swim', keywords: [] };
  if (kinds.every((kind) => kind === 'skate')) return { program: 'skate', keywords: [] };
  const search = words.filter((word) => catalogKind(word) === 'keyword');
  if (window === 'weekend') return { program: 'weekend', keywords: search };
  return { program: 'keyword', keywords: search };
}
