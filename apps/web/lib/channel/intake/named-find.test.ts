import { expect, it } from 'vitest';
import type { ActivityFindOptions, ActivityFinder } from '~/lib/channel/activity/lane';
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
