import { describe, expect, it } from 'vitest';
import { linkRef } from './activity-links';
import { citeNamedFinds, draftNamesHandedFind } from './find-reply';

const PAGE = 'https://pools.example/parent-and-tot-swim';

describe('a find reply that names a handed program', () => {
  const finds = [{ title: 'Parent and Tot Swim', url: PAGE }];

  it('recognises the program name and ignores a short or absent one', () => {
    expect(
      draftNamesHandedFind('Parent and Tot Swim is Saturdays at 9.', ['Parent and Tot Swim']),
    ).toBe(true);
    expect(
      draftNamesHandedFind('parent and tot swim is saturdays at 9.', ['Parent and Tot Swim']),
    ).toBe(true);
    expect(
      draftNamesHandedFind('I weighed four listings by distance.', ['Parent and Tot Swim']),
    ).toBe(false);
    expect(draftNamesHandedFind('Swim is on Saturday.', ['Swim'])).toBe(false);
  });

  it('cites the page for a named program so the link can be attached', () => {
    const cited = citeNamedFinds('Parent and Tot Swim is Saturdays at 9.', finds);
    expect(cited).toContain(`[${linkRef(PAGE)}]`);
    expect(citeNamedFinds(`Already cited [${linkRef(PAGE)}]`, finds).match(/link-/g)).toHaveLength(
      1,
    );
    expect(citeNamedFinds('I weighed four listings by distance.', finds)).not.toContain('link-');
  });
});
