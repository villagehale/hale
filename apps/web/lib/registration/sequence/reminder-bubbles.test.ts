import { describe, expect, it } from 'vitest';
import { reminderBubbles } from './reminder-bubbles';

/** Letters and digits only, sorted, so a link can move to its own bubble. */
function marks(value: string): string {
  return [...value.replace(/[^\p{L}\p{N}]+/gu, '')].sort().join('');
}

describe('registration reminder bubbles', () => {
  it('splits at sentence boundaries and keeps every word', () => {
    const body =
      'Registration opens Tuesday, December 8. The page does not list a time. I will send the plan the evening before.';
    const bubbles = reminderBubbles(body);
    expect(bubbles).toEqual([
      'Registration opens Tuesday, December 8.',
      'The page does not list a time.',
      'I will send the plan the evening before.',
    ]);
    expect(marks(bubbles.join(''))).toBe(marks(body));
  });

  it('sends the link as its own bubble and keeps the sentence', () => {
    const page = 'https://www.toronto.ca/explore-enjoy/recreation/registration/';
    const body = `Registration opens today.\n${page}`;
    expect(reminderBubbles(body)).toEqual(['Registration opens today.', page]);
    expect(marks(reminderBubbles(body).join(''))).toBe(marks(body));
  });

  it('lifts a link out of a sentence without dropping the words around it', () => {
    const page = 'https://www.toronto.ca/register';
    const body = `The page is ${page} today.`;
    const bubbles = reminderBubbles(body);
    expect(bubbles).toEqual(['The page is today.', page]);
    expect(marks(bubbles.join(''))).toBe(marks(body));
  });

  it('does not cut a sentence that runs past 160 characters', () => {
    const body = `Registration opens ${'very '.repeat(40)}soon.`;
    expect(body.length).toBeGreaterThan(160);
    const bubbles = reminderBubbles(body);
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]).toBe(body);
  });
});
