import { describe, expect, it } from 'vitest';
import { clockForInstant, shortZoneName, withZoneIfAway } from './event-clock';

const HOME = 'America/Toronto';
const HONOLULU = 'Pacific/Honolulu';
/** 2:00pm HST / 7:00pm EST on Wednesday Dec 2, 2026. */
const SWIM = new Date('2026-12-03T00:00:00.000Z');
const TRIP = { startsOn: '2026-12-01', endsOn: '2026-12-07', timeZone: HONOLULU };

describe('clockForInstant', () => {
  it('uses the destination clock for an instant on a trip day', () => {
    expect(clockForInstant(SWIM, HOME, [TRIP])).toBe(HONOLULU);
  });

  it('keeps the home clock when the family is not away', () => {
    expect(clockForInstant(SWIM, HOME, [])).toBe(HOME);
    expect(
      clockForInstant(SWIM, HOME, [
        { startsOn: '2026-12-04', endsOn: '2026-12-07', timeZone: HONOLULU },
      ]),
    ).toBe(HOME);
  });

  it('does not move the clock when the trip has no zone', () => {
    expect(clockForInstant(SWIM, HOME, [{ startsOn: '2026-12-01', endsOn: '2026-12-07' }])).toBe(
      HOME,
    );
  });
});

describe('withZoneIfAway', () => {
  it('names the destination zone on a trip-local time', () => {
    const labeled = withZoneIfAway('Wed 2:00pm', SWIM, HONOLULU, HOME);
    expect(labeled).toContain('2:00pm');
    expect(labeled).toContain(shortZoneName(SWIM, HONOLULU));
    expect(labeled).not.toContain('7');
  });

  it('leaves a home-clock label alone', () => {
    expect(withZoneIfAway('Wed 7:00pm', SWIM, HOME, HOME)).toBe('Wed 7:00pm');
  });
});
