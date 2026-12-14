import { describe, expect, it } from 'vitest';
import { notAnAnswer } from './not-an-answer';

describe('notAnAnswer', () => {
  it('lets a plain yes through, in English or Chinese', () => {
    expect(notAnAnswer('YES')).toBeNull();
    expect(notAnAnswer('sounds good')).toBeNull();
    expect(notAnAnswer('好的')).toBeNull();
    expect(notAnAnswer('add it please')).toBeNull();
  });

  it('a new request, a question, or a link is not consent', () => {
    expect(notAnAnswer('能帮leo报名这个吗')).toBe('question');
    expect(notAnAnswer('can you sign Leo up for this')).toBe('new_request');
    expect(notAnAnswer('yes?')).toBe('question');
    expect(
      notAnAnswer('https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/207168'),
    ).toBe('link');
    expect(notAnAnswer('能帮leo报名这个吗\nhttps://example.com/activity')).toBe('link');
  });
});
