import { afterEach, expect, it, vi } from 'vitest';
import type { ActivityFindOptions, ActivityFinder } from '~/lib/channel/activity/lane';
import { resetTorontoPlaceCache } from '~/lib/channel/activity/toronto-place';
import {
  linesNamedInReply,
  namedFindLine,
  offeredKeysFromFindLines,
  runNamedFind,
} from './named-find';

it('seeds an unnamed constrained class search with the week subject, not the catalog program', async () => {
  let seenSubject: string | undefined;
  const finder: ActivityFinder = {
    async find(query) {
      seenSubject = query.subject;
      return { found: true, picks: [] };
    },
  };
  const found = await runNamedFind({
    finder,
    town: 'Toronto',
    keyword: null,
    keywords: [],
    window: 'saturday',
    day: 'saturday',
    timeOfDay: 'morning',
    maxPrice: 20,
    ageMonths: [84],
    now: new Date('2026-12-29T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.subject).not.toBe('keyword');
  expect(seenSubject).not.toBe('keyword');
  expect(found.subject).toMatch(/kids week/i);
});

it('reads the keyword catalog for an unnamed search with a named day', async () => {
  let seenCatalog: string | undefined;
  let seenDay: string | null | undefined;
  const finder: ActivityFinder = {
    async find(_query, options) {
      seenCatalog = options?.toronto?.catalog;
      seenDay = options?.toronto?.day;
      return { found: true, picks: [] };
    },
  };
  await runNamedFind({
    finder,
    town: 'Toronto',
    keyword: null,
    keywords: [],
    window: 'saturday',
    day: 'saturday',
    timeOfDay: 'morning',
    maxPrice: 20,
    ageMonths: [84],
    now: new Date('2026-12-29T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(seenCatalog).toBe('keyword');
  expect(seenDay).toBe('saturday');
});

it('keeps the unnamed week search when no day is named', async () => {
  let seenToronto: unknown;
  const finder: ActivityFinder = {
    async find(_query, options) {
      seenToronto = options?.toronto;
      return { found: true, picks: [] };
    },
  };
  await runNamedFind({
    finder,
    town: 'Toronto',
    keyword: null,
    keywords: [],
    window: null,
    maxPrice: 20,
    ageMonths: [84],
    now: new Date('2026-12-29T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(seenToronto).toBeUndefined();
});

it('offers the finder pick closest above the max when no returned class fits the budget', async () => {
  const finder: ActivityFinder = {
    async find() {
      return {
        found: true,
        picks: [
          {
            name: 'Badminton',
            ageFit: 'Age at least 6 yrs but less than 13 yrs',
            when: 'Saturdays 10:00 AM - 11:00 AM',
            price: '$63.72',
            openings: 5,
            sourceName: 'City of Toronto',
            source: 'web',
          },
          {
            name: 'Workshop: Light Circuit (Lewis Latimer)',
            ageFit: 'Age at least 6 yrs but less than 9 yrs',
            when: 'Saturdays 10:30 AM - 11:15 AM',
            price: '$5.52',
            openings: 6,
            sourceName: 'City of Toronto',
            source: 'web',
          },
        ],
      };
    },
  };
  const found = await runNamedFind({
    finder,
    town: 'Toronto',
    keyword: null,
    keywords: [],
    window: 'saturday',
    day: 'saturday',
    timeOfDay: 'morning',
    maxPrice: 1,
    ageMonths: [84],
    now: new Date('2026-12-29T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.search?.empty).toBe(true);
  expect(found.lines).toHaveLength(1);
  const row = JSON.parse(found.lines[0] ?? '{}') as {
    name?: string;
    price?: string;
    misses?: string[];
  };
  expect(row.name).toBe('Workshop: Light Circuit (Lewis Latimer)');
  expect(row.price).toBe('$5.52');
  expect(row.misses).toEqual(['price']);
});

it('prefers a pricier in-area finder alternative over a cheaper one outside the stated area', async () => {
  const finder: ActivityFinder = {
    async find() {
      return {
        found: true,
        picks: [
          {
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
          },
          {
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
          },
        ],
      };
    },
  };
  const found = await runNamedFind({
    finder,
    town: 'Toronto',
    near: 'east end',
    keyword: null,
    keywords: [],
    window: 'saturday',
    day: 'saturday',
    timeOfDay: 'morning',
    maxPrice: 1,
    ageMonths: [84],
    now: new Date('2026-12-29T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.search?.empty).toBe(true);
  expect(found.lines).toHaveLength(1);
  const row = JSON.parse(found.lines[0] ?? '{}') as { name?: string; price?: string };
  expect(row.name).toBe('East Studio');
  expect(row.price).toBe('$63.72');
});

it('puts the out-of-area alternative area or venue on the line the model sees', async () => {
  const finder: ActivityFinder = {
    async find() {
      return {
        found: true,
        picks: [
          {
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
          },
          {
            name: 'Farther West Studio',
            ageFit: 'Age at least 6 yrs but less than 13 yrs',
            when: 'Saturdays 11:00 AM - 12:00 PM',
            price: '$8.10',
            openings: 3,
            venue: 'Etobicoke Olympium',
            area: 'Etobicoke',
            distanceKm: 18.2,
            sourceName: 'City of Toronto',
            source: 'web',
          },
        ],
      };
    },
  };
  const found = await runNamedFind({
    finder,
    town: 'Toronto',
    near: 'east end',
    keyword: null,
    keywords: [],
    window: 'saturday',
    day: 'saturday',
    timeOfDay: 'morning',
    maxPrice: 1,
    ageMonths: [84],
    now: new Date('2026-12-29T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.search?.empty).toBe(true);
  expect(found.lines).toHaveLength(1);
  const row = JSON.parse(found.lines[0] ?? '{}') as {
    name?: string;
    venue?: string;
    area?: string;
    misses?: string[];
  };
  expect(row.name).toBe('West Studio');
  expect(row.misses).toEqual(['price']);
  expect(Boolean(row.area?.trim() || row.venue?.trim())).toBe(true);
  expect(row.area).toBe('Weston');
  expect(row.venue).toBe('Weston Lions Arena');
});

it('keeps the cheapest finder alternative when the area is unknown', async () => {
  const finder: ActivityFinder = {
    async find() {
      return {
        found: true,
        picks: [
          {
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
          },
          {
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
          },
        ],
      };
    },
  };
  const found = await runNamedFind({
    finder,
    town: 'Toronto',
    keyword: null,
    keywords: [],
    window: 'saturday',
    day: 'saturday',
    timeOfDay: 'morning',
    maxPrice: 1,
    ageMonths: [84],
    now: new Date('2026-12-29T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.lines).toHaveLength(1);
  const row = JSON.parse(found.lines[0] ?? '{}') as { name?: string; price?: string };
  expect(row.name).toBe('West Studio');
  expect(row.price).toBe('$5.52');
});

it('keeps an already-shown closer alternative when Saturday under $1 fits nothing', async () => {
  const finder: ActivityFinder = {
    async find() {
      return {
        found: true,
        picks: [
          {
            name: 'Basketball',
            ageFit: 'Age at least 6 yrs but less than 13 yrs',
            when: 'Saturdays 10:00 AM - 11:00 AM',
            price: '$27.78',
            openings: 5,
            venue: 'East York Cmty Centre',
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/basketball/208197?locale=en-US',
          },
          {
            name: 'Workshop: Light Circuit (Lewis Latimer)',
            ageFit: 'Age at least 6 yrs but less than 9 yrs',
            when: 'Saturdays 10:30 AM - 11:15 AM',
            price: '$5.52',
            openings: 6,
            venue: 'Toronto Pan Am Sports Centre',
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/class/205724?locale=en-US',
          },
        ],
      };
    },
  };
  const found = await runNamedFind({
    finder,
    town: 'Toronto',
    keyword: null,
    keywords: [],
    window: 'saturday',
    day: 'saturday',
    timeOfDay: 'morning',
    maxPrice: 1,
    offered: ['Workshop: Light Circuit (Lewis Latimer) @ Toronto Pan Am Sports Centre'],
    ageMonths: [84],
    now: new Date('2026-12-29T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.search?.empty).toBe(true);
  expect(found.lines).toHaveLength(1);
  const row = JSON.parse(found.lines[0] ?? '{}') as {
    name?: string;
    price?: string;
    misses?: string[];
    alreadyShown?: boolean;
  };
  expect(row.name).toBe('Workshop: Light Circuit (Lewis Latimer)');
  expect(row.price).toBe('$5.52');
  expect(row.misses).toEqual(['price']);
  expect(row.alreadyShown).toBe(true);
});

it('still skips an already-shown class when an unused Saturday class fits', async () => {
  const finder: ActivityFinder = {
    async find() {
      return {
        found: true,
        picks: [
          {
            name: 'Workshop: Light Circuit (Lewis Latimer)',
            ageFit: 'Age at least 6 yrs but less than 9 yrs',
            when: 'Saturdays 10:30 AM - 11:15 AM',
            price: '$5.52',
            openings: 6,
            venue: 'Toronto Pan Am Sports Centre',
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/class/205724?locale=en-US',
          },
          {
            name: 'Art Studio Drawing',
            ageFit: 'Age at least 6 yrs but less than 13 yrs',
            when: 'Saturdays 10:00 AM - 11:00 AM',
            price: '$12.00',
            openings: 4,
            venue: 'East York Cmty Centre',
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/drawing/204611?locale=en-US',
          },
        ],
      };
    },
  };
  const found = await runNamedFind({
    finder,
    town: 'Toronto',
    keyword: null,
    keywords: [],
    window: 'saturday',
    day: 'saturday',
    timeOfDay: 'morning',
    maxPrice: 20,
    offered: ['Workshop: Light Circuit (Lewis Latimer) @ Toronto Pan Am Sports Centre'],
    ageMonths: [84],
    now: new Date('2026-12-29T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.lines.some((line) => line.includes('Art Studio Drawing'))).toBe(true);
  expect(found.lines.some((line) => line.includes('Light Circuit'))).toBe(false);
});

it('marks a price-miss alternative as an empty fit so the reply can say nothing fits', async () => {
  const finder: ActivityFinder = {
    async find() {
      return {
        found: true,
        picks: [
          {
            name: 'Young Artist',
            ageFit: 'Age at least 6 yrs but less than 13 yrs',
            when: 'Saturdays 9:30 AM - 10:30 AM',
            price: '$63.72',
            openings: 7,
            sourceName: 'City of Toronto',
            source: 'web',
            misses: ['price'],
          },
        ],
      };
    },
  };
  const found = await runNamedFind({
    finder,
    town: 'Toronto',
    keyword: null,
    keywords: [],
    window: 'saturday',
    day: 'saturday',
    timeOfDay: 'morning',
    maxPrice: 20,
    ageMonths: [84],
    now: new Date('2026-12-29T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.search?.empty).toBe(true);
  expect(found.lines).toHaveLength(1);
  expect(JSON.parse(found.lines[0] ?? '{}').misses).toEqual(['price']);
});

it('ranks a cold-start find from the area the family named', async () => {
  let seen: ActivityFindOptions | undefined;
  const finder: ActivityFinder = {
    async find(_query, options) {
      seen = options;
      return {
        found: true,
        picks: [
          {
            name: 'Learn to Dance',
            ageFit: '4 yrs',
            when: 'Saturdays',
            price: null,
            openings: 2,
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/learn-to-dance/1',
          },
        ],
      };
    },
  };

  const found = await runNamedFind({
    finder,
    town: 'Toronto',
    near: 'east end',
    keyword: 'dance',
    window: null,
    ageMonths: [48],
    now: new Date('2026-12-14T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });

  expect(found.status).toBe('picks');
  expect(seen?.near).toBe('east end');
  expect(seen?.locate).toEqual(expect.any(Function));
});

it('passes exclude, cheap, and short-commitment constraints to the Toronto catalog', async () => {
  let seen: ActivityFindOptions | undefined;
  const finder: ActivityFinder = {
    async find(_query, options) {
      seen = options;
      return { found: true, picks: [] };
    },
  };
  await runNamedFind({
    finder,
    town: 'Toronto',
    near: 'east end',
    keyword: 'dance',
    window: null,
    exclude: ['ballet'],
    preferCheap: true,
    shortCommitment: true,
    ageMonths: [48],
    now: new Date('2026-12-14T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(seen?.toronto?.exclude).toEqual(['ballet']);
  expect(seen?.toronto?.preferCheap).toBe(true);
  expect(seen?.toronto?.shortCommitment).toBe(true);
});

it('puts venue, distance, area, and the requested activity on a find line', () => {
  expect(
    JSON.parse(
      namedFindLine(
        {
          name: 'Piano Lessons',
          ageFit: '6 yrs',
          when: 'Tuesdays 4:30 PM',
          price: '$70.00',
          venue: 'East York Community Centre',
          distanceKm: 2.4,
          area: 'East York',
          sourceName: 'City of Toronto',
          source: 'web',
        },
        'piano',
      ),
    ),
  ).toEqual({
    name: 'Piano Lessons',
    requested: 'piano',
    ageFit: '6 yrs',
    when: 'Tuesdays 4:30 PM',
    venue: 'East York Community Centre',
    distanceKm: 2.4,
    area: 'East York',
    price: '$70.00',
  });
});

it('passes time of day, midday, and already-offered classes to the catalog', async () => {
  let seen: ActivityFindOptions | undefined;
  const finder: ActivityFinder = {
    async find(_query, options) {
      seen = options;
      return {
        found: true,
        picks: [
          {
            name: 'Drum Circle',
            ageFit: '6 yrs',
            when: 'Tuesdays 4:30 PM',
            price: '$40.00',
            venue: 'East York',
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/drum/1',
          },
          {
            name: 'Making Music',
            ageFit: '6 yrs',
            when: 'Thursdays 6:00 PM',
            price: '$63.72',
            venue: 'Hilltop',
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/music/2',
          },
        ],
      };
    },
  };
  const found = await runNamedFind({
    finder,
    town: 'Toronto',
    near: 'York Mills and Bayview',
    keyword: 'drum',
    window: null,
    timeOfDay: 'late_afternoon',
    avoidMidday: true,
    offered: ['Making Music'],
    ageMonths: [72],
    now: new Date('2026-12-14T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(seen?.toronto?.time).toBe('late_afternoon');
  expect(seen?.toronto?.avoidMidday).toBe(true);
  expect(seen?.offered).toEqual(['Making Music']);
  expect(found.lines).toHaveLength(1);
  expect(JSON.parse(found.lines[0] ?? '{}')).toMatchObject({
    name: 'Drum Circle',
    requested: 'drum',
    venue: 'East York',
  });
});

it('keeps a piano class when the finder also returned a different activity', async () => {
  const finder: ActivityFinder = {
    async find() {
      return {
        found: true,
        picks: [
          {
            name: 'Making Music',
            ageFit: '6 yrs',
            when: 'Thursdays',
            price: null,
            sourceName: 'City of Toronto',
            source: 'web',
          },
          {
            name: 'Piano Lessons',
            ageFit: '6 yrs',
            when: 'Tuesdays',
            price: null,
            sourceName: 'City of Toronto',
            source: 'web',
          },
        ],
      };
    },
  };
  const found = await runNamedFind({
    finder,
    town: 'Toronto',
    keyword: 'piano',
    window: null,
    ageMonths: [72],
    now: new Date('2026-12-14T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.lines.map((line) => JSON.parse(line).name)).toEqual(['Piano Lessons']);
});

it('stores the offered class as that venue or page, and keeps a later unused venue', async () => {
  const beaches = namedFindLine(
    {
      name: 'Making Music',
      ageFit: 'ages 3-5',
      when: 'Saturdays 9:30 AM',
      price: '$63.72',
      venue: 'Beaches Rec Centre',
      sourceName: 'City of Toronto',
      source: 'web',
      url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/making-music/215455?locale=en-US',
    },
    'music',
  );
  const parkway = namedFindLine(
    {
      name: 'Making Music',
      ageFit: 'ages 3-5',
      when: 'Saturdays 1:00 PM',
      price: '$63.72',
      venue: 'Parkway Forest Cmty Centre',
      sourceName: 'City of Toronto',
      source: 'web',
      url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/making-music/214445?locale=en-US',
    },
    'music',
  );
  const offered = offeredKeysFromFindLines([beaches]);
  expect(offered).toContain('Making Music @ Beaches Rec Centre');
  expect(offered.some((key) => key.startsWith('link-'))).toBe(true);
  expect(offered).not.toContain('Making Music');

  const named = linesNamedInReply('Making Music at Beaches Rec Centre is the one I found.', [
    beaches,
    parkway,
  ]);
  expect(named).toEqual([beaches]);

  const finder: ActivityFinder = {
    async find() {
      return {
        found: true,
        picks: [
          {
            name: 'Making Music',
            ageFit: 'ages 3-5',
            when: 'Saturdays 9:30 AM',
            price: '$63.72',
            venue: 'Beaches Rec Centre',
            distanceKm: 8.6,
            area: 'The Beaches',
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/making-music/215455?locale=en-US',
          },
          {
            name: 'Making Music',
            ageFit: 'ages 3-5',
            when: 'Saturdays 1:00 PM',
            price: '$63.72',
            venue: 'Parkway Forest Cmty Centre',
            distanceKm: 4.9,
            area: 'Henry Farm',
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/making-music/214445?locale=en-US',
          },
        ],
      };
    },
  };
  const found = await runNamedFind({
    finder,
    town: 'Toronto',
    near: 'York Mills',
    keyword: 'music',
    window: null,
    offered,
    ageMonths: [60],
    now: new Date('2026-12-25T23:01:26.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.lines.map((line) => JSON.parse(line))).toEqual([
    expect.objectContaining({
      name: 'Making Music',
      venue: 'Parkway Forest Cmty Centre',
      distanceKm: 4.9,
      area: 'Henry Farm',
    }),
  ]);
});

const makingMusicBeaches = {
  name: 'Making Music',
  ageFit: 'ages 3-5',
  when: 'Saturdays 9:30 AM',
  price: '$63.72',
  venue: 'Beaches Rec Centre',
  distanceKm: 8.6,
  area: 'The Beaches',
  sourceName: 'City of Toronto',
  source: 'web' as const,
  url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/making-music/215455?locale=en-US',
};
const makingMusicParkway = {
  ...makingMusicBeaches,
  when: 'Saturdays 1:00 PM',
  venue: 'Parkway Forest Cmty Centre',
  distanceKm: 4.9,
  area: 'Henry Farm',
  url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/making-music/214445?locale=en-US',
};

function makingMusicFinder(): ActivityFinder {
  return {
    async find() {
      return { found: true, picks: [makingMusicBeaches, makingMusicParkway] };
    },
  };
}

it('on a too-far follow-up, a name-only stored offer keeps only the closer unused venue', async () => {
  const found = await runNamedFind({
    finder: makingMusicFinder(),
    town: 'Toronto',
    near: 'York Mills',
    keyword: 'music',
    window: null,
    offered: ['Making Music'],
    tooFar: true,
    priorFindLines: [
      namedFindLine(makingMusicBeaches, 'music'),
      namedFindLine(makingMusicParkway, 'music'),
    ],
    priorReply: 'Closest to drums is Making Music at Beaches Rec Centre .',
    ageMonths: [60],
    now: new Date('2026-12-25T23:01:26.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.lines.map((line) => JSON.parse(line))).toEqual([
    expect.objectContaining({
      name: 'Making Music',
      venue: 'Parkway Forest Cmty Centre',
      distanceKm: 4.9,
      area: 'Henry Farm',
    }),
  ]);
});

it('does not hide the same class name at another venue when the parent asks for another nearby option', async () => {
  const found = await runNamedFind({
    finder: makingMusicFinder(),
    town: 'Toronto',
    near: 'York Mills',
    keyword: 'music',
    window: null,
    offered: ['Making Music'],
    tooFar: false,
    priorFindLines: [
      namedFindLine(makingMusicBeaches, 'music'),
      namedFindLine(makingMusicParkway, 'music'),
    ],
    priorReply: 'Closest to drums is Making Music at Beaches Rec Centre .',
    ageMonths: [60],
    now: new Date('2026-12-25T23:01:26.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.lines.map((line) => JSON.parse(line).venue)).toEqual([
    'Beaches Rec Centre',
    'Parkway Forest Cmty Centre',
  ]);
});

it('does not hand Making Music to a drum or piano find', async () => {
  const finder: ActivityFinder = {
    async find() {
      return {
        found: true,
        picks: [
          {
            name: 'Making Music',
            ageFit: '6 yrs',
            when: 'Thursdays',
            price: '$63.72',
            sourceName: 'City of Toronto',
            source: 'web',
          },
        ],
      };
    },
  };
  const drum = await runNamedFind({
    finder,
    town: 'Toronto',
    keyword: 'drum',
    window: null,
    ageMonths: [72],
    now: new Date('2026-12-14T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(drum.lines).toEqual([]);
  expect(drum.status).toBe('empty');
  const piano = await runNamedFind({
    finder,
    town: 'Toronto',
    keyword: 'piano',
    window: null,
    ageMonths: [72],
    now: new Date('2026-12-14T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(piano.lines).toEqual([]);
  expect(piano.status).toBe('empty');
});

it('still keeps Tiny Gym when a gymnastics search returns that name', async () => {
  const finder: ActivityFinder = {
    async find() {
      return {
        found: true,
        picks: [
          {
            name: 'Tiny Gym',
            ageFit: '2 yrs',
            when: 'Saturdays',
            price: null,
            sourceName: 'City of Toronto',
            source: 'web',
          },
        ],
      };
    },
  };
  const found = await runNamedFind({
    finder,
    town: 'Toronto',
    keyword: 'gymnastics',
    window: null,
    ageMonths: [30],
    now: new Date('2026-12-14T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.lines.map((line) => JSON.parse(line).name)).toEqual(['Tiny Gym']);
});

it('searches age and a city when no activity was named', async () => {
  let seen:
    | { queryTown: string | null; ageMonths?: readonly number[]; toronto?: unknown }
    | undefined;
  const finder: ActivityFinder = {
    async find(query, options) {
      seen = { queryTown: query.town, ageMonths: options?.ageMonths, toronto: options?.toronto };
      return {
        found: true,
        picks: [
          {
            name: 'Toddler Gym',
            ageFit: '12-24 months',
            when: 'Tuesdays',
            price: '$55.00',
            openings: 3,
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/toddler-gym/3',
          },
        ],
      };
    },
  };
  const found = await runNamedFind({
    finder,
    town: 'Toronto',
    near: 'east end',
    keyword: null,
    keywords: [],
    window: null,
    ageMonths: [15],
    now: new Date('2026-12-14T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.status).toBe('picks');
  expect(found.lines[0]).toContain('Toddler Gym');
  expect(seen?.queryTown).toBe('Toronto');
  expect(seen?.ageMonths).toEqual([15]);
  expect(seen?.toronto).toBeUndefined();
});

afterEach(() => {
  resetTorontoPlaceCache();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('locates a Toronto rec centre from the city facility list when Places misses it', async () => {
  vi.stubEnv('GOOGLE_MAPS_API_KEY', '');
  vi.stubEnv('NEXT_PUBLIC_GOOGLE_MAPS_API_KEY', '');
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('FeatureServer/77/query')) {
      return {
        ok: true,
        json: async () => ({
          features: [
            {
              attributes: {
                ASSET_NAME: 'S.H. ARMSTRONG COMMUNITY RECREATION CENTRE',
                LATITUDE: 43.66590349,
                LONGITUDE: -79.3228166065,
              },
            },
            {
              attributes: {
                ASSET_NAME: 'FAIRMOUNT PARK COMMUNITY CENTRE',
                LATITUDE: 43.6766857442,
                LONGITUDE: -79.3149233158,
              },
            },
          ],
        }),
      };
    }
    if (url.includes('neighbourhoods-4326.geojson')) {
      return {
        ok: true,
        json: async () => ({
          features: [
            {
              properties: { AREA_NAME: 'East End-Danforth' },
              geometry: {
                type: 'Polygon',
                coordinates: [
                  [
                    [-79.31, 43.67],
                    [-79.29, 43.67],
                    [-79.29, 43.69],
                    [-79.31, 43.69],
                    [-79.31, 43.67],
                  ],
                ],
              },
            },
          ],
        }),
      };
    }
    return { ok: true, json: async () => ({ places: [] }) };
  });

  let locate: ActivityFindOptions['locate'];
  const finder: ActivityFinder = {
    async find(_query, options) {
      locate = options?.locate;
      return { found: true, picks: [] };
    },
  };
  await runNamedFind({
    finder,
    town: 'Toronto',
    near: 'east end',
    keyword: 'dance',
    window: null,
    ageMonths: [48],
    now: new Date('2026-12-14T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  const armstrong = await locate?.('S.H. Armstrong Cmty Rec Centre');
  const eastEnd = await locate?.('east end');
  const missed = await locate?.('Unknown Hall');
  expect(armstrong?.lat).toBeCloseTo(43.6659, 3);
  expect(armstrong?.lng).toBeCloseTo(-79.3228, 3);
  expect(eastEnd).not.toBeNull();
  expect(missed).toBeNull();
});

it('searches a city outside Toronto instead of refusing the town', async () => {
  let seenTown: string | null | undefined;
  const finder: ActivityFinder = {
    async find(query) {
      seenTown = query.town;
      return {
        found: true,
        picks: [
          {
            name: 'Mississauga Music',
            ageFit: '3 yrs',
            when: 'Thursdays',
            price: '$40.00',
            openings: 2,
            sourceName: 'City of Mississauga',
            source: 'web',
            url: 'https://www.mississauga.ca/recreation/music',
          },
        ],
      };
    },
  };
  const found = await runNamedFind({
    finder,
    town: 'Mississauga',
    keyword: 'music',
    window: null,
    ageMonths: [36],
    now: new Date('2026-12-14T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(found.status).toBe('picks');
  expect(found.catalogOutside).toBeNull();
  expect(seenTown).toBe('Mississauga');
  expect(found.lines[0]).toContain('Mississauga Music');
});

it('passes a weekend window and a declined class name to the Toronto catalog', async () => {
  let seen: ActivityFindOptions | undefined;
  let seenWindow: string | null | undefined;
  const finder: ActivityFinder = {
    async find(query, options) {
      seen = options;
      seenWindow = query.window;
      return { found: true, picks: [] };
    },
  };
  await runNamedFind({
    finder,
    town: 'Toronto',
    keyword: 'swim',
    window: 'weekend',
    exclude: ['Guardian Swim 1'],
    ageMonths: [48],
    now: new Date('2026-12-14T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(seenWindow).toBe('weekend');
  expect(seen?.toronto?.days).toBe('weekend');
  expect(seen?.toronto?.exclude).toEqual(['Guardian Swim 1']);
  expect(seen?.exclude).toEqual(['Guardian Swim 1']);
  expect(seen?.days).toBe('weekend');
});

it('passes a July window through to the Toronto catalog', async () => {
  let seen: ActivityFindOptions | undefined;
  let seenWindow: string | null | undefined;
  const finder: ActivityFinder = {
    async find(query, options) {
      seen = options;
      seenWindow = query.window;
      return { found: true, picks: [] };
    },
  };
  await runNamedFind({
    finder,
    town: 'Toronto',
    keyword: 'camp',
    window: 'july',
    ageMonths: [72],
    now: new Date('2026-12-14T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });
  expect(seenWindow).toBe('july');
  expect(seen?.toronto?.window).toBe('july');
  expect(seen?.toronto?.catalog).toBe('keyword');
});

it('drops a live pick whose published month is outside the July window', async () => {
  const finder: ActivityFinder = {
    async find() {
      return {
        found: true,
        picks: [
          {
            name: 'Winter STEM Camp',
            ageFit: '6 yrs',
            when: 'December 21 to 24',
            price: '$619.05',
            sourceName: 'Sparks Academy',
            source: 'web',
            url: 'https://example.com/winter-stem',
          },
          {
            name: 'Outdoor Summer Day Camp',
            ageFit: '6 yrs',
            when: 'July 5 to August 27',
            price: '$500.00',
            sourceName: 'Sunhouse Camps',
            source: 'web',
            url: 'https://www.sunhousecamps.com/camps',
          },
        ],
      };
    },
  };
  const found = await runNamedFind({
    finder,
    town: 'Vancouver',
    keyword: 'camp',
    window: 'july',
    ageMonths: [72],
    now: new Date('2026-12-14T15:00:00.000Z'),
    timeZone: 'America/Vancouver',
    householdNames: [],
  });
  expect(found.lines.join('\n')).toContain('Outdoor Summer Day Camp');
  expect(found.lines.join('\n')).not.toContain('Winter STEM Camp');
});
