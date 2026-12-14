import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DobReader } from './dob-reader';
import { ageFitFromRule } from './evaluate';
import { volunteeredBirthDate } from './exact-birth-date';
import { volunteeredDateForChild } from './remember-exact-dob';

const NOW = new Date('2026-12-13T15:00:00.000Z');
const LEO = { name: 'Leo', dateOfBirth: '2023-06-20', dobPrecision: 'derived' };

const PARTY = "Leo's birthday party was September 20, 2025";
const SISTER = "Leo's sister Maya was born March 3, 2022";
const PARTY_ZH = 'Leo 生日派对 2025年9月20日';
const BORN = 'Leo was born Sept 20 2020';

const ACTIVE_NET = {
  MinAge: 6,
  MinAgeMonths: 0,
  MaxAge: 8,
  MaxAgeMonths: 11,
  StartDateValue: '2027-03-17T00:00:00',
  asOf: 'today' as const,
};

const born: DobReader = {
  async read() {
    return { said: 'Sept 20 2020', date: '2020-09-20', otherPerson: false };
  },
};

/** What the reader must return for the three wrong sentences. The signup-terms dob fixtures grade that judgment. */
const notLeosBirth: DobReader = {
  async read(input) {
    if (input.text === SISTER) {
      return { said: 'March 3, 2022', date: '2022-03-03', otherPerson: true };
    }
    return { said: null, date: null, otherPerson: false };
  },
};

describe('a later exact birth date', () => {
  it('does not decide a birth with a word list', () => {
    const source = readFileSync(new URL('./exact-birth-date.ts', import.meta.url), 'utf8');
    expect(source.includes('\\bborn\\b')).toBe(false);
    expect(source.includes('\\bbirthday\\b')).toBe(false);
    expect(source.includes('出生')).toBe(false);
    expect(source.includes('生日')).toBe(false);
    expect(source.includes('naissance')).toBe(false);
  });

  it("keeps Sept 20 2020 when the reader says it is Leo's", () => {
    expect(
      volunteeredBirthDate(
        { said: 'Sept 20 2020', date: '2020-09-20', otherPerson: false },
        BORN,
        NOW,
      ),
    ).toBe('2020-09-20');
  });

  it('drops a party, a sibling, and a date that is not real or not in the past', () => {
    expect(
      volunteeredBirthDate({ said: null, date: null, otherPerson: false }, PARTY, NOW),
    ).toBeNull();
    expect(
      volunteeredBirthDate({ said: null, date: null, otherPerson: false }, PARTY_ZH, NOW),
    ).toBeNull();
    expect(
      volunteeredBirthDate(
        { said: 'March 3, 2022', date: '2022-03-03', otherPerson: true },
        SISTER,
        NOW,
      ),
    ).toBeNull();
    expect(
      volunteeredBirthDate(
        { said: 'Sept 20 2027', date: '2027-09-20', otherPerson: false },
        'Leo was born Sept 20 2027',
        NOW,
      ),
    ).toBeNull();
    expect(
      volunteeredBirthDate(
        { said: 'January 1, 1990', date: '1990-01-01', otherPerson: false },
        'Leo was born January 1, 1990',
        NOW,
      ),
    ).toBeNull();
  });

  it('stores the real date and neither wrong date', async () => {
    expect(await volunteeredDateForChild(born, LEO, [BORN], NOW)).toBe('2020-09-20');
    expect(await volunteeredDateForChild(notLeosBirth, LEO, [PARTY], NOW)).toBeNull();
    expect(await volunteeredDateForChild(notLeosBirth, LEO, [SISTER], NOW)).toBeNull();
    expect(await volunteeredDateForChild(notLeosBirth, LEO, [PARTY_ZH], NOW)).toBeNull();
  });

  it('takes the newest accepted text and leaves an exact row unread', async () => {
    let reads = 0;
    const reader: DobReader = {
      async read(input) {
        reads += 1;
        if (input.text === BORN) {
          return { said: 'Sept 20 2020', date: '2020-09-20', otherPerson: false };
        }
        return { said: null, date: null, otherPerson: false };
      },
    };
    expect(await volunteeredDateForChild(reader, LEO, [BORN, PARTY], NOW)).toBe('2020-09-20');
    expect(reads).toBe(1);
    reads = 0;
    expect(
      await volunteeredDateForChild(reader, { name: LEO.name, dobPrecision: 'exact' }, [BORN], NOW),
    ).toBeNull();
    expect(reads).toBe(0);
    expect(await volunteeredDateForChild(reader, { ...LEO, name: '  ' }, [BORN], NOW)).toBeNull();
  });

  it('fits Leo, born 2020-09-20, on the ActiveNet day and not on the three-date check for a boundary child', () => {
    const leo = { id: 'c-leo', dateOfBirth: '2020-09-20', dobPrecision: 'exact' as const };
    const ctx = { now: NOW, timeZone: 'America/Toronto' };
    expect(ageFitFromRule(ACTIVE_NET, leo, ctx)).toBe('in_band');
    const boundary = { id: 'c-old', dateOfBirth: '2018-03-01', dobPrecision: 'exact' as const };
    expect(ageFitFromRule(ACTIVE_NET, boundary, ctx)).toBe('in_band');
    const { asOf: _asOf, ...courseRule } = ACTIVE_NET;
    expect(ageFitFromRule(courseRule, boundary, ctx)).toBe('unknown');
  });
});
