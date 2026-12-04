import { describe, expect, it } from 'vitest';
import type { RecMorningWhere } from '~/lib/channel/rec-morning/match';
import { registrationDateHandedToTurn } from './registration-date-handed';

const MILTON: RecMorningWhere = {
  municipality: 'milton',
  postal: 'L9T',
  timeZone: 'America/Toronto',
};

const window = { opensFor: 'Tue Dec 1, 7:00 a.m.' };

describe('registrationDateHandedToTurn', () => {
  it('is false when an opening ask was handed no window', () => {
    expect(
      registrationDateHandedToTurn({
        audience: 'direct',
        parentBody: 'when does winter swim registration open?',
        windows: [],
        where: MILTON,
      }),
    ).toBe(false);
  });

  it('is true when that ask was handed a window', () => {
    expect(
      registrationDateHandedToTurn({
        audience: 'direct',
        parentBody: 'when does winter swim registration open?',
        windows: [window],
        where: MILTON,
      }),
    ).toBe(true);
  });

  it('is false when a reminder ask has no window to stand on', () => {
    expect(
      registrationDateHandedToTurn({
        audience: 'direct',
        parentBody: 'can you remind me before it opens?',
        windows: [],
        where: MILTON,
      }),
    ).toBe(false);
  });

  it('stays unset for a find that is not an opening ask', () => {
    expect(
      registrationDateHandedToTurn({
        audience: 'direct',
        parentBody: 'find me swim classes near the pool',
        windows: [],
        where: MILTON,
      }),
    ).toBeUndefined();
  });

  it('stays unset in a group', () => {
    expect(
      registrationDateHandedToTurn({
        audience: 'group',
        parentBody: 'when does winter swim registration open?',
        windows: [],
        where: MILTON,
      }),
    ).toBeUndefined();
  });
});
