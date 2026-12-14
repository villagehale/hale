import { describe, expect, it } from 'vitest';
import { bubblesWithin } from './within-limit';

describe('bubblesWithin', () => {
  it('keeps the last two words of a sentence in one bubble', () => {
    const text =
      'Mississauga is outside the catalog, so here is what I can look up for swim lessons.';
    expect(text.length).toBeGreaterThan(80);
    const bubbles = bubblesWithin(text, 80).split('\n\n');
    expect(bubbles.every((bubble) => bubble.length <= 80)).toBe(true);
    expect(bubbles.some((bubble) => bubble.includes('swim lessons'))).toBe(true);
    expect(bubbles.some((bubble) => bubble.trim() === 'lessons.')).toBe(false);
  });
});
