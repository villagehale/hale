import { describe, expect, it } from 'vitest';
import {
  type FamilyPlaceInput,
  chooseFamilyPlace,
  cityFromCalendarPlace,
  datesForAsk,
} from './place-for-dates';

/**
 * E5, on the fictional family from the Dec 2 cases. Home is the GTA (Halton Hills /
 * Georgetown / Acton are home). This weekend they are in Honolulu. Today, Wednesday
 * Dec 2 2026, they are still at home. The trip ends Monday Dec 7.
 */

const HOME: FamilyPlaceInput['home'] = { status: 'gta' };
const TRIP = { city: 'Honolulu', startsOn: '2026-12-04', endsOn: '2026-12-07' };
const WEEKEND = ['2026-12-05', '2026-12-06'];

function place(over: Partial<FamilyPlaceInput> = {}) {
  return chooseFamilyPlace({
    dates: WEEKEND,
    trips: [TRIP],
    calendarPlaces: [],
    home: HOME,
    homeTown: 'Halton Hills',
    ...over,
  });
}

describe('dates a tool argument is about', () => {
  it('reads YYYY-MM-DD the model passed, including inside window', () => {
    expect(datesForAsk({ dates: WEEKEND, today: '2026-12-02 (Wednesday)' })).toEqual(WEEKEND);
    expect(
      datesForAsk({ window: '2026-12-05 to 2026-12-06', today: '2026-12-02 (Wednesday)' }),
    ).toEqual(WEEKEND);
  });

  it('keeps an explicit date and ignores a window that names no date', () => {
    expect(datesForAsk({ date: '2026-12-05', window: 'today', today: '2026-12-02' })).toEqual([
      '2026-12-05',
    ]);
    expect(datesForAsk({ window: 'this weekend', today: '2026-12-02' })).toEqual([]);
    expect(datesForAsk({ window: 'sometime soon', today: '2026-12-02' })).toEqual([]);
  });
});

describe('where the family is on the dates asked', () => {
  it('uses the Honolulu trip for the weekend, and home for today', () => {
    expect(place()).toEqual({ town: 'Honolulu', source: 'trip' });
    expect(place({ dates: ['2026-12-02'] })).toEqual({ town: 'Halton Hills', source: 'home' });
  });

  it('lets a place they name win when it is away, and not when it is home', () => {
    expect(place({ named: 'Kingston' })).toEqual({ town: 'Kingston', source: 'named' });
    expect(place({ named: 'Georgetown' })).toEqual({ town: 'Honolulu', source: 'trip' });
    expect(place({ named: 'Acton' })).toEqual({ town: 'Honolulu', source: 'trip' });
    expect(place({ named: 'Halton Hills' })).toEqual({ town: 'Honolulu', source: 'trip' });
  });

  it('judges a region-labelled name on its town, as the named-area check returns it', () => {
    expect(place({ named: 'Georgetown, Ontario' })).toEqual({ town: 'Honolulu', source: 'trip' });
    expect(place({ named: 'Kingston, Ontario' })).toEqual({
      town: 'Kingston, Ontario',
      source: 'named',
    });
  });

  it('treats their own active area or home city, passed back as area, as not named', () => {
    expect(
      place({ named: 'Georgetown, Ontario', activeArea: 'Georgetown', dates: ['2026-12-02'] }),
    ).toEqual({ town: 'Georgetown', source: 'active_area' });
    const kingstonHome = { status: 'city' as const, city: 'Kingston' };
    expect(place({ named: 'Kingston, Ontario', home: kingstonHome, homeTown: null })).toEqual({
      town: 'Honolulu',
      source: 'trip',
    });
  });

  it('goes back to home once the trip dates have passed', () => {
    expect(
      place({
        dates: ['2026-12-12', '2026-12-13'],
        trips: [{ city: 'Honolulu', startsOn: '2026-11-27', endsOn: '2026-11-30' }],
      }),
    ).toEqual({ town: 'Halton Hills', source: 'home' });
  });

  it('does not let an empty date list pull the trip in', () => {
    expect(place({ dates: [] })).toEqual({ town: 'Halton Hills', source: 'home' });
  });

  it('prefers the saved active area over home when no trip covers the day', () => {
    expect(place({ dates: ['2026-12-02'], activeArea: 'Georgetown', trips: [] })).toEqual({
      town: 'Georgetown',
      source: 'active_area',
    });
  });

  it('uses a calendar city that is away, and ignores a venue or a street', () => {
    expect(cityFromCalendarPlace('Honolulu, HI')).toBe('Honolulu');
    expect(cityFromCalendarPlace('Holy Cross')).toBeNull();
    expect(cityFromCalendarPlace('15 Wright Ave')).toBeNull();
    expect(cityFromCalendarPlace('Georgetown Library')).toBeNull();
    expect(
      place({
        trips: [],
        calendarPlaces: [{ place: 'Honolulu, HI', date: '2026-12-05' }],
      }),
    ).toEqual({ town: 'Honolulu', source: 'calendar' });
    expect(
      place({
        trips: [],
        calendarPlaces: [{ place: 'Holy Cross', date: '2026-12-05' }],
      }),
    ).toEqual({ town: 'Halton Hills', source: 'home' });
  });

  it('keeps Saturday weather on the trip, not on home', () => {
    expect(place({ dates: ['2026-12-05'] })).toEqual({ town: 'Honolulu', source: 'trip' });
  });

  it('does not read Saturday out of the word saturday', () => {
    expect(datesForAsk({ window: 'saturday', today: '2026-12-02 (Wednesday)' })).toEqual([]);
    expect(datesForAsk({ dates: ['2026-12-05'], today: '2026-12-02' })).toEqual(['2026-12-05']);
  });
});
