import { describe, expect, it } from 'vitest';
import type { HeadsUpFacts } from './copy';
import { headsUpRefusals, headsUpWindowClosed } from './heads-up-compose';

describe('VIL-488 · headsUpRefusals', () => {
  it('refuses an empty draft', () => {
    expect(headsUpRefusals('  ')).toEqual(['empty']);
  });
  it.each(['Opens Tuesday. https://example.com', 'Opens Tuesday. http://richmondhill.ca/programs'])(
    'refuses an http(s) link: %s',
    (text) => {
      expect(headsUpRefusals(text)).toEqual(['link']);
    },
  );
  it.each(['Opens Tuesday, see www.richmondhill.ca', 'Opens Tuesday: WWW.example.org/register'])(
    'refuses a www. address: %s',
    (text) => {
      expect(headsUpRefusals(text)).toEqual(['link']);
    },
  );
  it.each([
    'Opens Tuesday at richmondhill.ca/programs',
    'Sign up on townofoakville.com.',
    'Details: playrichmondhill.ca',
  ])('refuses a bare domain: %s', (text) => {
    expect(headsUpRefusals(text)).toEqual(['link']);
  });
  it('refuses a midnight clock when the opening time was not handed', () => {
    const dateOnly = {
      opensAt: null,
      opensOn: 'Tuesday, December 8, 2026',
      now: { date: 'Thursday, December 3, 2026', time: '7:00 p.m.' },
    } as HeadsUpFacts;
    expect(headsUpRefusals('Opens Friday, December 4, at 12:00 a.m.', dateOnly)).toEqual([
      'unpublished_midnight',
      'opening_day',
      'opening_clock',
    ]);
    expect(headsUpRefusals('Opens at midnight.', dateOnly)).toEqual(['unpublished_midnight']);
    expect(headsUpRefusals('Opens Friday, December 4.', dateOnly)).toEqual(['opening_day']);
    expect(
      headsUpRefusals('Opens Tuesday at 7 a.m.', { opensAt: '7 a.m.' } as HeadsUpFacts),
    ).toEqual([]);
  });

  it.each([
    'Richmond Hill fall programs open Tuesday at 6:30 a.m. for Max.',
    'Les inscriptions ouvrent mardi à 6 h 30. Je vous aide ce matin-là?',
    'Opens at 7 p.m., e.g. after dinner.',
  ])('passes a plain text: %s', (text) => {
    expect(headsUpRefusals(text)).toEqual([]);
  });
});

describe('the heads-up stops when the window has opened', () => {
  const open = new Date('2026-12-08T05:00:00.000Z');

  it('is closed at the open instant', () => {
    expect(headsUpWindowClosed(open, open)).toBe(true);
    expect(headsUpWindowClosed(new Date(open.getTime() + 60_000), open)).toBe(true);
  });

  it('is still open the minute before', () => {
    expect(headsUpWindowClosed(new Date(open.getTime() - 1), open)).toBe(false);
  });
});
