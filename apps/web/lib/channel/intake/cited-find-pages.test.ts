import { describe, expect, it } from 'vitest';
import { attachCitedFindPages } from './cited-find-pages';

const PAGE = {
  ref: 'link-abc123',
  url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/ultra-swim/1',
};

describe('attachCitedFindPages', () => {
  it('puts the page after the pick and before the closing question', () => {
    const voiced = `Adapted Ultra Swim is Monday at Main Square. [${PAGE.ref}]\n\nWhat's your daughter's name?`;
    expect(attachCitedFindPages(voiced, [PAGE])).toBe(
      [
        'Adapted Ultra Swim is Monday at Main Square.',
        PAGE.url,
        "What's your daughter's name?",
      ].join('\n\n'),
    );
  });

  it('moves a page that the question bubble cited back in front of the question', () => {
    const voiced = `Ultra Swim is Monday at 5. [${PAGE.ref}] What's her name?`;
    expect(attachCitedFindPages(voiced, [PAGE])).toBe(
      ['Ultra Swim is Monday at 5.', PAGE.url, "What's her name?"].join('\n\n'),
    );
  });

  it('closes a space left in front of a period and drops a punctuation-only bubble', () => {
    const voiced = 'Mondays 5:00-5:30 PM .\n\n.\n\nWant that one?';
    expect(attachCitedFindPages(voiced, [])).toBe('Mondays 5:00-5:30 PM.\n\nWant that one?');
  });
});
