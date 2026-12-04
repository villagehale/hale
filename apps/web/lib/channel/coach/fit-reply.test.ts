import { describe, expect, it } from 'vitest';
import {
  AGE_FIT_VIOLATION,
  EMPTY_WEEK_VIOLATION,
  ageFitViolation,
  emptyWeekViolation,
} from './fit-reply';

const KIDS = [
  { name: 'Mina', ageMonths: 12 },
  { name: 'Jonah', ageMonths: 36 },
];

describe('age fit', () => {
  it('refuses ages 2 to 4 as the plan for a 1-year-old and a 3-year-old', () => {
    expect(ageFitViolation('Parent and tot swim is ages 2–4 on Saturdays.', KIDS)).toBe(
      AGE_FIT_VIOLATION,
    );
    expect(ageFitViolation('There is a class for ages 2 to 4.', KIDS)).toBe(AGE_FIT_VIOLATION);
  });

  it('accepts the same band when the reply says the 1-year-old is left out', () => {
    expect(
      ageFitViolation('Ages 2 to 4 does not fit the 1-year-old. Jonah could go.', KIDS),
    ).toBeNull();
  });

  it('accepts a band both children fit', () => {
    expect(ageFitViolation('Story time is ages 1 to 3.', KIDS)).toBeNull();
  });
});

describe('an empty week', () => {
  it('refuses a dead end', () => {
    expect(emptyWeekViolation('Nothing swim-wise starts this week.')).toBe(EMPTY_WEEK_VIOLATION);
  });

  it('accepts a next step in the same breath or the next sentence', () => {
    expect(
      emptyWeekViolation('Nothing swim-wise starts this week. The next session starts in January.'),
    ).toBeNull();
    expect(
      emptyWeekViolation("Nothing starts this week, so I'll keep an eye out for an opening."),
    ).toBeNull();
  });

  it('accepts a find that is already named', () => {
    expect(
      emptyWeekViolation('Nothing else this week besides story time Saturday at 10:30.'),
    ).toBeNull();
  });
});
