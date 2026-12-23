import { describe, expect, it } from 'vitest';
import { acceptCatalogKeywords, acceptFindExcludes } from './catalog-keyword';

describe('acceptFindExcludes', () => {
  it('keeps a declined class name that carries a digit', () => {
    expect(acceptFindExcludes(['Guardian Swim 1'])).toEqual(['Guardian Swim 1']);
    expect(acceptCatalogKeywords(['Guardian Swim 1'])).toEqual([]);
  });

  it('still drops a question and a URL', () => {
    expect(acceptFindExcludes(['not that one?', 'https://example.com/class'])).toEqual([]);
  });
});
