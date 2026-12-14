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
    expect(pausesOf(sentence, 80)).toEqual([sentence]);
  });

  it('keeps a venue name whole when the sentence is past the aim', () => {
    const sentence =
      'Adapted Making Music is at Agincourt Cmty Rec Centre on Saturday morning, for ages three to five.';
    expect(sentence.length).toBeGreaterThan(80);
    expect(pausesOf(sentence, 80)).toEqual([sentence]);
    expect(pausesOf(sentence, 80)[0]).toContain('Agincourt Cmty Rec Centre');
  });

  it('does not start the next bubble with so when the only break is a space', () => {
    const sentence =
      "It shares your inbox and calendar so I can spot Theo's things in the mail and on the calendar from here.";
    expect(sentence.length).toBeGreaterThan(80);
    const warn = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      expect(pausesOf(sentence, 80)).toEqual([sentence]);
    } finally {
      warn.mockRestore();
    }
  });
});
