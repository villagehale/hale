import { expect, it } from 'vitest';
import { toAreaPlaceReading } from './area-place';

it('keeps a city the area reader named, and drops a blank city', () => {
  expect(
    toAreaPlaceReading({
      city: 'Toronto',
      area: 'east end',
      region: 'Ontario',
      country: 'CA',
    }),
  ).toEqual({
    city: 'Toronto',
    area: 'east end',
    region: 'Ontario',
    country: 'CA',
  });
  expect(toAreaPlaceReading({ city: '  ' })).toBeNull();
  expect(toAreaPlaceReading({ city: null })).toBeNull();
});
