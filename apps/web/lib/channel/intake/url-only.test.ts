import { describe, expect, it } from 'vitest';
import { urlOnlyBubble } from './url-only';

describe('urlOnlyBubble', () => {
  it('is one URL and nothing else', () => {
    expect(
      urlOnlyBubble(
        'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/207168',
      ),
    ).toBe(true);
    expect(urlOnlyBubble('  https://example.com/a  ')).toBe(true);
    expect(urlOnlyBubble('能帮leo报名这个吗')).toBe(false);
    expect(urlOnlyBubble('看这个 https://example.com/a')).toBe(false);
    expect(urlOnlyBubble('stop')).toBe(false);
  });
});
