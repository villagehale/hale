import { expect, it } from 'vitest';
import {
  catalogFeeFitsMax,
  pickConstraintMisses,
  rankPicksByConstraints,
  statedFindArea,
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

it('offers the open age-fit class closest above the budget when nothing fits the max', () => {
  const youngArtist: ActivityPick = {
    name: 'Young Artist',
    ageFit: 'Age at least 6 yrs but less than 13 yrs',
    when: 'Saturdays 9:30 AM - 10:30 AM',
    price: '$63.72',
    openings: 7,
    sourceName: 'City of Toronto',
    source: 'web',
  };
  const lightCircuit: ActivityPick = {
    name: 'Workshop: Light Circuit (Lewis Latimer)',
    ageFit: 'Age at least 6 yrs but less than 9 yrs',
    when: 'Saturdays 10:30 AM - 11:15 AM',
    price: '$5.52',
    openings: 6,
    sourceName: 'City of Toronto',
    source: 'web',
  };
  const ranked = rankPicksByConstraints([youngArtist, lightCircuit], {
    day: 'saturday',
    time: 'morning',
    maxPrice: 1,
    ageMonths: [84],
  });
  expect(ranked).toHaveLength(1);
  expect(ranked[0]?.name).toBe('Workshop: Light Circuit (Lewis Latimer)');
  expect(ranked[0]?.price).toBe('$5.52');
  expect(ranked[0]?.misses).toEqual(['price']);
});

it('offers one open age-fit alternative instead of a full wrong-age class', () => {
  const texture: ActivityPick = {
    name: 'Workshop: Winter Texture Art with Caregiver',
    ageFit: 'Age at least 3 yrs but less than 5 yrs',
    when: 'Saturdays 11:00 AM - Noon',
    price: '$7.36',
    openings: 0,
    sourceName: 'City of Toronto',
    source: 'web',
  };
  const youngArtist: ActivityPick = {
    name: 'Young Artist',
    ageFit: 'Age at least 6 yrs but less than 13 yrs',
    when: 'Saturdays 9:30 AM - 10:30 AM',
    price: '$63.72',
    openings: 7,
    sourceName: 'City of Toronto',
    source: 'web',
  };
  const ranked = rankPicksByConstraints([texture, youngArtist], {
    day: 'saturday',
    time: 'morning',
    maxPrice: 20,
    ageMonths: [84],
  });
  expect(ranked).toHaveLength(1);
  expect(ranked[0]?.name).toBe('Young Artist');
  expect(ranked[0]?.misses).toEqual(['price']);
});

it('offers a general open alternative instead of an adapted program', () => {
  const adapted: ActivityPick = {
    name: 'Adapted Young Artist',
    adapted: true,
    ageFit: 'Age at least 6 yrs but less than 13 yrs',
    when: 'Saturdays 10:00 AM - 11:00 AM',
    price: '$63.72',
    openings: 6,
    sourceName: 'City of Toronto',
    source: 'web',
  };
  const youngArtist: ActivityPick = {
    name: 'Young Artist',
    ageFit: 'Age at least 6 yrs but less than 13 yrs',
    when: 'Saturdays 9:30 AM - 10:30 AM',
    price: '$63.72',
    openings: 7,
    sourceName: 'City of Toronto',
    source: 'web',
  };
  const ranked = rankPicksByConstraints([adapted, youngArtist], {
    day: 'saturday',
    time: 'morning',
    maxPrice: 20,
    ageMonths: [84],
  });
  expect(ranked).toHaveLength(1);
  expect(ranked[0]?.name).toBe('Young Artist');
  expect(ranked[0]?.misses).toEqual(['price']);
});

it('keeps an adapted alternative when it is the only open age-fit row', () => {
  const adapted: ActivityPick = {
    name: 'Adapted Young Artist',
    adapted: true,
    ageFit: 'Age at least 6 yrs but less than 13 yrs',
    when: 'Saturdays 10:00 AM - 11:00 AM',
    price: '$63.72',
    openings: 6,
    sourceName: 'City of Toronto',
    source: 'web',
  };
  const ranked = rankPicksByConstraints([adapted], {
    day: 'saturday',
    time: 'morning',
    maxPrice: 20,
    ageMonths: [84],
  });
  expect(ranked).toHaveLength(1);
  expect(ranked[0]?.name).toBe('Adapted Young Artist');
  expect(ranked[0]?.misses).toEqual(['price']);
});

it('keeps constrained fits in input order, with open rows first', () => {
  const zebra: ActivityPick = {
    name: 'Zebra Studio',
    ageFit: 'Age at least 6 yrs but less than 10 yrs',
    when: 'Saturdays 10:00 AM - 11:00 AM',
    price: '$12.00',
    openings: 4,
    sourceName: 'City of Toronto',
    source: 'web',
  };
  const alpha: ActivityPick = {
    ...zebra,
    name: 'Alpha Studio',
    price: '$10.00',
    openings: 3,
  };
  const ranked = rankPicksByConstraints([zebra, alpha], {
    day: 'saturday',
    time: 'morning',
    maxPrice: 20,
    ageMonths: [84],
  });
  expect(ranked.map((pick) => pick.name)).toEqual(['Zebra Studio', 'Alpha Studio']);
  const fullZebra: ActivityPick = { ...zebra, openings: 0 };
  const openFirst = rankPicksByConstraints([fullZebra, alpha], {
    ageMonths: [84],
  });
  expect(openFirst.map((pick) => pick.name)).toEqual(['Alpha Studio', 'Zebra Studio']);
});

it('returns a general fit instead of an adapted fit when both meet the limits', () => {
  const adapted: ActivityPick = {
    name: 'Adapted Young Artist',
    adapted: true,
    ageFit: 'Age at least 6 yrs but less than 13 yrs',
    when: 'Saturdays 10:00 AM - 11:00 AM',
    price: '$18.00',
    openings: 6,
    sourceName: 'City of Toronto',
    source: 'web',
  };
  const youngArtist: ActivityPick = {
    name: 'Young Artist',
    ageFit: 'Age at least 6 yrs but less than 13 yrs',
    when: 'Saturdays 9:30 AM - 10:30 AM',
    price: '$18.00',
    openings: 7,
    sourceName: 'City of Toronto',
    source: 'web',
  };
  const ranked = rankPicksByConstraints([adapted, youngArtist], {
    day: 'saturday',
    time: 'morning',
    maxPrice: 20,
    ageMonths: [84],
  });
  expect(ranked.map((pick) => pick.name)).toEqual(['Young Artist']);
});

it('treats the town fallback as an unknown area', () => {
  expect(statedFindArea('Toronto', 'Toronto')).toBeNull();
  expect(statedFindArea('  toronto  ', 'Toronto')).toBeNull();
  expect(statedFindArea('east end', 'Toronto')).toBe('east end');
  expect(statedFindArea(null, 'Toronto')).toBeNull();
});

it('prefers a pricier in-area alternative over a cheaper one outside the stated area', () => {
  const east: ActivityPick = {
    name: 'East Studio',
    ageFit: 'Age at least 6 yrs but less than 13 yrs',
    when: 'Saturdays 10:00 AM - 11:00 AM',
    price: '$63.72',
    openings: 4,
    venue: 'Beaches Rec Centre',
    area: 'The Beaches',
    distanceKm: 2.1,
    sourceName: 'City of Toronto',
    source: 'web',
  };
  const west: ActivityPick = {
    name: 'West Studio',
    ageFit: 'Age at least 6 yrs but less than 13 yrs',
    when: 'Saturdays 10:30 AM - 11:30 AM',
    price: '$5.52',
    openings: 6,
    venue: 'Weston Lions Arena',
    area: 'Weston',
    distanceKm: 16.4,
    sourceName: 'City of Toronto',
    source: 'web',
  };
  const ranked = rankPicksByConstraints([west, east], {
    day: 'saturday',
    time: 'morning',
    maxPrice: 1,
    ageMonths: [84],
    statedArea: 'east end',
  });
  expect(ranked).toHaveLength(1);
  expect(ranked[0]?.name).toBe('East Studio');
  expect(ranked[0]?.price).toBe('$63.72');
  expect(ranked[0]?.misses).toEqual(['price']);
});

it('keeps the cheapest alternative when the area is unknown', () => {
  const east: ActivityPick = {
    name: 'East Studio',
    ageFit: 'Age at least 6 yrs but less than 13 yrs',
    when: 'Saturdays 10:00 AM - 11:00 AM',
    price: '$63.72',
    openings: 4,
    venue: 'Beaches Rec Centre',
    area: 'The Beaches',
    distanceKm: 2.1,
    sourceName: 'City of Toronto',
    source: 'web',
  };
  const west: ActivityPick = {
    name: 'West Studio',
    ageFit: 'Age at least 6 yrs but less than 13 yrs',
    when: 'Saturdays 10:30 AM - 11:30 AM',
    price: '$5.52',
    openings: 6,
    venue: 'Weston Lions Arena',
    area: 'Weston',
    distanceKm: 16.4,
    sourceName: 'City of Toronto',
    source: 'web',
  };
  const ranked = rankPicksByConstraints([west, east], {
    day: 'saturday',
    time: 'morning',
    maxPrice: 1,
    ageMonths: [84],
  });
  expect(ranked).toHaveLength(1);
  expect(ranked[0]?.name).toBe('West Studio');
  expect(ranked[0]?.price).toBe('$5.52');
});

it('keeps fitting results in input order when an area is stated', () => {
  const zebra: ActivityPick = {
    name: 'Zebra Studio',
    ageFit: 'Age at least 6 yrs but less than 10 yrs',
    when: 'Saturdays 10:00 AM - 11:00 AM',
    price: '$12.00',
    openings: 4,
    area: 'Weston',
    distanceKm: 16.4,
    sourceName: 'City of Toronto',
    source: 'web',
  };
  const alpha: ActivityPick = {
    ...zebra,
    name: 'Alpha Studio',
    price: '$10.00',
    openings: 3,
    area: 'The Beaches',
    distanceKm: 2.1,
  };
  const ranked = rankPicksByConstraints([zebra, alpha], {
    day: 'saturday',
    time: 'morning',
    maxPrice: 20,
    ageMonths: [84],
    statedArea: 'east end',
  });
  expect(ranked.map((pick) => pick.name)).toEqual(['Zebra Studio', 'Alpha Studio']);
  expect(ranked.every((pick) => pick.misses == null)).toBe(true);
});
