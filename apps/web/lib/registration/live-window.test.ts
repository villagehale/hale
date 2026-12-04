import { describe, expect, it } from 'vitest';
import type { TorontoDistrict } from '~/lib/registration/fsa-municipalities';
import type {
  LiveRegistrationDate,
  VerifiedRegistrationReading,
} from '~/lib/registration/live-reading';
import { liveOpeningSentence, windowsFromReading } from './live-window';

const NOW = new Date('2026-12-03T15:00:00.000Z');

function date(
  kind: LiveRegistrationDate['kind'],
  day: string,
  time: string | null,
  quote: string,
): LiveRegistrationDate {
  return { kind, date: day, time, evidence: [quote] };
}

function reading(sourceUrl: string, dates: LiveRegistrationDate[]): VerifiedRegistrationReading {
  return {
    sourceUrl,
    checkedAt: NOW,
    reader: 'ai',
    status: 'verified',
    timeZone: 'America/Toronto',
    dates,
    partialDates: [],
  };
}

const TORONTO_PAGE = 'https://www.toronto.ca/explore-enjoy/recreation/registration/';

function torontoReading(): VerifiedRegistrationReading {
  return reading(TORONTO_PAGE, [
    date(
      'general_open',
      '2026-12-08',
      '07:00',
      'Tuesday, December 8, 7 a.m. for Toronto and East York',
    ),
    date('general_open', '2026-12-08', '07:00', 'Tuesday, December 8, 7 a.m. for Etobicoke York'),
    date('general_open', '2026-12-09', '07:00', 'Wednesday, December 9, 7 a.m. for North York'),
    date('general_open', '2026-12-09', '07:00', 'Wednesday, December 9, 7 a.m. for Scarborough'),
  ]);
}

describe('windowsFromReading', () => {
  it('keeps Toronto district mornings from the live page, including both Dec 8 and Dec 9', () => {
    const rows = windowsFromReading({ city: 'Toronto' }, 'Winter 2027', torontoReading());
    const byDistrict = Object.fromEntries(
      rows.map((row) => [row.district, row.openAt.toISOString()]),
    );
    expect(byDistrict).toEqual({
      toronto_east_york: '2026-12-08T12:00:00.000Z',
      etobicoke_york: '2026-12-08T12:00:00.000Z',
      north_york: '2026-12-09T12:00:00.000Z',
      scarborough: '2026-12-09T12:00:00.000Z',
    } satisfies Record<TorontoDistrict, string>);
    expect(rows.every((row) => row.municipality === 'toronto')).toBe(true);
    expect(rows.every((row) => row.sourceUrl === TORONTO_PAGE)).toBe(true);
    expect(rows.every((row) => row.residentOpenAt === null)).toBe(true);
  });

  it('stores the verified Milton, Oakville and Mississauga mornings with no catalog row', () => {
    const milton = windowsFromReading(
      { city: 'Milton' },
      'Winter 2027',
      reading('https://www.milton.ca/en/parks-recreation/registration.aspx', [
        date('resident_open', '2026-12-01', null, 'December 1 for Milton residents'),
        date('general_open', '2026-12-03', '07:00', 'December 3 at 7 a.m. for non-residents'),
      ]),
    );
    expect(milton).toHaveLength(1);
    expect(milton[0]).toMatchObject({
      municipality: 'milton',
      district: null,
      residentOpenAt: new Date('2026-12-01T05:00:00.000Z'),
      openAt: new Date('2026-12-03T12:00:00.000Z'),
    });

    const oakville = windowsFromReading(
      { city: 'Oakville' },
      'Winter 2027',
      reading('https://www.oakville.ca/recreation', [
        date('resident_open', '2026-12-01', null, 'December 1 for Oakville residents'),
        date('general_open', '2026-12-15', null, 'December 15 for non-residents'),
      ]),
    );
    expect(oakville[0]).toMatchObject({
      municipality: 'oakville',
      residentOpenAt: new Date('2026-12-01T05:00:00.000Z'),
      openAt: new Date('2026-12-15T05:00:00.000Z'),
    });

    const mississauga = windowsFromReading(
      { city: 'Mississauga' },
      'Winter 2027',
      reading('https://www.mississauga.ca/recreation', [
        date('resident_open', '2026-11-24', null, 'November 24 for Mississauga residents'),
        date('general_open', '2026-12-01', null, 'December 1 for non-residents'),
      ]),
    );
    expect(mississauga[0]).toMatchObject({
      municipality: 'mississauga',
      residentOpenAt: new Date('2026-11-24T05:00:00.000Z'),
      openAt: new Date('2026-12-01T05:00:00.000Z'),
    });
  });
});

describe('liveOpeningSentence', () => {
  it('states only the December 8 morning for Toronto and East York, and does not ask', () => {
    const sentence = liveOpeningSentence(
      { city: 'Toronto', district: 'toronto_east_york' },
      'Winter 2027',
      torontoReading(),
      NOW,
    );
    expect(sentence).toContain('Tue Dec 8 at 7 a.m.');
    expect(sentence).toContain('Toronto and East York');
    expect(sentence).not.toContain('Dec 9');
    expect(sentence).not.toContain('North York');
    expect(sentence).not.toContain('Scarborough');
    expect(sentence).not.toMatch(/which part/i);
    expect(sentence).toContain(TORONTO_PAGE);
    expect(sentence).not.toMatch(/not posted/i);
  });

  it('states only the December 9 morning for North York and for Scarborough', () => {
    for (const district of ['north_york', 'scarborough'] as const) {
      const sentence = liveOpeningSentence(
        { city: 'Toronto', district },
        'Winter 2027',
        torontoReading(),
        NOW,
      );
      expect(sentence, district).toContain('Wed Dec 9 at 7 a.m.');
      expect(sentence, district).not.toContain('Dec 8');
      expect(sentence, district).not.toMatch(/which part/i);
    }
    expect(
      liveOpeningSentence(
        { city: 'Toronto', district: 'north_york' },
        'Winter 2027',
        torontoReading(),
        NOW,
      ),
    ).toContain('North York');
    expect(
      liveOpeningSentence(
        { city: 'Toronto', district: 'scarborough' },
        'Winter 2027',
        torontoReading(),
        NOW,
      ),
    ).toContain('Scarborough');
  });

  it('states both mornings and asks when the postal code names no district', () => {
    const sentence = liveOpeningSentence(
      { city: 'Toronto', district: null },
      'Winter 2027',
      torontoReading(),
      NOW,
    );
    expect(sentence).toContain('Tue Dec 8 at 7 a.m.');
    expect(sentence).toContain('Wed Dec 9 at 7 a.m.');
    expect(sentence).toContain('Which part of the city is yours?');
    expect(sentence).toContain(TORONTO_PAGE);
    expect(sentence?.indexOf('Dec 8')).toBeLessThan(sentence?.indexOf('Dec 9') ?? 0);
  });

  it('states a city-wide resident morning and the later morning for everyone else', () => {
    const sentence = liveOpeningSentence(
      { city: 'Milton', district: null },
      'Winter 2027',
      reading('https://www.milton.ca/en/parks-recreation/registration.aspx', [
        date('resident_open', '2026-12-01', null, 'December 1 for Milton residents'),
        date('general_open', '2026-12-03', '07:00', 'December 3 at 7 a.m. for non-residents'),
      ]),
      new Date('2026-11-20T15:00:00.000Z'),
    );
    expect(sentence).toContain('residents Dec 1');
    expect(sentence).toContain('everyone else Thu Dec 3 at 7 a.m.');
    expect(sentence).toContain('https://www.milton.ca/en/parks-recreation/registration.aspx');
    expect(sentence).not.toMatch(/not posted/i);
  });
});
