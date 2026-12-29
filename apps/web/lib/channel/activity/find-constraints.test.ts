import { expect, it } from 'vitest';
import {
  catalogFeeFitsMax,
  pickConstraintMisses,
  rankPicksByConstraints,
} from './find-constraints';
import type { ActivityPick } from './lane';

const SATURDAY_CARTOONING: ActivityPick = {
  name: 'Cartooning',
  ageFit: 'Age at least 6 yrs but less than 10 yrs',
  when: 'Saturdays 10:00 AM - 11:00 AM',
  price: null,
  sourceName: 'City of Toronto',
  source: 'web',
};

it('does not treat an unknown fee as within a max price', () => {
  expect(catalogFeeFitsMax(null, 20)).toBe(false);
  expect(catalogFeeFitsMax('View fee details', 20)).toBe(false);
  expect(catalogFeeFitsMax('$18.00', 20)).toBe(true);
  expect(catalogFeeFitsMax('$63.72', 20)).toBe(false);
  expect(catalogFeeFitsMax(null, null)).toBe(true);
});

it('marks an unknown fee as a price miss when the parent set a max', () => {
  expect(
    pickConstraintMisses(SATURDAY_CARTOONING, {
      day: 'saturday',
      time: 'morning',
      maxPrice: 20,
      ageMonths: [84],
    }),
  ).toEqual(['price']);
});

it('ranks a known under-cap fit above an unknown-fee row', () => {
  const known: ActivityPick = {
    ...SATURDAY_CARTOONING,
    name: 'Saturday studio',
    price: '$18.00',
  };
  const ranked = rankPicksByConstraints([SATURDAY_CARTOONING, known], {
    day: 'saturday',
    time: 'morning',
    maxPrice: 20,
    ageMonths: [84],
  });
  expect(ranked.map((pick) => pick.name)).toEqual(['Saturday studio']);
  expect(ranked[0]?.misses).toBeUndefined();
});

it('returns an unknown-fee row as a miss when nothing confirmed fits the max', () => {
  const ranked = rankPicksByConstraints([SATURDAY_CARTOONING], {
    day: 'saturday',
    time: 'morning',
    maxPrice: 20,
    ageMonths: [84],
  });
  expect(ranked).toHaveLength(1);
  expect(ranked[0]?.misses).toEqual(['price']);
});
