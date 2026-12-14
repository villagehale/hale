import { afterEach, expect, it, vi } from 'vitest';
import type { ActivityQuery } from '~/lib/channel/activity/deidentify';
import type { ActivityFinder } from '~/lib/channel/activity/lane';
import { NAMED_FIND_ACK_MS, NAMED_FIND_BUDGET_MS, runNamedFind } from './named-find';

afterEach(() => {
  vi.useRealTimers();
});

const CITIES = [
  'Toronto',
  'Mississauga',
  'Brampton',
  'Vaughan',
  'Markham',
  'Richmond Hill',
  'Oakville',
  'Burlington',
  'Milton',
  'Halton Hills',
  'Caledon',
  'Pickering',
  'Ajax',
  'Whitby',
  'Oshawa',
  'Newmarket',
  'Aurora',
  'Hamilton',
  'Kingston',
  'Vancouver',
  'Calgary',
  'Montreal',
  'Seattle',
  'New York City',
  'San Francisco',
  'Chicago',
  'Austin',
];

const NOW = new Date('2026-12-14T15:00:00.000Z');

function finderRecording(found: Awaited<ReturnType<ActivityFinder['find']>>): {
  finder: ActivityFinder;
  calls: ActivityQuery[];
} {
  const calls: ActivityQuery[] = [];
  return {
    calls,
    finder: {
      async find(query) {
        calls.push(query);
        return found;
      },
    },
  };
}

it('searches every named city and does not refuse one for being outside Toronto', async () => {
  for (const town of CITIES) {
    const { finder, calls } = finderRecording({ found: false, reason: 'no_picks' });
    const result = await runNamedFind({
      finder,
      town,
      keyword: 'music',
      window: null,
      ageMonths: [36],
      now: NOW,
      timeZone: 'America/Toronto',
      householdNames: [],
      language: town === 'Montreal' ? 'fr' : 'en',
      budgetMs: 1_000,
    });
    expect(calls.map((query) => query.town)).toEqual([town]);
    expect(calls[0]?.subject).toBe('music');
    expect(result.status).toBe('empty');
    expect(result.search).toEqual({ ran: true, empty: true });
  }
});

it('refuses a keyword that names the child and does not search', async () => {
  let called = false;
  const result = await runNamedFind({
    finder: {
      async find() {
        called = true;
        return { found: false, reason: 'no_picks' };
      },
    },
    town: 'Toronto',
    keyword: 'Pip',
    window: null,
    ageMonths: [36],
    now: NOW,
    timeZone: 'America/Toronto',
    householdNames: ['Pip'],
    budgetMs: 1_000,
  });
  expect(called).toBe(false);
  expect(result.status).toBe('refused');
});

it('sends the acknowledgement at 4.5s when the listing is not ready, and leaves the search budget at 8s', async () => {
  expect(NAMED_FIND_ACK_MS).toBeLessThanOrEqual(4_500);
  expect(NAMED_FIND_BUDGET_MS).toBe(8_000);
  vi.useFakeTimers();
  let seenBudget: number | undefined;
  let resolveSearch: (value: Awaited<ReturnType<ActivityFinder['find']>>) => void = () => {};
  const search = new Promise<Awaited<ReturnType<ActivityFinder['find']>>>((resolve) => {
    resolveSearch = resolve;
  });
  const sent: string[] = [];
  const pending = runNamedFind({
    finder: {
      find: (_query, options) => {
        seenBudget = options?.budgetMs;
        return search;
      },
    },
    town: 'Seattle',
    keyword: 'swim',
    window: null,
    ageMonths: [36],
    now: NOW,
    timeZone: 'America/Vancouver',
    householdNames: [],
    ack: async () => ({
      line: 'Looking up swim in Seattle.',
      later: 'Still looking, and I will send what I find.',
      missed: 'That look did not come back. What else should I try?',
    }),
    onSlow: async (text) => {
      sent.push(text);
    },
  });
  await vi.advanceTimersByTimeAsync(4_499);
  expect(sent).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(sent).toEqual([
    'Looking up swim in Seattle.',
    'Still looking, and I will send what I find.',
  ]);
  expect(seenBudget).toBe(NAMED_FIND_BUDGET_MS);
  resolveSearch({
    found: true,
    picks: [
      {
        name: 'Seattle Swim',
        ageFit: '3 to 5 years',
        when: null,
        price: null,
        sourceName: 'Seattle Parks',
        source: 'web',
        url: 'https://www.seattle.gov/parks/swim',
      },
    ],
  } as Awaited<ReturnType<ActivityFinder['find']>>);
  const result = await pending;
  expect(result.sentSlow).toBe(true);
  expect(result.status).toBe('picks');
});

it('skips the acknowledgement when the listing is back inside the budget', async () => {
  const sent: string[] = [];
  let release: (value: null) => void = () => {};
  const result = await runNamedFind({
    finder: {
      async find() {
        return {
          found: true,
          picks: [
            {
              name: 'Seattle Swim',
              ageFit: '3 to 5 years',
              when: null,
              price: null,
              sourceName: 'Seattle Parks',
              source: 'web',
              url: 'https://www.seattle.gov/parks/swim',
            },
          ],
        };
      },
    },
    town: 'Seattle',
    keyword: 'swim',
    window: null,
    ageMonths: [36],
    now: NOW,
    timeZone: 'America/Vancouver',
    householdNames: [],
    budgetMs: 5_000,
    ack: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
    onSlow: async (text) => {
      sent.push(text);
    },
  });
  release(null);
  expect(sent).toEqual([]);
  expect(result.status).toBe('picks');
  expect(result.sentSlow).toBe(false);
  expect(result.urls).toEqual(['https://www.seattle.gov/parks/swim']);
});

it('sends the acknowledgement and the still-looking line, then the same search', async () => {
  let resolveSearch: (value: Awaited<ReturnType<ActivityFinder['find']>>) => void = () => {};
  const search = new Promise<Awaited<ReturnType<ActivityFinder['find']>>>((resolve) => {
    resolveSearch = resolve;
  });
  const sent: string[] = [];
  const pending = runNamedFind({
    finder: { find: () => search },
    town: 'Seattle',
    keyword: 'swim',
    window: null,
    ageMonths: [36],
    now: NOW,
    timeZone: 'America/Vancouver',
    householdNames: [],
    budgetMs: 20,
    ack: async () => ({
      line: 'Looking up swim in Seattle.',
      later: 'Still looking, and I will send what I find.',
      missed: 'That look did not come back. What else should I try?',
    }),
    onSlow: async (text) => {
      sent.push(text);
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(sent).toEqual([
    'Looking up swim in Seattle.',
    'Still looking, and I will send what I find.',
  ]);
  resolveSearch({
    found: true,
    picks: [
      {
        name: 'Seattle Swim',
        ageFit: '3 to 5 years',
        when: null,
        price: null,
        sourceName: 'Seattle Parks',
        source: 'web',
        url: 'https://www.seattle.gov/parks/swim',
      },
    ],
    reply: 'Seattle Swim is on. Want that one?',
  } as Awaited<ReturnType<ActivityFinder['find']>>);
  const result = await pending;
  expect(result.sentSlow).toBe(true);
  expect(result.status).toBe('picks');
  expect(result.reply).toBe('Seattle Swim is on. Want that one?');
  expect(result.missed).toBeNull();
});

it('keeps the missed line when the search fails after the acknowledgement', async () => {
  let rejectSearch: (err: unknown) => void = () => {};
  const search = new Promise<Awaited<ReturnType<ActivityFinder['find']>>>((_resolve, reject) => {
    rejectSearch = reject;
  });
  const pending = runNamedFind({
    finder: { find: () => search },
    town: 'Austin',
    keyword: 'swim',
    window: null,
    ageMonths: [36],
    now: NOW,
    timeZone: 'America/Chicago',
    householdNames: [],
    budgetMs: 20,
    ack: async () => ({
      line: 'Looking up swim in Austin.',
      later: 'Still looking.',
      missed: 'That look did not come back. What else?',
    }),
    onSlow: async () => {},
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  rejectSearch(new Error('down'));
  const result = await pending;
  expect(result.status).toBe('unavailable');
  expect(result.sentSlow).toBe(true);
  expect(result.missed).toMatch(/\?$/);
  expect(result.pending).toBe(false);
});
