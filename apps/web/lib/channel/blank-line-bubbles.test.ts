import { describe, expect, it, vi } from 'vitest';
import { packSentencesWhole, pausesOf } from './blank-line-bubbles';

describe('packSentencesWhole', () => {
  it('keeps a comma inside a sentence that fits the hold', () => {
    const sentence =
      'Saturday parent and child swim at Wellesley starts at ten, and it fits a four year old.';
    expect(sentence.length).toBeGreaterThan(80);
    expect(sentence.length).toBeLessThanOrEqual(120);
    expect(packSentencesWhole(sentence, 120)).toBe(sentence);
  });

  it('breaks a sentence past the hold at a space and does not end on a hyphen', () => {
    const sentence =
      'Croque Matin is drop-in so no sign-up needed and you can just show up any time between ten and eleven in the morning this week';
    expect(sentence.length).toBeGreaterThan(120);
    const packed = packSentencesWhole(sentence, 120);
    const bubbles = packed?.split('\n\n') ?? [];
    expect(bubbles.length).toBeGreaterThan(1);
    expect(bubbles.every((bubble) => bubble.length <= 120)).toBe(true);
    expect(bubbles.every((bubble) => !/[-–—]$/u.test(bubble))).toBe(true);
    expect(bubbles.join(' ')).toBe(sentence);
  });
});

describe('pausesOf', () => {
  it('leaves a short sentence whole, including the so that continues it', () => {
    const sentence = "It shares your inbox and calendar so I can spot Theo's things.";
    expect(sentence.length).toBeLessThanOrEqual(80);
    expect(pausesOf(sentence, 80)).toEqual([sentence]);
  });

  it('breaks a long sentence at a semicolon before a comma', () => {
    const sentence =
      'Google shares it all; I only keep kid stuff, never send or edit, disconnect anytime.';
    expect(sentence.length).toBeGreaterThan(80);
    const parts = pausesOf(sentence, 80);
    expect(parts).toEqual([
      'Google shares it all;',
      'I only keep kid stuff, never send or edit, disconnect anytime.',
    ]);
    expect(parts.every((part) => part.length <= 80)).toBe(true);
    expect(parts.every((part) => !part.endsWith(','))).toBe(true);
  });

  it('does not start the next bubble with so when a comma sits in front of it', () => {
    const sentence =
      "It shares your inbox and calendar, so I can spot Theo's things in the mail and on the calendar too.";
    expect(sentence.length).toBeGreaterThan(80);
    const parts = pausesOf(sentence, 80);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => part.length <= 80)).toBe(true);
    expect(parts.some((part) => /^so\b/iu.test(part))).toBe(false);
    expect(parts.join(' ').replace(/,\s*/gu, ', ')).toBe(sentence);
  });

  it('does not start the next bubble with so when the only break is a space', () => {
    const sentence =
      "It shares your inbox and calendar so I can spot Theo's things in the mail and on the calendar from here.";
    expect(sentence.length).toBeGreaterThan(80);
    const warn = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const parts = pausesOf(sentence, 80);
      expect(parts.every((part) => part.length <= 80)).toBe(true);
      expect(parts.some((part) => /^so\b/iu.test(part))).toBe(false);
      expect(parts.join(' ')).toBe(sentence);
    } finally {
      warn.mockRestore();
    }
  });
});
