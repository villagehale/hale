import { describe, expect, it } from 'vitest';
import { GROUP_BUBBLE_AIM, GROUP_BUBBLE_MAX, splitGroupBubbles } from './group-bubbles';

describe('group bubbles', () => {
  it('keeps a short line as one bubble', () => {
    expect(splitGroupBubbles('Saturday morning works.')).toEqual(['Saturday morning works.']);
  });

  it('splits at sentence ends once a bubble would pass the aim', () => {
    const first = 'Nothing in this chat for the weekend yet, from what was said here.';
    const second = 'Sunday stays open if someone wants it there.';
    expect(first.length).toBeLessThanOrEqual(GROUP_BUBBLE_AIM);
    expect(`${first} ${second}`.length).toBeGreaterThan(GROUP_BUBBLE_AIM);
    expect(splitGroupBubbles(`${first} ${second}`)).toEqual([first, second]);
  });

  it('puts each question in its own bubble', () => {
    expect(splitGroupBubbles('Saturday morning? And Sunday too?')).toEqual([
      'Saturday morning?',
      'And Sunday too?',
    ]);
  });

  it('splits a sentence past 160 on a clause, then a word, and drops nothing', () => {
    const sentence = `${'Saturday morning at the park works for the group, '.repeat(4)}if that still helps.`;
    expect(sentence.length).toBeGreaterThan(GROUP_BUBBLE_MAX);
    const bubbles = splitGroupBubbles(sentence);
    expect(bubbles.length).toBeGreaterThan(1);
    for (const bubble of bubbles) {
      if (!bubble.includes(' ')) expect(bubble.length).toBeGreaterThan(GROUP_BUBBLE_MAX);
      else expect(bubble.length).toBeLessThanOrEqual(GROUP_BUBBLE_MAX);
    }
    expect(bubbles.join(' ')).toBe(sentence);
  });

  it('keeps one unbreakable token whole', () => {
    const token = 'x'.repeat(GROUP_BUBBLE_MAX + 5);
    expect(splitGroupBubbles(token)).toEqual([token]);
  });

  it('returns nothing for a blank line', () => {
    expect(splitGroupBubbles('  \n  ')).toEqual([]);
  });
});
