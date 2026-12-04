import { describe, expect, it } from 'vitest';
import { anchorFromReading } from '../city/opening';
import type { LiveRegistrationDate, VerifiedRegistrationReading } from '../live-reading';
import { windowsFromReading } from '../live-window';
import { dateCopiesReadStamp, spokenOpeningWhen } from '../spoken-time';
import { type EveningComposeInput, eveningRefusals } from './evening-compose';
import { type MorningComposeInput, morningRefusals } from './morning-compose';

/**
 * Preview threads 4b6f43, c7fdfe and 5d0fa2 (2026-12-04). The opening is
 * Tuesday, December 8, 2026, America/Toronto. These are the sentences Hale sent.
 */

const TZ = 'America/Toronto';
const PAGE = 'https://www.toronto.ca/explore-enjoy/recreation/registration/';
const DEC8_MIDNIGHT = new Date('2026-12-08T05:00:00.000Z');
const DEC8_SEVEN_AM = new Date('2026-12-08T12:00:00.000Z');
const READ_STAMP = new Date('2026-12-10T23:43:00.000Z');

const OPENING_DAY = 'Tuesday, December 8, 2026';
const SEND_DAY = 'Thursday, December 3, 2026';

const FIVE_D0FA2_AND_4B6F43_MIDNIGHT = [
  'Registration for Toronto Winter 2027 recreation programs opens tomorrow, Friday, December 4, at 12:00 a.m. for kid 1. Have this page open when it does',
  "Toronto Winter 2027 recreation registration for kid 1 opens tomorrow, Friday, December 4, at 12:00 a.m. Have this page open so you're ready to go",
];

const C7FDFE_WRONG_DAY =
  'Toronto Winter 2027 recreation registration for kid 1 and kid 2 opens tomorrow, Friday, December 4, at 7 a.m. Have this page open before then';

const STAMP_CLOCKS = [
  'Heads up, Toronto Winter 2027 recreation registration opens today at 6:09 p.m.',
  'City swim winter registration opens today at 4:14 in the afternoon, so about an hour from now',
  'Toronto Winter 2027 swim lessons registration opens at 3:24 p.m. today.',
  'Toronto and East York Winter 2027 swim lessons open Dec 10 at 6:43 p.m., and the wider recreation programs open Dec 8 at 12:00 a.m.',
];

function evening(over: Partial<EveningComposeInput> = {}): EveningComposeInput {
  return {
    language: 'en',
    now: { date: SEND_DAY, time: '7:00 p.m.' },
    window: 'Toronto Winter 2027 recreation programs',
    who: 'your child',
    opensAt: null,
    opensOn: OPENING_DAY,
    link: PAGE,
    portal: null,
    setup: null,
    situation: 'municipal',
    courseName: null,
    ageBand: null,
    children: 1,
    pageShows: null,
    ...over,
  };
}

function morning(over: Partial<MorningComposeInput> = {}): MorningComposeInput {
  return {
    language: 'en',
    now: { date: SEND_DAY, time: '11:25 p.m.' },
    window: 'Toronto Winter 2027 recreation programs',
    portal: null,
    link: PAGE,
    situation: 'opens',
    opensOn: OPENING_DAY,
    had: '7 a.m.',
    setup: null,
    ageBand: null,
    children: 1,
    pageShows: null,
    ...over,
  };
}

function date(day: string, time: string | null, quote: string): LiveRegistrationDate {
  return { kind: 'general_open', date: day, time, evidence: [quote] };
}

function reading(checkedAt: Date, dates: LiveRegistrationDate[]): VerifiedRegistrationReading {
  return {
    sourceUrl: PAGE,
    checkedAt,
    reader: 'ai',
    status: 'verified',
    timeZone: TZ,
    dates,
    partialDates: [],
  };
}

describe('preview threads 4b6f43, c7fdfe, 5d0fa2', () => {
  it('speaks Tuesday December 8, and a date-only window has no clock', () => {
    expect(spokenOpeningWhen(DEC8_MIDNIGHT, TZ, new Date('2026-12-03T19:00:00.000Z'))).toBe(
      'Tue Dec 8',
    );
    expect(spokenOpeningWhen(DEC8_SEVEN_AM, TZ, new Date('2026-12-03T19:00:00.000Z'))).toBe(
      'Tue Dec 8 at 7 a.m.',
    );
  });

  it('refuses 5d0fa2 and 4b6f43 saying tomorrow, Friday, December 4, at 12:00 a.m.', () => {
    const facts = evening();
    for (const sentence of FIVE_D0FA2_AND_4B6F43_MIDNIGHT) {
      expect(eveningRefusals(sentence, facts)).toEqual(
        expect.arrayContaining(['unpublished_midnight', 'opening_day', 'opening_clock']),
      );
    }
    expect(
      eveningRefusals(
        'Toronto Winter 2027 recreation registration opens Tuesday, December 8. Have this page open.',
        facts,
      ),
    ).toEqual([]);
  });

  it('refuses c7fdfe saying tomorrow, Friday, December 4, at 7 a.m.', () => {
    const facts = evening({
      opensAt: '7 a.m.',
      now: { date: SEND_DAY, time: '11:25 p.m.' },
    });
    expect(eveningRefusals(C7FDFE_WRONG_DAY, facts)).toContain('opening_day');
    expect(eveningRefusals(C7FDFE_WRONG_DAY, facts)).not.toContain('opening_clock');
    expect(
      eveningRefusals(
        'Toronto Winter 2027 recreation registration opens Tuesday, December 8, at 7 a.m. Have this page open.',
        facts,
      ),
    ).toEqual([]);
    expect(morningRefusals(`${C7FDFE_WRONG_DAY}\n${PAGE}`, morning())).toContain('opening_day');
  });

  it('refuses 4b6f43 and 5d0fa2 clocks taken from a send or a read', () => {
    const facts = evening({ opensAt: '7 a.m.' });
    for (const sentence of STAMP_CLOCKS) {
      const reasons = eveningRefusals(sentence, facts);
      expect(reasons).toContain('opening_clock');
      expect(reasons).toContain('opening_day');
    }
    expect(
      dateCopiesReadStamp(
        { date: '2026-12-03', time: '18:09' },
        new Date('2026-12-03T23:09:00.000Z'),
        TZ,
      ),
    ).toBe(true);
    expect(dateCopiesReadStamp({ date: '2026-12-08', time: '07:00' }, READ_STAMP, TZ)).toBe(false);
    expect(dateCopiesReadStamp({ date: '2026-12-10', time: null }, READ_STAMP, TZ)).toBe(false);

    const stamped = reading(READ_STAMP, [date('2026-12-10', '18:43', 'Dec 10 at 6:43 p.m.')]);
    expect(windowsFromReading({ city: 'Toronto' }, 'Winter 2027', stamped)).toEqual([]);
    expect(
      anchorFromReading(
        stamped,
        { district: null, resident: true },
        DEC8_MIDNIGHT,
        TZ,
      ).toISOString(),
    ).toBe(DEC8_MIDNIGHT.toISOString());

    const printed = reading(READ_STAMP, [
      date('2026-12-10', '18:43', 'Dec 10 at 6:43 p.m.'),
      date('2026-12-08', '07:00', 'Tue Dec 8 at 7 a.m.'),
    ]);
    const rows = windowsFromReading({ city: 'Toronto' }, 'Winter 2027', printed);
    expect(rows.map((row) => row.openAt.toISOString())).toEqual([DEC8_SEVEN_AM.toISOString()]);
  });

  it('allows tomorrow only when Tuesday December 8 is the next day', () => {
    const nightBefore = evening({
      opensAt: '7 a.m.',
      now: { date: 'Monday, December 7, 2026', time: '7:00 p.m.' },
    });
    expect(
      eveningRefusals(
        'Toronto Winter 2027 recreation registration opens tomorrow at 7 a.m.',
        nightBefore,
      ),
    ).toEqual([]);
  });
});
