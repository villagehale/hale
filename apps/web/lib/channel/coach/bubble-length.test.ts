import { describe, expect, it } from 'vitest';
import { bubbleLengthViolations, fitToTwoPhoneLines } from './bubble-length';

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

  it('asks again when fewer than four in five bubbles are one line', () => {
    const line = 'Saturday swim.';
    const mid = 'x'.repeat(90);
    expect(bubbleLengthViolations([line, line, line, line, mid].join('\n\n'))).toEqual([]);
    const few = bubbleLengthViolations([line, line, line, mid, mid].join('\n\n'));
    expect(few.some((problem) => problem.hard)).toBe(false);
    expect(few.length).toBeGreaterThan(0);
  });

  it('breaks a long reply at a sentence and a clause, and keeps every word', () => {
    const sentence =
      'Saturday parent and child swim at the east pool is the class they asked for, and it fits Mina this weekend in the morning before the other families arrive at the door.';
    const clock = 'Saturday at 9:30 a.m. fits Mina. Sunday story time fits Jonah.';
    expect(sentence.length).toBeGreaterThan(160);
    const fitted = fitToTwoPhoneLines(`${sentence} ${clock}`);
    const bubbles = fitted.split(/\n\n/);
    expect(bubbles.every((bubble) => bubble.length <= 160)).toBe(true);
    expect(bubbles[0]?.endsWith(',')).toBe(true);
    expect(bubbles.some((bubble) => bubble.includes('a.m. fits Mina.'))).toBe(true);
    expect(fitted.replace(/\s+/g, ' ').trim()).toBe(`${sentence} ${clock}`);
    expect(fitToTwoPhoneLines('x'.repeat(200))).toBe('x'.repeat(200));
    expect(fitToTwoPhoneLines('Saturday swim.\n\nhttps://example.test/swim')).toBe(
      'Saturday swim.\n\nhttps://example.test/swim',
    );
  });
});
