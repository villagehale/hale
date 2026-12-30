import { describe, expect, it, vi } from 'vitest';
import { packSentencesWhole, pausesOf } from './blank-line-bubbles';

const PROD =
  "I'll keep looking for Sunday afternoon beginner swim classes for Ada and text you back with what I find, since the searches didn't turn up any Sunday afternoon spots for her age to hand over right now.";

describe('packSentencesWhole', () => {
  it('keeps a comma inside a sentence that fits one phone line and a bit', () => {
    const sentence =
      'Saturday parent and child swim at Wellesley starts at ten, and it fits a four year old.';
    expect(sentence.length).toBeGreaterThan(80);
    expect(sentence.length).toBeLessThanOrEqual(120);
    expect(packSentencesWhole(sentence)).toBe(sentence);
  });

  it('keeps the Prod sentence whole instead of cutting it at a space', () => {
    expect(PROD.length).toBe(201);
    expect(packSentencesWhole(PROD)).toBe(PROD);
  });

  it('keeps a sentence past the old hold whole', () => {
    const sentence =
      'Croque Matin is drop-in so no sign-up needed and you can just show up any time between ten and eleven in the morning this week';
    expect(sentence.length).toBeGreaterThan(120);
    expect(packSentencesWhole(sentence)).toBe(sentence);
  });

  it('keeps a 200-character sentence whole', () => {
    const sentence =
      'I will keep looking through the Sunday afternoon beginner swim lists for Ada and text you back with the ones that fit her age, since the first pass did not turn up a Sunday spot I can hand over right now.';
    expect(sentence.length).toBeGreaterThanOrEqual(200);
    expect(packSentencesWhole(sentence)).toBe(sentence);
  });

  it('breaks a multi-sentence reply at the sentences the model wrote', () => {
    const first = "I'll keep looking for Sunday afternoon beginner swim classes for Ada.";
    const second = "The searches didn't turn up any Sunday afternoon spots for her age.";
    expect(packSentencesWhole(`${first} ${second}`)).toBe(`${first}\n\n${second}`);
  });

  it('keeps a URL inside the sentence that carried it', () => {
    const sentence =
      'The Sunday beginner swim page is https://www.toronto.ca/fixture/parent-and-tot-swim and I will text you back if a spot opens for Ada this weekend.';
    expect(sentence.length).toBeGreaterThan(120);
    expect(packSentencesWhole(sentence)).toBe(sentence);
  });

  it('breaks a sentence past the carrier cap only at a clause', () => {
    const left = `${'Sunday swim '.repeat(450)}fits Ada;`;
    const right = `${'keep looking '.repeat(400)}for her.`;
    const sentence = `${left} ${right}`;
    expect(sentence.length).toBeGreaterThan(10_000);
    expect(left.length).toBeLessThanOrEqual(10_000);
    expect(right.length).toBeLessThanOrEqual(10_000);
    expect(packSentencesWhole(sentence)).toBe(`${left}\n\n${right}`);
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
