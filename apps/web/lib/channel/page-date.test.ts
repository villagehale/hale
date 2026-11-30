import { describe, expect, it } from 'vitest';
import { readPageDate } from './page-date';

/** 10:00 on Monday Nov 30, 2026 in Toronto. */
const NOW = new Date('2026-11-30T15:00:00.000Z');
const read = (whenText: string, now = NOW) =>
  readPageDate({ whenText, now, timeZone: 'America/Toronto' });
const kept = (date: string, weekday: string, ...times: string[]) => ({
  status: 'read',
  date,
  weekday,
  times,
});

describe('readPageDate: one date and its clock', () => {
  it.each([
    ['Friday, December 18, 2026, 6:30 pm', kept('2026-12-18', 'fri', '18:30')],
    ['Fri Dec 18, 6:30pm', kept('2026-12-18', 'fri', '18:30')],
    ['Dec. 18th at 9 a.m.', kept('2026-12-18', 'fri', '09:00')],
    ['Sat, Sept 11, 2027, 12 pm', kept('2027-09-11', 'sat', '12:00')],
    ['Dec 18, 12:15 am', kept('2026-12-18', 'fri', '00:15')],
    ['18 December, 18:30', kept('2026-12-18', 'fri', '18:30')],
    ['2026-12-18 18:30', kept('2026-12-18', 'fri', '18:30')],
    ['vendredi 18 décembre à 18 h 30', kept('2026-12-18', 'fri', '18:30')],
    ['Le 1er février 2027, 9h', kept('2027-02-01', 'mon', '09:00')],
    ['viernes 18 de diciembre de 2026, 6:30 p. m.', kept('2026-12-18', 'fri', '18:30')],
    ['2026年12月18日 18:30', kept('2026-12-18', 'fri', '18:30')],
    ['１２月１８日 １８：３０', kept('2026-12-18', 'fri', '18:30')],
    ['May 5, 2027, 4 pm', kept('2027-05-05', 'wed', '16:00')],
    ['Mar 12, 10 am', kept('2027-03-12', 'fri', '10:00')],
    // A range of hours is one start.
    ['Dec 18, 6:30 to 8 pm', kept('2026-12-18', 'fri', '18:30')],
    ['Dec 18, 6-8 pm', kept('2026-12-18', 'fri', '18:00')],
    ['Dec 18, 11 to 1 pm', kept('2026-12-18', 'fri', '11:00')],
    ['18 décembre, 18 h à 20 h', kept('2026-12-18', 'fri', '18:00')],
    // Two clocks that are not one sitting are both read; the coach may name either.
    ['December 18, 2 pm and 7 pm', kept('2026-12-18', 'fri', '14:00', '19:00')],
    [
      'Friday, December 18, 2026, bus leaves 9:00 am, back by 2:30 pm',
      kept('2026-12-18', 'fri', '09:00', '14:30'),
    ],
    // Today, later today.
    ['November 30, 6 pm', kept('2026-11-30', 'mon', '18:00')],
  ])('%s', (text, expected) => {
    expect(read(text)).toEqual(expected);
  });

  it('a date without a year crosses into the next one', () => {
    expect(read('January 15, 7 pm')).toEqual(kept('2027-01-15', 'fri', '19:00'));
  });
});

describe('readPageDate: what it refuses, by name', () => {
  it.each([
    ['', 'no_date'],
    ['Thursdays 4:00 pm', 'no_date'],
    ['Saturday at 10', 'no_date'],
    ['next Friday, 6 pm', 'no_date'],
    ['12/18/2026 6:30 pm', 'no_date'],
    ['Saturdays 9:30 to 10:15 am, September 12 to November 14', 'several_dates'],
    ['December 18 and December 19, 6:30 pm', 'several_dates'],
    ['Dec 18 - Dec 22, 9 am', 'several_dates'],
    ['Dec 18 and 19, 6:30 pm', 'unclear'],
    ['Dec 18-22, 9 am', 'unclear'],
    ['Friday, December 18, 2026', 'no_time'],
    ['December 18, all day', 'no_time'],
    ['December 18, 6:30', 'unclear'],
    ['December 18 at 6', 'unclear'],
    ['December 18, room 204, 6 pm', 'unclear'],
    ['December 18, 25:00', 'unclear'],
    ['December 18, 6:75 pm', 'unclear'],
    ['December 18, 14 pm', 'unclear'],
    ['December 18, 8 pm to 6 pm', 'unclear'],
    ['February 30, 2027, 6 pm', 'unclear'],
    ['mar. 15 déc., 18 h', 'unclear'],
    ['Saturday, December 18, 2026, 6:30 pm', 'weekday_mismatch'],
    ['samedi 18 décembre, 18 h 30', 'weekday_mismatch'],
    ['November 20, 2026, 6 pm', 'past'],
    ['November 20, 6 pm', 'past'],
    ['December 18, 2025, 6 pm', 'past'],
    ['November 30, 9 am', 'past'],
    ['December 18, 2031, 6 pm', 'too_far'],
  ])('%s', (text, reason) => {
    expect(read(text)).toEqual({ status: 'refused', reason });
  });

  it('reads the date on the family clock, not on UTC', () => {
    // 23:30 on Nov 30 in Toronto is already Dec 1 in UTC.
    const late = new Date('2026-12-01T04:30:00.000Z');
    expect(read('November 30, 11:45 pm', late)).toEqual(kept('2026-11-30', 'mon', '23:45'));
  });
});
