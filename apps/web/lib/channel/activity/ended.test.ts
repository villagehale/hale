import { describe, expect, it } from 'vitest';
import type { ActivityQuery } from './deidentify';
import { endedToday, lastClockMinutes, withoutEndedToday } from './ended';

const SUNDAY_NIGHT: ActivityQuery = {
  subject: 'free things for kids',
  window: 'today',
  town: 'Honolulu',
  stage: 'toddler',
  today: '2026-12-06 (Sunday)',
  localTime: '21:45',
};

describe('lastClockMinutes', () => {
  it('reads am/pm ranges, the end time last', () => {
    expect(lastClockMinutes('Sunday, December 6, 10:30 am - 11:30 am')).toBe(11 * 60 + 30);
    expect(lastClockMinutes('10:30 - 11:30 a.m.')).toBe(11 * 60 + 30);
    expect(lastClockMinutes('7 to 8 pm')).toBe(20 * 60);
    expect(lastClockMinutes('12:15 pm')).toBe(12 * 60 + 15);
  });
  it('reads 24-hour and French clocks only when they cannot be morning-or-afternoon', () => {
    expect(lastClockMinutes('Sun 14:00 to 16:30')).toBe(16 * 60 + 30);
    expect(lastClockMinutes('dimanche 10 h 30')).toBe(10 * 60 + 30);
    expect(lastClockMinutes('Sat, Nov 14, 1:00 to 3:00')).toBeNull();
    expect(lastClockMinutes('Saturdays, times not posted')).toBeNull();
  });
});

describe('endedToday', () => {
  it('drops the Preview miss: a 10:30 am storytime offered at 9:45 PM the same day', () => {
    expect(endedToday({ when: 'Sunday, December 6, 10:30 am - 11:30 am' }, SUNDAY_NIGHT)).toBe(
      true,
    );
  });
  it('keeps a pick later today, and one on another day', () => {
    expect(endedToday({ when: 'Dec 6, 10:00 pm' }, SUNDAY_NIGHT)).toBe(false);
    expect(
      endedToday(
        { when: 'Saturday, Dec 12, 10:30 am' },
        { ...SUNDAY_NIGHT, window: 'this winter' },
      ),
    ).toBe(false);
  });
  it('keeps a weekly class when the ask is not about today', () => {
    expect(
      endedToday({ when: 'Sundays 10:30 am' }, { ...SUNDAY_NIGHT, window: 'this winter' }),
    ).toBe(false);
  });
  it('drops a weekly session that already ended when the ask is about today', () => {
    expect(endedToday({ when: 'Sundays 10:30 - 11:30 am' }, SUNDAY_NIGHT)).toBe(true);
  });
  it('does nothing without the family clock or a stated time', () => {
    const { localTime: _, ...noClock } = SUNDAY_NIGHT;
    expect(endedToday({ when: 'Dec 6, 10:30 am' }, noClock)).toBe(false);
    expect(endedToday({ when: null }, SUNDAY_NIGHT)).toBe(false);
    expect(endedToday({ when: 'Today, all day' }, SUNDAY_NIGHT)).toBe(false);
  });
  it('withoutEndedToday keeps order and the rest', () => {
    const picks = [
      { name: 'a', when: 'Dec 6, 10:30 am' },
      { name: 'b', when: 'Dec 6, 10:00 pm' },
    ];
    expect(withoutEndedToday(picks, SUNDAY_NIGHT).map((p) => p.name)).toEqual(['b']);
  });
});
