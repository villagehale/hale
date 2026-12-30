import { invokeTool } from '@hale/agent';
import { ageInMonths } from '@hale/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { F14_ENABLED_ENV } from '~/lib/channel/f14';
import { FakeTransport } from '~/lib/channel/intake/transport';
import type { DueCommitment } from '~/lib/commitments/ledger';
import type { ActivityPromise } from './commitment';
import type { ActivityFinder } from './lane';
import { createActivityFinder } from './lane';
import type { BoundActivityReader } from './reader';
import { toFitChild } from './reader';
import { type ActivityFollowUpDeps, runActivityFollowUpSweep } from './sweep';
import { findActivitiesTool } from './tools';
import { type ActiveNetItem, type TorontoRecClient, readTorontoRec } from './toronto-rec';

/**
 * Prod, dummy family, 29 Dec 2026: "Any swim classes for Ada on Sunday afternoons?"
 * Ada is 6 (DOB 2020-06-15). Catalog search returned Guardian Swim 1 rows for
 * "at least 6m but less than 6 yrs", two of them Sunday mornings. Hale said
 * nothing and the follow-up sent general registration links.
 */

const ADA_NOW = new Date('2026-12-29T12:00:00.000Z');
const ADA_MONTHS = ageInMonths('2020-06-15', ADA_NOW);
const QUERY = {
  subject: 'swim classes',
  window: 'Sunday afternoon',
  town: 'Toronto',
  stage: 'child' as const,
  today: '2026-12-29',
};

function swimItem(input: {
  id: number;
  name: string;
  age: string;
  day?: string;
  time: string;
  venue: string;
  fee?: string;
  end?: string;
}): ActiveNetItem {
  return {
    id: input.id,
    name: input.name,
    age_description: input.age,
    days_of_week: input.day ?? 'Sun',
    time_range: input.time,
    date_range: 'January 10, 2027 to March 7, 2027',
    date_range_end: input.end ?? '2027-03-07',
    detail_url: `https://ca.apm.activecommunities.com/toronto/Activity_Search/swim/${input.id}?locale=en-US`,
    fee: { label: input.fee ?? '$106.88' },
    location: { label: input.venue },
    total_open: 8,
    already_enrolled: 2,
  };
}

const GUARDIAN_AGE = 'Age at least 6m but less than 6 yrs,';
const ULTRA_AGE = 'Age at least 5 yrs but less than 17 yrs,';

/** The live-shaped Sunday catalog: Guardian mornings and one 4 PM, plus Ultra afternoons. */
const ADA_SUNDAY_CATALOG: ActiveNetItem[] = [
  swimItem({
    id: 1,
    name: 'Guardian Swim 1',
    age: GUARDIAN_AGE,
    time: '9:30 AM - 10:00 AM',
    venue: 'North Toronto Memorial',
    fee: '$56.43',
    end: '2027-03-14',
  }),
  swimItem({
    id: 2,
    name: 'Guardian Swim 1',
    age: GUARDIAN_AGE,
    time: '9:30 AM - 10:00 AM',
    venue: 'Jimmie Simpson',
    fee: '$56.43',
  }),
  swimItem({
    id: 3,
    name: 'Guardian Swim 1',
    age: GUARDIAN_AGE,
    time: '4:00 PM - 4:30 PM',
    venue: 'Wallace Emerson',
    fee: '$56.43',
  }),
  swimItem({
    id: 4,
    name: 'Ultra Swim 1',
    age: ULTRA_AGE,
    time: '9:30 AM - 10:00 AM',
    venue: 'Agincourt Cmty Rec Centre',
    end: '2027-03-14',
  }),
  swimItem({
    id: 5,
    name: 'Ultra Swim 1',
    age: ULTRA_AGE,
    time: '4:00 PM - 4:30 PM',
    venue: 'Agincourt Cmty Rec Centre',
  }),
  swimItem({
    id: 6,
    name: 'Ultra Swim 2',
    age: ULTRA_AGE,
    time: '4:30 PM - 5:00 PM',
    venue: 'North Toronto Memorial',
  }),
  swimItem({
    id: 7,
    name: 'Adapted Ultra Swim Beginner',
    age: ULTRA_AGE,
    time: '4:00 PM - 4:45 PM',
    venue: 'Variety Village',
  }),
];

function catalogClient(items: readonly ActiveNetItem[] = ADA_SUNDAY_CATALOG): TorontoRecClient {
  return {
    async activeNet(input) {
      const word = input.keyword.toLowerCase();
      return items.filter((item) => (item.name ?? '').toLowerCase().includes(word));
    },
    async dropIn() {
      return [];
    },
    async location() {
      return null;
    },
  };
}

afterEach(() => {
  delete process.env[F14_ENABLED_ENV];
  vi.restoreAllMocks();
});

describe('Ada Sunday afternoon swim search', () => {
  it('reads Ada as 78 months from her date of birth, not 6 years as 72', () => {
    expect(ADA_MONTHS).toBe(78);
    expect(
      toFitChild({ id: 'ada', name: 'Ada', dateOfBirth: '2020-06-15' }, ADA_NOW),
    ).toMatchObject({
      ageYears: 6,
      ageMonths: 78,
    });
  });

  it('keeps Ultra Swim Sunday 4 PM and drops 9:30 AM and less-than-6 Guardian', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [ADA_MONTHS],
      client: catalogClient(),
      program: 'swim',
      day: 'sunday',
      time: 'afternoon',
    });
    expect(read.status).toBe('picks');
    const names = (read.picks ?? []).map((pick) => pick.name);
    const clocks = (read.picks ?? []).map((pick) => pick.when ?? '');
    expect(names.some((name) => /Ultra Swim [12]/.test(name))).toBe(true);
    expect(names.some((name) => /Guardian/.test(name))).toBe(false);
    expect(clocks.some((when) => /9:30/.test(when))).toBe(false);
    expect(clocks.some((when) => /4:00 PM|4:30 PM/.test(when))).toBe(true);
    expect((read.picks ?? []).every((pick) => pick.price)).toBe(true);
  });

  it('maps a structured beginner level onto Ultra Swim 1 and 2, not only adapted classes', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [ADA_MONTHS],
      client: catalogClient(),
      program: 'swim',
      day: 'sunday',
      time: 'afternoon',
      level: 'beginner',
    });
    expect(read.status).toBe('picks');
    const names = (read.picks ?? []).map((pick) => pick.name);
    expect(names.some((name) => name === 'Ultra Swim 1' || name === 'Ultra Swim 2')).toBe(true);
    expect(names.every((name) => !/^Adapted /i.test(name) || names.length === 1)).toBe(true);
    expect(names.filter((name) => /^Adapted /i.test(name))).toEqual([]);
  });

  it('logs drop counts when the afternoon age filter leaves the search empty', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const morningsOnly = ADA_SUNDAY_CATALOG.filter((item) => /9:30 AM/.test(item.time_range ?? ''));
    const read = await readTorontoRec(QUERY, {
      ageMonths: [ADA_MONTHS],
      client: catalogClient(morningsOnly),
      program: 'swim',
      day: 'sunday',
      time: 'afternoon',
    });
    // No fitting afternoon class. The design bar still offers the closest alternative.
    expect(
      read.status === 'none' || (read.picks ?? []).every((pick) => (pick.misses ?? []).length > 0),
    ).toBe(true);
    const emptyLog = info.mock.calls.find(
      (call) => call[1] === 'activity lane: toronto catalog empty',
    );
    expect(emptyLog?.[0]).toEqual(
      expect.objectContaining({
        droppedTime: expect.any(Number),
        droppedDay: expect.any(Number),
        droppedLevel: expect.any(Number),
        droppedAge: expect.any(Number),
        droppedPlace: expect.any(Number),
      }),
    );
    const counts = emptyLog?.[0] as {
      droppedTime: number;
      droppedAge: number;
    };
    expect(counts.droppedTime).toBeGreaterThan(0);
    expect(counts.droppedAge).toBeGreaterThan(0);
  });

  it('passes Ada exact months into the catalog find and keeps the window for the follow-up', async () => {
    const seen: { query: unknown; options: unknown }[] = [];
    const promises: ActivityPromise[] = [];
    const reader: BoundActivityReader = {
      place: async () => ({ status: 'known', town: 'Toronto' }),
      stage: async () => 'child',
      householdNames: async () => ['Ada'],
      familyFit: async () => ({
        children: [
          {
            childId: 'ada',
            name: 'Ada',
            stage: 'child',
            ageYears: 6,
            ageMonths: ADA_MONTHS,
          },
        ],
        homeArea: 'Toronto',
        preferences: [],
        recheck: [],
      }),
    };
    const finder: ActivityFinder = {
      async find(query, options) {
        seen.push({ query, options });
        return {
          found: true,
          picks: [
            {
              name: 'Ultra Swim 1',
              ageFit: ULTRA_AGE,
              when: 'Sundays 4:00 PM - 4:30 PM',
              price: null,
              sourceName: 'City of Toronto',
              source: 'web',
            },
          ],
          findConstraints: {
            window: 'Sunday afternoon',
            day: 'sunday',
            time: 'afternoon',
            level: null,
          },
        };
      },
    };
    const tool = findActivitiesTool({
      reader,
      finder,
      onPromise: (promise) => {
        promises.push(promise);
      },
    });
    const result = await invokeTool(
      tool,
      {
        subject: 'swim classes',
        window: 'Sunday afternoon',
        childId: 'ada',
      },
      { familyId: 'fam-ada', actor: 'parent-ada' },
      {
        async writeAudit() {},
        async checkChildContentAccess() {
          return { ok: true, reason: 'ok' };
        },
      },
    );
    expect(seen[0]?.options).toEqual(
      expect.objectContaining({
        ageMonths: [ADA_MONTHS],
      }),
    );
    expect(JSON.stringify(seen[0]?.query)).not.toMatch(/Ada|78|2020-06-15/);
    expect(JSON.stringify(result)).not.toMatch(/ageMonths/);
    expect(promises[0]).toEqual(
      expect.objectContaining({
        window: 'Sunday afternoon',
        day: 'sunday',
        time: 'afternoon',
      }),
    );
  });

  it('lets the Toronto classifier emit afternoon and Sunday from the structured schema', async () => {
    const finder = createActivityFinder(
      () =>
        ({
          messages: {
            async create() {
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      toronto_program: 'swim',
                      days: 'weekend',
                      day: 'sunday',
                      time: 'afternoon',
                      level: null,
                    }),
                  },
                ],
                usage: { input_tokens: 1, output_tokens: 1 },
                stop_reason: 'end_turn',
              };
            },
          },
        }) as never,
      { torontoClient: catalogClient() },
    );
    const found = await finder.find(QUERY, { ageMonths: [ADA_MONTHS] });
    expect(found.found).toBe(true);
    if (!found.found) throw new Error('expected picks');
    expect(found.findConstraints).toEqual(
      expect.objectContaining({ day: 'sunday', time: 'afternoon' }),
    );
    expect(found.picks.some((pick) => /Ultra Swim/.test(pick.name))).toBe(true);
    expect(found.picks.every((pick) => !/9:30/.test(pick.when ?? ''))).toBe(true);
    expect(found.picks.every((pick) => !/Guardian/.test(pick.name))).toBe(true);
  });
});

describe('Ada Sunday afternoon follow-up', () => {
  it('uses the filtered catalog picks, with day, time, and price, instead of generic links', async () => {
    process.env[F14_ENABLED_ENV] = 'true';
    const composed: unknown[] = [];
    const finder = createActivityFinder(
      () =>
        ({
          messages: {
            async create() {
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      toronto_program: 'swim',
                      days: 'weekend',
                      day: 'sunday',
                      time: 'afternoon',
                      level: null,
                    }),
                  },
                ],
                usage: { input_tokens: 1, output_tokens: 1 },
                stop_reason: 'end_turn',
              };
            },
          },
        }) as never,
      { torontoClient: catalogClient() },
    );
    const due: DueCommitment = {
      id: 'commitment-ada',
      familyId: 'fam-ada',
      topic: 'swim classes',
      summary: 'A promise to come back with what I find on swim classes',
      createdFrom: 'msg-ada',
      subjectChildId: 'ada',
      heardFacts: null,
      askLanguage: null,
      dueAt: new Date('2026-12-29T11:00:00.000Z'),
      findConstraints: {
        window: 'Sunday afternoon',
        day: null,
        time: null,
        level: null,
      },
    };
    const transport = new FakeTransport();
    const deps = {
      refuseUnbackedSend: async () => [],
      loadDue: async () => [due],
      resolveRecipient: async () => ({
        parentUserId: 'parent-ada',
        conversationId: 'conv-ada',
        language: 'en-CA',
        thread: null,
      }),
      reader: {
        place: async () => ({ status: 'known' as const, town: 'Toronto' }),
        stage: async () => 'child' as const,
        householdNames: async () => ['Ada'],
        familyFit: async () => ({
          children: [
            {
              childId: 'ada',
              name: 'Ada',
              stage: 'child' as const,
              ageYears: 6,
              ageMonths: ADA_MONTHS,
            },
          ],
          homeArea: 'Toronto',
          preferences: [],
          recheck: [],
        }),
      },
      finder,
      deep: {
        async research() {
          return {
            status: 'read' as const,
            slots: [
              {
                name: 'City of Toronto recreation',
                ageFit: 'all ages',
                when: null,
                price: null,
                registration: 'Register online',
                sourceName: 'City of Toronto',
                sourceUrl: 'https://www.toronto.ca/explore-enjoy/recreation/',
                source: 'web' as const,
              },
              {
                name: 'YMCA of Greater Toronto swim',
                ageFit: 'all ages',
                when: null,
                price: null,
                registration: 'Register online',
                sourceName: 'YMCA',
                sourceUrl: 'https://www.ymcagta.org/programs/swim',
                source: 'web' as const,
              },
            ],
            searchResults: 4,
            pagesRead: 2,
            pagesStale: 0,
            pagesRefused: 0,
            pageVerdict: 'page_has_schedule' as const,
          };
        },
      },
      composer: {
        async compose(grounding: {
          picks?: readonly { name: string; when: string | null; price: string | null }[];
        }) {
          composed.push(grounding);
          const pick = grounding.picks?.[0];
          return {
            status: 'composed' as const,
            message: `${pick?.name ?? 'none'} ${pick?.when ?? ''} ${pick?.price ?? ''}`.trim(),
            mentionsWatch: false,
          };
        },
      },
      buildGate: () => ({
        channelEnrolled: async () => true,
        watchConsentGranted: async () => true,
        countProactiveSends: async () => 0,
        proactiveSentSince: async () => true,
        parentTimeZone: async () => 'UTC',
      }),
      dedupeActive: async () => false,
      resolveSendablePhone: async () => '+14165550100',
      transport,
      recordSend: async () => 'msg-out-ada',
      audit: async () => {},
      threadMessage: (async () => 'conv-ada') as unknown as ActivityFollowUpDeps['threadMessage'],
      fulfillCommitment: (async () => ({
        status: 'closed' as const,
        commitmentIds: ['commitment-ada'],
      })) as unknown as ActivityFollowUpDeps['fulfillCommitment'],
      cancelPromise: (async () => ({
        status: 'closed' as const,
        commitmentIds: ['commitment-ada'],
      })) as unknown as ActivityFollowUpDeps['cancelPromise'],
      recordWatch: async () => ({ status: 'recorded' as const, commitmentId: 'watch-ada' }),
      deferWatch: async () => ({ status: 'deferred' as const }),
      calendarCheck: {
        async check() {
          return { outcome: 'calendar_empty' as const };
        },
      },
      closeWatch: async () => ({ status: 'closed' as const, commitmentIds: [] }),
    } as unknown as ActivityFollowUpDeps;

    const result = await runActivityFollowUpSweep(
      {} as never,
      deps,
      new Date('2026-12-29T23:35:00.000Z'),
    );
    expect(result.sent).toBe(1);
    const grounding = composed[0] as {
      picks?: { name: string; when: string | null; price: string | null }[];
    };
    expect(grounding.picks?.some((pick) => /Ultra Swim/.test(pick.name))).toBe(true);
    expect(grounding.picks?.every((pick) => !/Guardian/.test(pick.name))).toBe(true);
    expect(grounding.picks?.every((pick) => !/9:30/.test(pick.when ?? ''))).toBe(true);
    expect(grounding.picks?.some((pick) => /4:00 PM|4:30 PM/.test(pick.when ?? ''))).toBe(true);
    expect(grounding.picks?.every((pick) => pick.price)).toBe(true);
    expect(JSON.stringify(composed)).not.toMatch(/YMCA|toronto\.ca\/explore-enjoy/);
  });
});
