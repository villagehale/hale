import { describe, expect, it } from 'vitest';
import { ageFitFromRule } from './evaluate';
import { birthDateForChild, exactBirthDateIn, exactDobToStore } from './exact-birth-date';

const NOW = new Date('2026-12-13T15:00:00.000Z');
const LEO = { name: 'Leo', dateOfBirth: '2023-06-20', dobPrecision: 'derived' };

const ACTIVE_NET = {
  MinAge: 6,
  MinAgeMonths: 0,
  MaxAge: 8,
  MaxAgeMonths: 11,
  StartDateValue: '2027-03-17T00:00:00',
  asOf: 'today' as const,
};

describe('a later exact birth date', () => {
  it('reads September 20, 2020 for Leo and ignores a class date and a sibling', () => {
    expect(exactBirthDateIn('Leo was born September 20, 2020', NOW)).toBe('2020-09-20');
    expect(birthDateForChild('Leo was born September 20, 2020', 'Leo', NOW)).toBe('2020-09-20');
    expect(exactBirthDateIn('Swimming starts September 20, 2020', NOW)).toBeNull();
    expect(birthDateForChild('Maya was born September 20, 2020', 'Leo', NOW)).toBeNull();
    expect(exactBirthDateIn('Leo is 6', NOW)).toBeNull();
  });

  it('reads a Chinese birthday and a French one when they name the child', () => {
    expect(birthDateForChild('Leo的生日是2020年9月20日', 'Leo', NOW)).toBe('2020-09-20');
    expect(birthDateForChild('Leo est né le 20 septembre 2020', 'Leo', NOW)).toBe('2020-09-20');
  });

  it('stores the later exact date over a derived age, and leaves an exact row alone', () => {
    expect(
      exactDobToStore(
        LEO,
        ['Leo is 6', 'https://anc.example/207168', 'Leo was born September 20, 2020'],
        NOW,
      ),
    ).toBe('2020-09-20');
    expect(
      exactDobToStore(
        { ...LEO, dateOfBirth: '2020-09-20', dobPrecision: 'exact' },
        ['Leo was born September 20, 2020'],
        NOW,
      ),
    ).toBeNull();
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
