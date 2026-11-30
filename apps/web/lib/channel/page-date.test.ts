import { describe, expect, it } from 'vitest';
import { readPageDate } from './page-date';

/** 10:00 on Monday Nov 30, 2026 in Toronto. */
const NOW = new Date('2026-11-30T15:00:00.000Z');
const read = (whenText: string, now = NOW, timeZone = 'America/Toronto') =>
  readPageDate({ whenText, now, timeZone });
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
    ['Dec 18, 2 pm & 7 pm', kept('2026-12-18', 'fri', '14:00', '19:00')],
    ['18 décembre, 14 h et 19 h', kept('2026-12-18', 'fri', '14:00', '19:00')],
    ['18 de diciembre, 2 pm y 7 pm', kept('2026-12-18', 'fri', '14:00', '19:00')],
    // What may stand around the one date and its clock.
    ['On Friday, December 18 @ 6:30 pm', kept('2026-12-18', 'fri', '18:30')],
    ['Friday the 18th of December at 6.30 pm', kept('2026-12-18', 'fri', '18:30')],
    ['FRI DEC 18 | 6:30-8:00PM', kept('2026-12-18', 'fri', '18:30')],
    ['6:30 pm (Friday, December 18)', kept('2026-12-18', 'fri', '18:30')],
    ['Dec 18, from 6:30 to 8 pm', kept('2026-12-18', 'fri', '18:30')],
    ['le vendredi 18 décembre, de 18 h à 20 h', kept('2026-12-18', 'fri', '18:00')],
    ['el viernes 18 de diciembre a las 6:30 pm', kept('2026-12-18', 'fri', '18:30')],
    ['December 18, 2026 - 6:30 pm', kept('2026-12-18', 'fri', '18:30')],
    // A colon that ends the date, not one inside a clock.
    ['Dec 5: 9 am, 12 pm, 3 pm', kept('2026-12-05', 'sat', '09:00', '12:00', '15:00')],
    ['18 décembre: 18 h', kept('2026-12-18', 'fri', '18:00')],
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
    ['Dec 5:30 pm', 'no_date'],
    ['Dec 15:30', 'no_date'],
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
    ['viernes 17 de diciembre, 6 pm', 'weekday_mismatch'],
    ['viernes, Dec 17, 6 pm', 'weekday_mismatch'],
    ['November 20, 2026, 6 pm', 'past'],
    ['November 20, 6 pm', 'past'],
    ['December 18, 2025, 6 pm', 'past'],
    ['November 30, 9 am', 'past'],
    ['December 18, 2031, 6 pm', 'too_far'],
  ])('%s', (text, reason) => {
    expect(read(text)).toEqual({ status: 'refused', reason });
  });

  // Anything on the line but one date, its weekday and its clock is something not read.
  it.each([
    // One end of a run of days.
    'Saturdays until December 19, 10 am',
    'Every Saturday through Dec 19, 10:00 am',
    'Weekly from December 5, 10 am',
    'Mondays and Wednesdays 4 pm, from December 7',
    'Daily until December 18, 6 pm',
    'From December 5, 4 to 5 pm',
    'Through December 18, 6 pm',
    '- December 18, 6 pm',
    'December 5 -, 6 pm',
    'December 18+, 6 pm',
    'December 18…, 6 pm',
    'December 18, 10 am, every two weeks',
    'les samedis à 10 h, dès le 5 décembre',
    "jusqu'au 18 décembre, 18 h",
    'à partir du 5 décembre, 10 h',
    'du 5 décembre, 10 h',
    'tous les mardis, 15 décembre, 18 h',
    'los martes, 15 de diciembre, 6 pm',
    'hasta el 18 de diciembre, 6 pm',
    // A deadline, or an occasion that is off.
    'RSVP by December 10, 5 pm',
    'before December 10, 5 pm',
    "d'ici le 10 décembre, 17 h",
    'avant le 10 décembre, 17 h',
    'Postponed from December 18, 6 pm',
    'December 18, 6 pm (cancelled)',
    // A clock that is not the start, or that nothing says is one.
    'Friday, December 18, 2026, bus leaves 9:00 am, back by 2:30 pm',
    'Dec 18, until 6 pm',
    'Dec 18, from 6 pm',
    'Mar, Dec 15, 6 pm',
    'Dec 18, 6:30 pm 8:00 pm',
    'Dec 18, 6:30 pm, Friday 8 pm',
    'Dec 18, 6:30 pm, $15.50',
    'Dec 18, $6:30 pm',
    'Dec 18, 6:30 pm, 15.50',
    'Dec 18, 20.15',
    'Dec 18, 6:30 pm, tickets 20.15',
    'Dec 10.10 pm',
    // How long it lasts, or a clock that has crossed into the next day.
    'Dec 18, 7 pm, 2h',
    'Dec 18, 7 pm, 1h30',
    'Dec 18, 10 am, 12h',
    'Dec 18, 18:30, 1h30',
    'Dec 18, 18:30 & 20 h',
    '18 décembre, 19 h, 2 h',
    'Dec 18, 10 pm and 12 am',
    // A hyphen that may join the day to the clock.
    'December 5-7 pm',
    'December 5 - 7 pm',
    'December 5–7 pm',
    'Dec 10-11:30 am',
    'December 5 & 7 pm',
    'December 5/7 pm',
    'December 5 to 7 pm',
    '18 h et demie, 18 décembre',
  ])('not one occasion read whole: %s', (text) => {
    expect(read(text)).toEqual({
      status: 'refused',
      reason: 'unclear',
    });
  });

  it('reads the date on the family clock, not on UTC', () => {
    // 23:30 on Nov 30 in Toronto is already Dec 1 in UTC.
    const late = new Date('2026-12-01T04:30:00.000Z');
    expect(read('November 30, 11:45 pm', late)).toEqual(kept('2026-11-30', 'mon', '23:45'));
  });
});

describe('readPageDate: a time zone printed beside the clock', () => {
  it.each([
    ['America/Toronto', 'EST'],
    ['America/Toronto', 'ET'],
    ['America/Toronto', '(ET)'],
    ['America/Toronto', 'HNE'],
    ['America/Toronto', 'HE'],
    // Los Angeles and not Vancouver: British Columbia no longer changes its clocks, so whether
    // December there is PST depends on how new the runtime's zone data is.
    ['America/Los_Angeles', 'PST'],
    ['America/Los_Angeles', 'PT'],
    ['America/Los_Angeles', 'HNP'],
    ['America/Vancouver', 'PT'],
  ])('in %s, %s is the family clock', (timeZone, zone) => {
    expect(read(`Friday, December 18, 2026, 7:00 PM ${zone}`, NOW, timeZone)).toEqual(
      kept('2026-12-18', 'fri', '19:00'),
    );
  });

  it.each([
    ['America/Los_Angeles', 'EST'],
    ['America/Los_Angeles', 'ET'],
    ['America/Los_Angeles', 'HNE'],
    ['America/Los_Angeles', 'CST'],
    ['America/Los_Angeles', 'UTC'],
    ['America/Los_Angeles', 'MST'],
    ['America/Los_Angeles', 'AT'],
    ['America/Toronto', 'PST'],
    ['America/Toronto', 'PT'],
    ['America/Toronto', 'CST'],
    ['America/Toronto', 'CT'],
    ['America/Toronto', 'UTC'],
    ['America/Toronto', 'GMT-5'],
    ['America/Toronto', 'GMT'],
    ['America/Toronto', 'Z'],
    ['America/Toronto', '+00:00'],
    ['America/Toronto', '-08:00'],
    // The zone's name in the other half of the year is an hour off.
    ['America/Toronto', 'EDT'],
    ['America/Toronto', 'ET/PT'],
    ['America/Toronto', 'Eastern'],
  ])('in %s, %s is not read', (timeZone, zone) => {
    expect(read(`Friday, December 18, 2026, 7:00 PM ${zone}`, NOW, timeZone)).toEqual({
      status: 'refused',
      reason: 'unclear',
    });
  });

  it.each([
    ['America/Toronto', 'December 18, 6:30pm ET / 3:30pm PT'],
    ['America/Vancouver', 'December 18, 6:30pm ET / 3:30pm PT'],
    ['America/Vancouver', 'December 18, 3:30pm PT, 6:30pm ET'],
    ['America/Vancouver', 'December 18, 6:30pm ET 7:30pm AT'],
    ['America/Vancouver', 'December 18, 7:00 pm et 8:00 pm'],
    ['America/Vancouver', 'December 18, ET 7:00 pm'],
    ['America/Vancouver', 'December 18, 18:30 UTC'],
    ['America/Toronto', '2026-12-18T18:30Z'],
    ['America/Toronto', '2026-12-18T18:30:00-08:00'],
  ])('in %s, one occasion on two clocks, or on one that is not theirs: %s', (timeZone, text) => {
    expect(read(text, NOW, timeZone)).toEqual({ status: 'refused', reason: 'unclear' });
  });

  it('is compared on the date itself, so summer has its own name', () => {
    expect(read('July 16, 2027, 7 pm EDT')).toEqual(kept('2027-07-16', 'fri', '19:00'));
    expect(read('July 16, 2027, 7 pm EST')).toEqual({ status: 'refused', reason: 'unclear' });
  });
});
