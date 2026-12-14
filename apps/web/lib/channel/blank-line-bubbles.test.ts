import { describe, expect, it, vi } from 'vitest';
import { prefixSentencesToBubbles } from './blank-line-bubbles';
import { crisisFactsForRegion } from './crisis-resources';

/** The Canada 988 line, said as one sentence the way a reply carries it. */
function canada988Sentence(): string {
  const { crisisLine } = crisisFactsForRegion('CA', 'mental');
  return `Please reach out to the ${crisisLine.replace(': ', ' — ')}.`;
}

describe('prefixSentencesToBubbles', () => {
  it('leaves a short sentence whole', () => {
    const sentence = 'Call or text 988, any time.';
    expect(prefixSentencesToBubbles(sentence, 80, 4)).toBe(sentence);
  });

  it('keeps the 988 sentence whole instead of cutting at the comma', () => {
    const sentence = canada988Sentence();
    expect(sentence).toContain('call or text 988, any time');
    expect(sentence.length).toBeGreaterThan(80);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const settled = prefixSentencesToBubbles(sentence, 80, 4);
      expect(settled).toBe(sentence);
      const bubbles = settled?.split(/\n\n/u) ?? [];
      expect(bubbles).toEqual([sentence]);
      expect(bubbles.some((bubble) => /988,$/u.test(bubble))).toBe(false);
    } finally {
      info.mockRestore();
    }
  });

  it('splits at a sentence end and leaves the long sentence whole', () => {
    const sentence = canada988Sentence();
    const first = 'Call 911 right now.';
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      expect(prefixSentencesToBubbles(`${first} ${sentence}`, 80, 4)).toBe(
        `${first}\n\n${sentence}`,
      );
    } finally {
      info.mockRestore();
    }
  });
});
