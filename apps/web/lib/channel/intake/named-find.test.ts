import { afterEach, expect, it, vi } from 'vitest';
import type { ActivityFindOptions, ActivityFinder } from '~/lib/channel/activity/lane';
import { resetTorontoPlaceCache } from '~/lib/channel/activity/toronto-place';
import { namedFindLine, runNamedFind } from './named-find';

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
  expect(JSON.parse(found.lines[0] ?? '{}')).toMatchObject({ name: 'Learn to Dance' });
});

it('puts venue, distance, and area on the find line, and leaves out a class already offered', async () => {
  const offeredUrl =
    'https://ca.apm.activecommunities.com/toronto/Activity_Search/hip-hop/8?locale=en-US';
  const closerUrl =
    'https://ca.apm.activecommunities.com/toronto/Activity_Search/creative-movement/9?locale=en-US';
  let seen: ActivityFindOptions | undefined;
  const finder: ActivityFinder = {
    async find(_query, options) {
      seen = options;
      return {
        found: true,
        picks: [
          {
            name: 'Dance: Hip Hop',
            ageFit: '4 yrs',
            when: 'Saturdays',
            price: '$63.72',
            venue: 'Main Square Cmty Rec Centre',
            sourceName: 'City of Toronto',
            source: 'web',
            url: offeredUrl,
          },
          {
            name: 'Dance: Creative Movement',
            ageFit: '4 yrs',
            when: 'Tuesdays',
            price: '$62.00',
            venue: 'Jimmie Simpson Rec Centre',
            distanceKm: 1.4,
            area: 'South Riverdale',
            sourceName: 'City of Toronto',
            source: 'web',
            url: closerUrl,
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
    offered: ['Dance: Hip Hop'],
    ageMonths: [48],
    now: new Date('2026-12-14T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });

  expect(seen?.offered).toEqual(['Dance: Hip Hop']);
  expect(found.lines).toHaveLength(1);
  expect(JSON.parse(found.lines[0] ?? '{}')).toEqual(
    JSON.parse(
      namedFindLine({
        name: 'Dance: Creative Movement',
        ageFit: '4 yrs',
        when: 'Tuesdays',
        price: '$62.00',
        venue: 'Jimmie Simpson Rec Centre',
        distanceKm: 1.4,
        area: 'South Riverdale',
        sourceName: 'City of Toronto',
        source: 'web',
        url: closerUrl,
      }),
    ),
  );
  expect(found.lines[0]).not.toContain('Hip Hop');
  expect(found.lines[0]).not.toContain('Main Square');
});

it('keeps the closest already-offered class when no unused class remains', async () => {
  const hipHopUrl =
    'https://ca.apm.activecommunities.com/toronto/Activity_Search/hip-hop/8?locale=en-US';
  const finder: ActivityFinder = {
    async find() {
      return {
        found: true,
        picks: [
          {
            name: 'Dance: Hip Hop',
            ageFit: '4 yrs',
            when: 'Saturdays',
            price: '$63.72',
            venue: 'Main Square Cmty Rec Centre',
            distanceKm: 4.2,
            area: 'East End-Danforth',
            sourceName: 'City of Toronto',
            source: 'web',
            url: hipHopUrl,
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
    offered: ['Dance: Hip Hop'],
    ageMonths: [48],
    now: new Date('2026-12-14T15:00:00.000Z'),
    timeZone: 'America/Toronto',
    householdNames: [],
  });

  expect(found.lines).toHaveLength(1);
  expect(JSON.parse(found.lines[0] ?? '{}')).toMatchObject({
    name: 'Dance: Hip Hop',
    venue: 'Main Square Cmty Rec Centre',
    distanceKm: 4.2,
    area: 'East End-Danforth',
  });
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
