/**
 * The catalog word the model chose. A parent's sentence is not matched here.
 * A digit or a question would be an age or a question riding the keyword.
 */
export function acceptCatalogKeyword(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\s+/gu, ' ').trim();
  if (trimmed.length < 2 || trimmed.length > 40) return null;
  if (/\d/u.test(trimmed) || /[?？]/u.test(trimmed)) return null;
  if (!/^[\p{L}][\p{L}\s'’-]*$/u.test(trimmed)) return null;
  if (trimmed.split(' ').length > 4) return null;
  return trimmed;
}

export function acceptCatalogWindow(value: unknown): 'weekend' | null {
  return value === 'weekend' ? 'weekend' : null;
}

/**
 * Swim and skate stay on the catalogs they already use. Any other word is an
 * ActiveNet keyword. This reads the model's field, not the parent's message.
 */
export function catalogForKeyword(
  keyword: string | null,
  window: 'weekend' | null,
): {
  program: 'swim' | 'skate' | 'keyword' | 'weekend';
  keyword: string | null;
} {
  if (window === 'weekend' && !keyword) return { program: 'weekend', keyword: null };
  const word = (keyword ?? '').toLowerCase();
  if (word === 'swim' || word === 'swimming') return { program: 'swim', keyword: null };
  if (word === 'skate' || word === 'skating' || word === 'hockey')
    return { program: 'skate', keyword: null };
  if (window === 'weekend') return { program: 'weekend', keyword };
  return { program: 'keyword', keyword };
}
