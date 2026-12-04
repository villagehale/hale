import { describe, expect, it } from 'vitest';
import { bubbleLengthViolations } from './bubble-length';

describe('bubble length', () => {
  it('accepts a one-line bubble and a page of its own', () => {
    expect(bubbleLengthViolations('Saturday swim fits both.\n\nhttps://example.test/swim')).toEqual(
      [],
    );
  });

  it('asks again when the only bubble is past one line, and refuses two lines', () => {
    const one = 'x'.repeat(81);
    expect(bubbleLengthViolations(one).some((problem) => problem.hard)).toBe(false);
    expect(bubbleLengthViolations(one).length).toBeGreaterThan(0);
    const two = 'x'.repeat(161);
    expect(bubbleLengthViolations(two).some((problem) => problem.hard)).toBe(true);
  });

  it('accepts two short bubbles', () => {
    expect(bubbleLengthViolations('Saturday swim fits both.\n\nWant me to take it?')).toEqual([]);
  });
});
