import { describe, expect, it } from 'vitest';
import { notAnAnswer } from './not-an-answer';

describe('notAnAnswer', () => {
  it('lets a real yes through, including one that also asks Hale to sign someone up', () => {
    expect(notAnAnswer('YES')).toBeNull();
    expect(notAnAnswer('sounds good')).toBeNull();
    expect(notAnAnswer('好的')).toBeNull();
    expect(notAnAnswer('add it please')).toBeNull();
    expect(notAnAnswer('yes please sign him up')).toBeNull();
    expect(notAnAnswer('帮我报名')).toBeNull();
    expect(notAnAnswer('能帮leo报名这个吗')).toBeNull();
    expect(notAnAnswer('Tu peux inscrire Léo à cette activité')).toBeNull();
    expect(notAnAnswer('Puedes inscribir a Leo en esta actividad')).toBeNull();
    expect(notAnAnswer('yes, and also can you sign Leo up')).toBeNull();
  });

  it('a question mark or a link is not consent, in any language', () => {
    expect(notAnAnswer('yes?')).toBe('question');
    expect(notAnAnswer('好的？')).toBe('question');
    expect(
      notAnAnswer('https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/207168'),
    ).toBe('link');
    expect(notAnAnswer('yes\nhttps://example.com/activity')).toBe('link');
  });
});
