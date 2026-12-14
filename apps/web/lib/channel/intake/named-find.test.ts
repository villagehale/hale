import { describe, expect, it } from 'vitest';
import { appendCatalogLinks, shownFindRows } from './named-find';

const SKATING = 'https://www.toronto.ca/explore-enjoy/recreation/skating/';
const SWIM = 'https://www.toronto.ca/explore-enjoy/recreation/swimming/';

describe('catalog links', () => {
  it('sends one link when two picks share a URL, and two when they differ', () => {
    expect(appendCatalogLinks('City skating.', [SKATING, SKATING])).toBe(
      `City skating.\n\n${SKATING}`,
    );
    expect(appendCatalogLinks('City programs.', [SKATING, SWIM])).toBe(
      `City programs.\n\n${SKATING}\n\n${SWIM}`,
    );
    expect(appendCatalogLinks(`Already linked.\n\n${SKATING}`, [SKATING, SKATING])).toBe(
      `Already linked.\n\n${SKATING}`,
    );
    expect(
      shownFindRows({ lines: ['Skate', 'Skate again', 'Swim'], urls: [SKATING, SKATING, SWIM] })
        .urls,
    ).toEqual([SKATING, SWIM]);
  });
});
