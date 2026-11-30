import { describe, expect, it } from 'vitest';
import { scrubCardNumbers } from './card-number.js';

const scrub = (text: string) => scrubCardNumbers(text, '[CARD]');

/** Every network's published test numbers: none is anybody's card. */
const TEST_CARDS = [
  ['Visa, 16', '4242424242424242'],
  ['Visa, 13', '4222222222222'],
  ['Visa, 19', '4000000000000000006'],
  ['Mastercard', '5555555555554444'],
  ['Mastercard, the 2 series', '2223003122003222'],
  ['Amex, 15', '378282246310005'],
  ['Discover', '6011111111111117'],
  ['Diners, 14 digits', '30569309025904'],
  ['Diners, the 36 series', '36227206271667'],
  ['JCB', '3566002020360505'],
  ['UnionPay', '6200000000000005'],
  ['Maestro', '6759649826438453'],
] as const;

/** The same digits in another script, whose zero is `zero`. */
const inScript = (digits: string, zero: number) =>
  digits.replace(/\d/g, (d) => String.fromCodePoint(zero + Number(d)));

describe('scrubCardNumbers', () => {
  it.each(TEST_CARDS)('takes out %s', (_name, digits) => {
    expect(scrub(digits)).toBe('[CARD]');
    expect(scrub(`it is ${digits}, exp 04/29`)).toBe('it is [CARD], exp 04/29');
  });

  it.each([
    ['spaces', '4242 4242 4242 4242'],
    ['hyphens', '4242-4242-4242-4242'],
    ['both', '4242 4242-4242 4242'],
    ['dots', '4242.4242.4242.4242'],
    ['Amex grouping', '3782 822463 10005'],
    ['one digit at a time', '4 2 4 2 4 2 4 2 4 2 4 2 4 2 4 2'],
    ['no-break spaces', '4242 4242 4242 4242'],
    ['en dashes', '4242–4242–4242–4242'],
    ['zero-width characters inside', '4242​4242‍4242⁠ 4242'],
    ['full-width digits', inScript('4242424242424242', 0xff10)],
    ['Arabic-Indic digits', inScript('4242424242424242', 0x0660)],
    ['Persian digits, grouped', inScript('4242 4242 4242 4242', 0x06f0)],
    ['Devanagari digits', inScript('4242424242424242', 0x0966)],
  ])('reads it written with %s', (_how, written) => {
    expect(scrub(`card ${written} please`)).toBe('card [CARD] please');
  });

  it.each([
    ['after a label', 'card#4242424242424242', 'card#[CARD]'],
    ['after a word glued to it', 'visa4242424242424242', 'visa[CARD]'],
    ['before a word glued to it', '4242424242424242exp0429', '[CARD]exp0429'],
    ['two in one text', '4242424242424242 / 5555555555554444', '[CARD] / [CARD]'],
    ['two with one space between', '4242424242424242 5555555555554444', '[CARD] [CARD]'],
    ['after another group of digits', 'order 123 4242 4242 4242 4242', 'order 123 [CARD]'],
    ['before its security code', '4242 4242 4242 4242 123', '[CARD] 123'],
    [
      'whole, after a phone that passes for a card with its start',
      '604 555 0107 4242 4242 4242 4242',
      '[CARD]',
    ],
    [
      'whole, with another after it',
      '604 555 0107 4242 4242 4242 4242 and 4242424242424242',
      '[CARD] and [CARD]',
    ],
    ['in a JSON string', '{"n":"4242 4242 4242 4242"}', '{"n":"[CARD]"}'],
    ['as a JSON number', '{"n":4242424242424242}', '{"n":[CARD]}'],
    ['in Chinese', '卡号4242424242424242谢谢', '卡号[CARD]谢谢'],
  ])('finds one %s', (_where, text, left) => {
    expect(scrub(text)).toBe(left);
  });

  it.each([
    ['one wrong digit', '4242424242424243'],
    ['twelve digits', '424242424242'],
    ['a phone number', '+1 437 555 0100'],
    ['a time in milliseconds, whose check digit fits', '1796057502363'],
    ['a time in microseconds, whose check digit fits', '1796057502366004'],
    ['a date and a time', '2026-11-30 17:05:22 1796057122'],
    ['a UUID', '550e8400-e29b-41d4-a716-446655440000'],
    ['a confirmation number', 'R-20417 / 5512'],
    ['an order number of a network no card has', '9999999999999995'],
    ['an amount', '$1,234,567,890,123.45'],
    ['digits with two spaces between them', '4242  4242  4242  4242'],
    ['a card-shaped part of a longer number', '994242424242424242'],
    ['a card with one digit too many', '42424242424242429'],
    ['digits with a comma between them', '4242,4242,4242,4242'],
    ['nothing', ''],
  ])('leaves %s', (_what, text) => {
    expect(scrub(text)).toBe(text);
  });

  // A quadratic reading of either takes minutes. The clock is the process's own, and the limit
  // is not the runner's five seconds.
  it.each([
    ['digits', '4'.repeat(200_000)],
    ['cards that run into each other', '4 2 '.repeat(10_000)],
  ])(
    'reads a very long run of %s in linear time',
    (_what, text) => {
      const before = process.cpuUsage().user;
      scrub(text);
      expect(process.cpuUsage().user - before).toBeLessThan(4_000_000);
    },
    60_000,
  );
});
