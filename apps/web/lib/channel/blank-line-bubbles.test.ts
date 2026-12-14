import { describe, expect, it, vi } from 'vitest';
import { pausesOf } from './blank-line-bubbles';

describe('pausesOf', () => {
  it('leaves a short sentence whole, including the so that continues it', () => {
    const sentence = "It shares your inbox and calendar so I can spot Theo's things.";
    expect(sentence.length).toBeLessThanOrEqual(80);
    expect(pausesOf(sentence, 80)).toEqual([sentence]);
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
