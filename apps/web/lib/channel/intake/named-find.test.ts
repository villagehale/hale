import { afterEach, expect, it, vi } from 'vitest';
import type { ActivityFindOptions, ActivityFinder } from '~/lib/channel/activity/lane';
import { resetTorontoPlaceCache } from '~/lib/channel/activity/toronto-place';
import { runNamedFind } from './named-find';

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
