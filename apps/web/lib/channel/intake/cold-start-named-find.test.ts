import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ActivityQuery } from '~/lib/channel/activity/deidentify';
import type { ActivityFindOptions, ActivityFinder } from '~/lib/channel/activity/lane';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import type { IntakeCollected } from './extract';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeSilentAnswerComposer,
  makeFakeDb,
} from './fakes';
import type { FriendVoiceInput } from './friend-voice';
import { type IntakeDeps, handleInboundSms } from './machine';
import { namedFindLine } from './named-find';
import { EMPTY_ONBOARDING_CAPTURE, type OnboardingCapture } from './onboarding-turn';
import { scriptedFriendVoice, withModelFields } from './scripted-friend-voice.fixture';
import { loadOpenSession } from './session';
import { FakeTransport, type InboundMessage } from './transport';

/**
 * The EEMF transcript. On main the music turn is handed no listings and the
 * retry lets a bare "nothing" go out. Here the model sets findAsk, the machine
 * searches, and the reply that is sent has a listing or a question.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165550123';
const NOW = new Date('2026-12-14T04:04:00.000Z');
const EMPTY: IntakeCollected = { children: [], postalCode: null };
const BARE_NOTHING = 'Nothing for music classes in Toronto right now.';

it('hands a find as fields, with no English label for the model to copy', () => {
  const nearby = namedFindLine({
    name: 'Young Artist',
    ageFit: 'Age at least 3 yrs but less than 6 yrs',
    when: 'Wednesdays 6:45 PM, Park Lawn',
    price: '$63.72',
    openings: 8,
    alternative: 'nearby_age',
    sourceName: 'City of Toronto',
    source: 'web',
  });
  expect(JSON.parse(nearby)).toEqual({
    name: 'Young Artist',
    ageFit: 'Age at least 3 yrs but less than 6 yrs',
    when: 'Wednesdays 6:45 PM, Park Lawn',
    price: '$63.72',
    openings: 8,
    alternative: 'nearby_age',
  });
  expect(nearby).not.toMatch(/Nearby age|Other session|spots open/);
  expect(
    JSON.parse(
      namedFindLine({
        name: 'Making Music',
        ageFit: 'Age at least 3 yrs but less than 6 yrs',
        when: 'Thursdays 6:00 PM',
        price: '$63.72',
        openings: 0,
        sourceName: 'City of Toronto',
        source: 'web',
      }),
    ),
  ).toEqual({
    name: 'Making Music',
    ageFit: 'Age at least 3 yrs but less than 6 yrs',
    when: 'Thursdays 6:00 PM',
    price: '$63.72',
    openings: 0,
    full: true,
  });
  expect(
    JSON.parse(
      namedFindLine({
        name: 'Adapted Young Artist',
        ageFit: '   ',
        when: null,
        price: null,
        alternative: 'other_session',
        sourceName: 'City of Toronto',
        source: 'web',
      }),
    ),
  ).toEqual({ name: 'Adapted Young Artist', alternative: 'other_session' });
});
const MUSIC_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/making-music/214024?locale=en-US';

beforeEach(() => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
  vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
  vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'true');
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'false');
});

afterEach(() => {
  process.env.APP_ENCRYPTION_KEY = '';
  vi.unstubAllEnvs();
});

it('answers a music ask during the cold start with a listing, never a bare nothing', async () => {
  const calls: { query: ActivityQuery; options?: ActivityFindOptions }[] = [];
  const finder: ActivityFinder = {
    async find(query, options) {
      calls.push({ query, options });
      if (options?.toronto?.keyword === 'music') {
        return {
          found: true,
          picks: [
            {
              name: 'Making Music',
              ageFit: 'Age at least 3 yrs but less than 6 yrs,',
              when: 'Thursdays 6:00 PM - 7:00 PM, Hilltop Cmty School',
              price: '$63.72',
              openings: 8,
              sourceName: 'City of Toronto',
              source: 'web',
              url: MUSIC_URL,
            },
          ],
        };
      }
      return {
        found: true,
        picks: [
          {
            name: 'Weekend skate',
            ageFit: 'all ages',
            when: 'Saturday',
            price: null,
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://www.toronto.ca/explore-enjoy/recreation/skating/',
          },
        ],
      };
    },
  };
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  expect(calls.length).toBeGreaterThan(0);
  await say('A');
  const before = transport.bodies().length;
  await say("I'm looking for music classes");

  const music = calls.filter((call) => call.options?.toronto?.keyword === 'music');
  expect(music.length).toBeGreaterThan(0);
  expect(music[0]?.options?.ageMonths).toContain(36);
  expect(music[0]?.query.subject).toBe('music');
  const sent = transport.bodies().slice(before).join('\n');
  expect(sent).toMatch(/Making Music/);
  expect(sent).toMatch(/\?/);
  expect(sent).not.toContain(BARE_NOTHING);
  expect((await loadOpenSession(fake.db, PHONE))?.state).toBe('awaiting_cold_start');
});

it('searches the activity they asked for, and not the classes they already take', async () => {
  const calls: { query: ActivityQuery; options?: ActivityFindOptions }[] = [];
  const finder: ActivityFinder = {
    async find(query, options) {
      calls.push({ query, options });
      const keyword = options?.toronto?.keyword ?? query.subject;
      if (keyword === 'dance') {
        return {
          found: true,
          picks: [
            {
              name: 'Creative Dance',
              ageFit: 'Age at least 3 yrs but less than 6 yrs,',
              when: 'Saturdays 10:00 AM',
              price: null,
              openings: 4,
              sourceName: 'City of Toronto',
              source: 'web',
              url: 'https://www.toronto.ca/explore-enjoy/recreation/dance/',
            },
          ],
        };
      }
      return {
        found: true,
        picks: [
          {
            name:
              keyword === 'swim' || options?.toronto?.catalog === 'swim'
                ? 'Ultra Swim'
                : 'Tiny Gym',
            ageFit: 'Age at least 3 yrs but less than 6 yrs,',
            when: 'Thursdays 6:00 PM',
            price: null,
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://www.toronto.ca/explore-enjoy/recreation/swimming/',
          },
        ],
      };
    },
  };
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  const callsBeforeDance = calls.length;
  const before = transport.bodies().length;
  await say('She does gymnastics and swimming but she would like dance');
  const keywords = calls
    .slice(callsBeforeDance)
    .flatMap((call) => [
      call.options?.toronto?.keyword,
      ...(call.options?.toronto?.keywords ?? []),
      call.query.subject,
    ]);
  expect(keywords.some((word) => word === 'dance')).toBe(true);
  expect(
    keywords.some((word) => word === 'gymnastics' || word === 'swim' || word === 'swimming'),
  ).toBe(false);
  const sent = transport.bodies().slice(before).join('\n');
  expect(sent).toMatch(/Creative Dance/);
  expect(sent).not.toMatch(/Tiny Gym|Ultra Swim/);
});

it('does not search again on a later turn that named no find', async () => {
  const calls: { query: ActivityQuery; options?: ActivityFindOptions }[] = [];
  const finder: ActivityFinder = {
    async find(query, options) {
      calls.push({ query, options });
      return {
        found: true,
        picks: [
          {
            name: 'Making Music',
            ageFit: 'Age at least 3 yrs but less than 6 yrs,',
            when: 'Thursdays 6:00 PM',
            price: '$63.72',
            openings: 8,
            sourceName: 'City of Toronto',
            source: 'web',
            url: MUSIC_URL,
          },
        ],
      };
    },
  };
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  await say("I'm looking for music classes");
  const afterFind = calls.length;
  expect(afterFind).toBeGreaterThan(0);
  await say("What's on our week?");
  expect(calls.length).toBe(afterFind);
});

it('does not search the swim they already take when they ask what else', async () => {
  const calls: { query: ActivityQuery; options?: ActivityFindOptions }[] = [];
  const finder: ActivityFinder = {
    async find(query, options) {
      calls.push({ query, options });
      const swim =
        options?.toronto?.catalog === 'swim' ||
        options?.toronto?.keyword === 'swim' ||
        query.subject === 'swim';
      return {
        found: true,
        picks: [
          {
            name: swim ? 'Guardian Swim' : 'Young Artist',
            ageFit: 'Age at least 3 yrs but less than 6 yrs,',
            when: 'Tuesdays 4:00 PM',
            price: null,
            openings: 4,
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://www.toronto.ca/explore-enjoy/recreation/swimming/',
          },
        ],
      };
    },
  };
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  const before = calls.length;
  await say('She naps 1 to 3 and already does swim on Tuesdays. What else?');
  const swimCalls = calls
    .slice(before)
    .filter(
      (call) =>
        call.options?.toronto?.catalog === 'swim' ||
        call.options?.toronto?.keyword === 'swim' ||
        call.query.subject === 'swim',
    );
  expect(swimCalls).toEqual([]);
});

it('attaches the page when the reply cites the find ref', async () => {
  const finder: ActivityFinder = {
    async find(_query, options) {
      if (options?.toronto?.keyword === 'music') {
        return {
          found: true,
          picks: [
            {
              name: 'Making Music',
              ageFit: 'Age at least 3 yrs but less than 6 yrs,',
              when: 'Thursdays 6:00 PM',
              price: '$63.72',
              openings: 8,
              sourceName: 'City of Toronto',
              source: 'web',
              url: MUSIC_URL,
            },
          ],
        };
      }
      return { found: false, reason: 'no_picks' };
    },
  };
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  const before = transport.bodies().length;
  await say('cite the music page');
  const sent = transport.bodies().slice(before);
  expect(sent.join('\n')).toMatch(/Making Music/);
  expect(sent.join('\n')).not.toMatch(/link-[0-9a-f]{6}/);
  expect(sent.some((body) => body.trim() === MUSIC_URL)).toBe(true);
});

it('arms a watch when the reply names the ref of a full class', async () => {
  const page =
    'https://ca.apm.activecommunities.com/toronto/Activity_Search/learn-to-skate---beginner/213285?locale=en-US';
  const finder: ActivityFinder = {
    async find(_query, options) {
      if (options?.toronto?.keyword === 'skate' || options?.toronto?.catalog === 'skate') {
        return {
          found: true,
          picks: [
            {
              name: 'Learn to Skate',
              ageFit: 'Age at least 3 yrs but less than 6 yrs,',
              when: 'Mondays 5:00 PM, Don Mills',
              price: null,
              openings: 0,
              sourceName: 'City of Toronto',
              source: 'web',
              url: page,
            },
          ],
        };
      }
      return { found: false, reason: 'no_picks' };
    },
  };
  const armed: string[] = [];
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), {
      ...deps,
      now: new Date(NOW),
      armFindWatch: async (watch) => {
        armed.push(watch.url);
      },
    });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  await say('watch the full skate class');
  expect(armed).toEqual([page]);
});

it('attaches the class page when the reply names the class and left the ref out', async () => {
  const finder: ActivityFinder = {
    async find(_query, options) {
      if (options?.toronto?.keyword === 'music') {
        return {
          found: true,
          picks: [
            {
              name: 'Making Music',
              ageFit: 'Age at least 3 yrs but less than 6 yrs,',
              when: 'Thursdays 6:00 PM',
              price: '$63.72',
              openings: 8,
              sourceName: 'City of Toronto',
              source: 'web',
              url: MUSIC_URL,
            },
          ],
        };
      }
      return { found: false, reason: 'no_picks' };
    },
  };
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  const before = transport.bodies().length;
  await say("I'm looking for music classes");
  const sent = transport.bodies().slice(before);
  expect(sent.join('\n')).toMatch(/Making Music/);
  expect(sent.some((body) => body.trim() === MUSIC_URL)).toBe(true);
  expect(sent.join('\n')).not.toMatch(/link-[0-9a-f]{6}/);
});

it('does not search the activity they already take when the model never sets findAsk', async () => {
  const calls: { query: ActivityQuery; options?: ActivityFindOptions }[] = [];
  const finder: ActivityFinder = {
    async find(query, options) {
      calls.push({ query, options });
      return {
        found: true,
        picks: [
          {
            name: 'Ultra Swim',
            ageFit: 'Age at least 3 yrs but less than 6 yrs,',
            when: 'Thursdays 6:00 PM',
            price: null,
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://www.toronto.ca/explore-enjoy/recreation/swimming/',
          },
        ],
      };
    },
  };
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  const before = transport.bodies().length;
  const beforeCalls = calls.length;
  await say('swim');
  const swim = calls.slice(beforeCalls).filter((call) => call.options?.toronto?.catalog === 'swim');
  expect(swim).toEqual([]);
  const sent = transport.bodies().slice(before).join('\n');
  expect(sent).toMatch(/\?/);
});

const CAMP_URL = 'https://www.sunhousecamps.com/camps';
const LIBRARY_LINE = 'Happy Noon Year';

function campFinder(campResults: Array<'miss' | 'hit'>): {
  calls: { query: ActivityQuery; options?: ActivityFindOptions }[];
  finder: ActivityFinder;
} {
  const calls: { query: ActivityQuery; options?: ActivityFindOptions }[] = [];
  let campLooks = 0;
  const finder: ActivityFinder = {
    async find(query, options) {
      calls.push({ query, options });
      const keyword = options?.toronto?.keyword ?? query.subject;
      if (keyword === 'camp' || keyword === 'camps' || keyword === 'summer camp') {
        const result = campResults[campLooks] ?? 'hit';
        campLooks += 1;
        if (result === 'miss') return { found: false, reason: 'not_grounded' };
        return {
          found: true,
          picks: [
            {
              name: 'Outdoor Summer Day Camp',
              ageFit: 'Age at least 5 yrs but less than 12 yrs,',
              when: 'July 5 to August 27, Trout Lake',
              price: '$500 first week, $425 after',
              openings: 6,
              sourceName: 'Sunhouse Camps',
              source: 'web',
              url: CAMP_URL,
            },
          ],
        };
      }
      return {
        found: true,
        picks: [
          {
            name: LIBRARY_LINE,
            ageFit: 'all ages',
            when: 'December 31',
            price: 'free',
            sourceName: 'Vancouver Public Library',
            source: 'web',
            url: 'https://www.vpl.ca/programs/happy-noon-year',
          },
        ],
      };
    },
  };
  return { calls, finder };
}

it('retries a July camp search that did not ground, and answers the price from that camp', async () => {
  const { calls, finder } = campFinder(['miss', 'hit']);
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  const beforeJuly = transport.bodies().length;
  await say('Summer camps for July?');
  const july = transport.bodies().slice(beforeJuly).join('\n');
  expect(july).toMatch(/Outdoor Summer Day Camp|Sunhouse/);
  expect(july).not.toContain(LIBRARY_LINE);
  expect(july).toContain(CAMP_URL);
  const campLooks = calls.filter((call) => {
    const keyword = call.options?.toronto?.keyword ?? call.query.subject;
    return keyword === 'camp' || keyword === 'camps' || keyword === 'summer camp';
  });
  expect(campLooks.length).toBeGreaterThan(1);
  const beforePrice = transport.bodies().length;
  await say('How much do they cost?');
  const price = transport.bodies().slice(beforePrice).join('\n');
  expect(price).toMatch(/\$500/);
  expect(price).not.toMatch(/free/i);
  expect(price).not.toContain(LIBRARY_LINE);
  expect((await loadOpenSession(fake.db, PHONE))?.firstTouch?.coldStart?.findBody).toContain(
    'Outdoor Summer Day Camp',
  );
});

it('answers a July camp price from a retry after that search missed twice', async () => {
  const { finder } = campFinder(['miss', 'miss', 'hit']);
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  await say('Summer camps for July?');
  const beforePrice = transport.bodies().length;
  await say('How much do they cost?');
  const price = transport.bodies().slice(beforePrice).join('\n');
  expect(price).toMatch(/\$500/);
  expect(price).not.toContain(LIBRARY_LINE);
  expect(price).not.toMatch(/Happy Noon Year is free/);
});

it('does not quote an earlier find when the July search is still unfinished', async () => {
  const { finder } = campFinder(['miss', 'miss', 'miss', 'miss']);
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  await say('Summer camps for July?');
  const stored = (await loadOpenSession(fake.db, PHONE))?.firstTouch?.coldStart?.findBody ?? '';
  expect(stored).not.toContain(LIBRARY_LINE);
  const beforePrice = transport.bodies().length;
  await say('How much do they cost?');
  const price = transport.bodies().slice(beforePrice).join('\n');
  expect(price).not.toContain(LIBRARY_LINE);
  expect(price).not.toMatch(/free/i);
  expect(price).toMatch(/\?/);
});

it('gives a next step when the July camp find has no price', async () => {
  const scienceUrl = 'https://www.scienceworld.ca/summer-camps/';
  const finder: ActivityFinder = {
    async find(_query, options) {
      const keyword = options?.toronto?.keyword ?? _query.subject;
      if (keyword === 'camp' || keyword === 'camps' || keyword === 'summer camp') {
        return {
          found: true,
          picks: [
            {
              name: 'Summer Science Camps',
              ageFit: 'Grades 1-8',
              when: 'Summer 2027',
              price: null,
              sourceName: 'Science World',
              source: 'web',
              url: scienceUrl,
            },
          ],
        };
      }
      return { found: false, reason: 'no_picks' };
    },
  };
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  await say('Summer camps for July?');
  const beforePrice = transport.bodies().length;
  await say('How much do they cost?');
  const price = transport.bodies().slice(beforePrice).join('\n');
  expect(price).toMatch(/aren't listed/i);
  expect(price).toContain(scienceUrl);
  expect(price).not.toMatch(/villagehale\.com/);
});

it('attaches the named camp page when every unpriced price draft omits it', async () => {
  const ubcUrl = 'https://www.ubc.ca/camps';
  const finder: ActivityFinder = {
    async find(_query, options) {
      const keyword = options?.toronto?.keyword ?? _query.subject;
      if (keyword === 'camp' || keyword === 'camps' || keyword === 'summer camp') {
        return {
          found: true,
          picks: [
            {
              name: 'UBC Camps',
              ageFit: '5-8',
              when: 'July 5 to August 27',
              price: null,
              sourceName: 'UBC',
              source: 'web',
              url: ubcUrl,
            },
          ],
        };
      }
      return { found: false, reason: 'no_picks' };
    },
  };
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  await say('Summer camps for July?');
  const beforePrice = transport.bodies().length;
  await say('How much do they cost?');
  const price = transport.bodies().slice(beforePrice).join('\n');
  expect(price).toContain("UBC Camps doesn't have prices posted yet.");
  expect(price).toContain(ubcUrl);
  expect(price).not.toMatch(/villagehale\.com/);
});

it('does not attach another camp page to the class named in the reply', async () => {
  const grouseUrl = 'https://www.grousemountain.com/camps';
  const finder: ActivityFinder = {
    async find(_query, options) {
      const keyword = options?.toronto?.keyword ?? _query.subject;
      if (keyword === 'camp' || keyword === 'camps' || keyword === 'summer camp') {
        return {
          found: true,
          picks: [
            {
              name: 'City of Vancouver Community Centre Day Camps',
              ageFit: '5 yrs',
              when: 'July 5',
              price: null,
              sourceName: 'City of Vancouver',
              source: 'web',
            },
            {
              name: 'Grouse Mountain Camps',
              ageFit: '5 yrs',
              when: 'July 5',
              price: null,
              sourceName: 'Grouse Mountain',
              source: 'web',
              url: grouseUrl,
            },
          ],
        };
      }
      return { found: false, reason: 'no_picks' };
    },
  };
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  const before = transport.bodies().length;
  await say('Summer camps for July?');
  const sent = transport.bodies().slice(before).join('\n');
  expect(sent).toContain('City of Vancouver Community Centre Day Camps');
  expect(sent).not.toContain(grouseUrl);
});

it('searches a city outside Toronto and names a live class', async () => {
  const calls: { query: ActivityQuery; options?: ActivityFindOptions }[] = [];
  const finder: ActivityFinder = {
    async find(query, options) {
      calls.push({ query, options });
      return {
        found: true,
        picks: [
          {
            name: 'Mississauga Music',
            ageFit: 'Age at least 3 yrs but less than 6 yrs,',
            when: 'Thursdays 6:00 PM',
            price: '$40.00',
            openings: 4,
            sourceName: 'City of Mississauga',
            source: 'web',
            url: 'https://www.mississauga.ca/recreation/music',
          },
        ],
      };
    },
  };
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Mississauga, 3');
  await say('A');
  const before = calls.length;
  const beforeBodies = transport.bodies().length;
  await say("I'm looking for music classes");
  expect(calls.length).toBeGreaterThan(before);
  expect(calls.at(-1)?.query.town).toBe('Mississauga');
  const sent = transport.bodies().slice(beforeBodies).join('\n');
  expect(sent).toMatch(/Mississauga Music/);
  expect(sent).not.toMatch(/City of Toronto programs/);
  expect(sent).not.toMatch(/don't have Mississauga/);
  expect(sent).toMatch(/\?/);
  expect(sent).not.toContain(BARE_NOTHING);
});

const ART_ASK =
  "Let's look again. We live in Toronto's east end and Maya is 7. Could you find her one art class on a Saturday morning for under $20? Just looking, don't sign her up.";
const APP_ASK = 'No app needed to use Hale, right? Can we just keep talking over text?';
const CARTOONING_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/cartooning/213426?locale=en-US';
const CARTOONING_OTHER_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/cartooning/215119?locale=en-US';
const YOUNG_ARTIST_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/young-artist/215122?locale=en-US';

it('answers an app question after a Saturday art find without sending the class again', async () => {
  const calls: { query: ActivityQuery; options?: ActivityFindOptions }[] = [];
  const finder: ActivityFinder = {
    async find(query, options) {
      calls.push({ query, options });
      return {
        found: true,
        picks: [
          {
            name: 'Cartooning',
            ageFit: '7-9',
            when: 'Sat 11 AM-noon',
            venue: 'Secord Cmty Centre',
            price: null,
            openings: 4,
            sourceName: 'City of Toronto',
            source: 'web',
            url: CARTOONING_URL,
          },
          {
            name: 'Cartooning',
            ageFit: '7-9',
            when: 'Sat 1-2 PM',
            venue: 'Other Cmty Centre',
            price: null,
            openings: 2,
            sourceName: 'City of Toronto',
            source: 'web',
            url: CARTOONING_OTHER_URL,
          },
          {
            name: 'Young Artist',
            ageFit: '6',
            when: 'Sat 11:15 AM-12:15 PM',
            venue: 'Oakridge',
            price: null,
            openings: 3,
            sourceName: 'City of Toronto',
            source: 'web',
            url: YOUNG_ARTIST_URL,
          },
        ],
      };
    },
  };
  const { fake, transport, deps } = harness(finder);
  deps.friendVoice = {
    async compose(input: FriendVoiceInput) {
      const words = input.parentWords.trim();
      if (words === 'Toronto, Maya is 7 and Ada is 6') {
        return withModelFields(input, {
          reply: 'Toronto, Maya is 7 and Ada is 6.\n\nWhat should I call you?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            city: 'Toronto',
            children: [
              { name: 'Maya', ageMonths: 84, agePrecision: 'years' as const },
              { name: 'Ada', ageMonths: 72, agePrecision: 'years' as const },
            ],
            language: 'en' as const,
          },
        });
      }
      if (words === ART_ASK) {
        const shown = input.findLines.find((line) => line.includes('Secord'));
        const ref = shown ? (JSON.parse(shown) as { ref?: string }).ref : undefined;
        if (!shown || input.search?.ran !== true) {
          return withModelFields(input, {
            reply: 'What should I call you?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              city: 'Toronto',
              findAsk: 'art',
              findKeywords: ['art'],
              findWindow: 'saturday',
              findPreferCheap: true,
              children: [
                { name: 'Maya', ageMonths: 84, agePrecision: 'years' as const },
                { name: 'Ada', ageMonths: 72, agePrecision: 'years' as const },
              ],
              language: 'en' as const,
            },
          });
        }
        return withModelFields(input, {
          reply: ref
            ? `Cartooning at Secord Cmty Centre fits Maya, Sat 11 AM-noon [${ref}].\n\nWant that one?`
            : 'Cartooning at Secord Cmty Centre fits Maya, Sat 11 AM-noon.\n\nWant that one?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            city: 'Toronto',
            findAsk: 'art',
            findKeywords: ['art'],
            findWindow: 'saturday',
            findPreferCheap: true,
            language: 'en' as const,
          },
        });
      }
      if (words === APP_ASK) {
        const problem = input.retry?.problem ?? '';
        const toldToRepitch =
          problem.includes('facts.findLines') || problem.includes('They asked the price');
        if (toldToRepitch) {
          return withModelFields(input, {
            reply:
              'No app needed. We can keep talking over text.\n\nFor Maya, Cartooning is Sat 11 AM-noon at Secord Cmty Centre.\n\nFor Ada, Young Artist is Sat 11:15 AM-12:15 PM at Oakridge.\n\nWhich of those would you like reminders for?',
            asks: true,
            parentQuestion: true,
            questionAnswer: 'No app needed. We can keep talking over text.',
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              language: 'en' as const,
            },
          });
        }
        return withModelFields(input, {
          reply: 'No app needed. We can keep talking over text.',
          asks: false,
          parentQuestion: true,
          questionAnswer: 'No app needed. We can keep talking over text.',
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            language: 'en' as const,
          },
        });
      }
      return compose(input);
    },
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, Maya is 7 and Ada is 6');
  await say('Alex');
  const beforeArt = transport.bodies().length;
  await say(ART_ASK);
  const art = transport.bodies().slice(beforeArt).join('\n');
  expect(art).toContain('Cartooning');
  expect(art).toContain(CARTOONING_URL);
  expect(art).not.toContain(CARTOONING_OTHER_URL);
  expect(art).not.toContain('Young Artist');
  const afterArt = calls.length;
  expect(afterArt).toBeGreaterThan(0);
  const beforeApp = transport.bodies().length;
  await say(APP_ASK);
  const follow = transport.bodies().slice(beforeApp).join('\n');
  expect(follow).toMatch(/keep talking/i);
  expect(follow).not.toContain('Cartooning');
  expect(follow).not.toContain(CARTOONING_URL);
  expect(follow).not.toContain(CARTOONING_OTHER_URL);
  expect(follow).not.toContain('Young Artist');
  expect(follow).not.toContain(YOUNG_ARTIST_URL);
  expect(follow).not.toContain('Ada');
  expect(calls.length).toBe(afterArt);
});

function harness(finder: ActivityFinder): {
  fake: ReturnType<typeof makeFakeDb>;
  transport: FakeTransport;
  deps: IntakeDeps;
} {
  const fake = makeFakeDb();
  const transport = new FakeTransport();
  const deps: IntakeDeps = {
    transport,
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([EMPTY]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: {
      async compose() {
        throw new Error('radar catalog');
      },
    },
    answerComposer: fakeSilentAnswerComposer,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    weekFinder: finder,
    friendVoice: {
      async compose(input: FriendVoiceInput) {
        return compose(input);
      },
    },
    now: NOW,
  };
  return { fake, transport, deps };
}

let sequence = 0;
function inbound(transport: FakeTransport, body: string): InboundMessage {
  sequence += 1;
  return transport.inbound(PHONE, body, {
    providerId: `music-${sequence}`,
    receivedAt: new Date(NOW.getTime() + sequence * 60_000),
  });
}

async function compose(input: FriendVoiceInput) {
  const words = input.parentWords.trim();
  if (words === 'Mississauga, 3') {
    return withModelFields(input, {
      reply: 'Mississauga, and a 3-year-old. What are their names?',
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        city: 'Mississauga',
        children: [{ name: null, ageMonths: 36, agePrecision: 'years' as const }],
        language: 'en' as const,
      },
    });
  }
  if (words === 'Summer camps for July?') {
    const ubc = input.findLines.find((text) => text.includes('UBC Camps'));
    if (ubc) {
      return withModelFields(input, {
        reply: 'UBC Camps runs July sessions for ages 5-8.\n\nWant that one?',
        asks: true,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          findAsk: 'camp',
          findKeywords: ['camp', 'summer camp'],
          findWindow: 'july',
          language: 'en' as const,
        },
      });
    }
    const science = input.findLines.find((text) => text.includes('Summer Science Camps'));
    if (science) {
      const parsed = JSON.parse(science) as { ref?: string };
      return withModelFields(input, {
        reply: parsed.ref
          ? `Science World has Summer Science Camps for Grades 1-8 [${parsed.ref}].\n\nWant that one?`
          : 'Science World has Summer Science Camps for Grades 1-8.\n\nWant that one?',
        asks: true,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          findAsk: 'camp',
          findKeywords: ['camp', 'summer camp'],
          findWindow: 'july',
          language: 'en' as const,
        },
      });
    }
    const vancouver = input.findLines.find((text) =>
      text.includes('City of Vancouver Community Centre Day Camps'),
    );
    if (vancouver) {
      const grouse = input.findLines.find((text) => text.includes('Grouse Mountain Camps'));
      const grouseRef = grouse ? (JSON.parse(grouse) as { ref?: string }).ref : undefined;
      return withModelFields(input, {
        reply: grouseRef
          ? `City of Vancouver Community Centre Day Camps run in July [${grouseRef}].\n\nWant that one?`
          : 'City of Vancouver Community Centre Day Camps run in July.\n\nWant that one?',
        asks: true,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          findAsk: 'camp',
          findKeywords: ['camp', 'summer camp'],
          findWindow: 'july',
          language: 'en' as const,
        },
      });
    }
    const line = input.findLines.find((text) => text.includes('Outdoor Summer Day Camp'));
    const ref = line ? (JSON.parse(line) as { ref?: string }).ref : undefined;
    if (!line) {
      return withModelFields(input, {
        reply: 'July camps are the ask.\n\nWhat should I call you?',
        asks: true,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          findAsk: 'camp',
          findKeywords: ['camp', 'summer camp'],
          findWindow: 'july',
          language: 'en' as const,
        },
      });
    }
    return withModelFields(input, {
      reply: ref
        ? `Sunhouse Camps has an Outdoor Summer Day Camp starting July 5 [${ref}].\n\nWant that one?`
        : 'Sunhouse Camps has an Outdoor Summer Day Camp starting July 5.\n\nWant that one?',
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        findAsk: 'camp',
        findKeywords: ['camp', 'summer camp'],
        findWindow: 'july',
        language: 'en' as const,
      },
    });
  }
  if (words === 'How much do they cost?') {
    const science = input.findLines.find((text) => text.includes('Summer Science Camps'));
    if (science) {
      return withModelFields(input, {
        reply: "Summer Science Camps aren't listed with a price yet.",
        asks: false,
        parentQuestion: true,
        questionAnswer: "Summer Science Camps aren't listed with a price yet.",
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          language: 'en' as const,
        },
      });
    }
    const ubc = input.findLines.find((text) => text.includes('UBC Camps'));
    if (ubc) {
      return withModelFields(input, {
        reply: "UBC Camps doesn't have prices posted yet.",
        asks: false,
        parentQuestion: true,
        questionAnswer: "UBC Camps doesn't have prices posted yet.",
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          language: 'en' as const,
        },
      });
    }
    const line = input.findLines.find((text) => text.includes('Outdoor Summer Day Camp'));
    const parsed = line ? (JSON.parse(line) as { price?: string; name?: string }) : null;
    if (parsed?.price) {
      return withModelFields(input, {
        reply: `${parsed.name} is ${parsed.price}.\n\nWant that one?`,
        asks: true,
        parentQuestion: true,
        questionAnswer: `${parsed.name} is ${parsed.price}.`,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          language: 'en' as const,
        },
      });
    }
    const earlier = input.findLines.find((text) => text.includes(LIBRARY_LINE));
    if (earlier) {
      return withModelFields(input, {
        reply: 'Happy Noon Year is free.\n\nWant that one?',
        asks: true,
        parentQuestion: true,
        questionAnswer: 'Happy Noon Year is free.',
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          language: 'en' as const,
        },
      });
    }
    return withModelFields(input, {
      reply: 'The July camp price is not in yet.\n\nWant me to keep looking?',
      asks: true,
      parentQuestion: true,
      questionAnswer: 'The July camp price is not in yet.',
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        language: 'en' as const,
      },
    });
  }
  if (words === 'Toronto, 3') {
    return withModelFields(input, {
      reply: 'Toronto, and a 3-year-old. What are their names?',
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        city: 'Toronto',
        children: [{ name: null, ageMonths: 36, agePrecision: 'years' as const }],
        language: 'en' as const,
      },
    });
  }
  if (input.step === 'kids_names' && words === 'A') {
    const turn = await scriptedFriendVoice.compose(input);
    const capture = turn.capture as OnboardingCapture;
    return {
      ...turn,
      capture: {
        ...capture,
        children: [{ name: 'A', ageMonths: null, agePrecision: null }],
      },
    };
  }
  if (words === "What's on our week?") {
    return withModelFields(input, {
      reply: 'This week is still open.\n\nWhat should I call you?',
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        language: 'en' as const,
      },
    });
  }
  if (words === 'She naps 1 to 3 and already does swim on Tuesdays. What else?') {
    return withModelFields(input, {
      reply: 'Swim on Tuesdays, and a nap from 1 to 3.\n\nWhat should I call you?',
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        activities: [{ child: 'A', activity: 'swim', when: 'Tuesdays' }],
        language: 'en' as const,
      },
    });
  }
  if (words === 'swim') {
    return withModelFields(input, {
      reply: 'Swim, got it.\n\nWhat should I call you?',
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        activities: [{ child: 'A', activity: 'swim', when: null }],
        language: 'en' as const,
      },
    });
  }
  if (/would like dance/i.test(words)) {
    const lines = input.findLines;
    if (lines.length === 0 && input.search?.ran !== true) {
      return withModelFields(input, {
        reply: 'What should I call you?',
        asks: true,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          findAsk: 'dance',
          findKeywords: ['dance'],
          activities: [
            { child: 'A', activity: 'gymnastics', when: null },
            { child: 'A', activity: 'swimming', when: null },
          ],
          language: 'en' as const,
        },
      });
    }
    const named = lines.some((line) => line.includes('Creative Dance'))
      ? 'I found Creative Dance.'
      : 'I found Tiny Gym and Ultra Swim.';
    return withModelFields(input, {
      reply: `${named}\n\nWant that one?`,
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        findAsk: 'dance',
        findKeywords: ['dance'],
        activities: [
          { child: 'A', activity: 'gymnastics', when: null },
          { child: 'A', activity: 'swimming', when: null },
        ],
        language: 'en' as const,
      },
    });
  }
  if (words === 'watch the full skate class') {
    const line = input.findLines.find((text) => text.includes('Learn to Skate'));
    const ref = line ? (JSON.parse(line) as { ref?: string }).ref : undefined;
    if (!ref) {
      return withModelFields(input, {
        reply: 'Nothing for skate classes in Toronto right now.',
        asks: false,
        saysNothing: true,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          findAsk: 'skate',
          language: 'en' as const,
        },
      });
    }
    return withModelFields(input, {
      reply: 'Learn to Skate is full.\n\nWant that one?',
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        findAsk: 'skate',
        watchRef: ref,
        language: 'en' as const,
      },
    });
  }
  if (words === 'cite the music page') {
    const line = input.findLines.find((text) => text.includes('Making Music'));
    const ref = line ? (JSON.parse(line) as { ref?: string }).ref : undefined;
    return withModelFields(input, {
      reply: ref
        ? `I found Making Music [${ref}].\n\nWant that one?`
        : 'I found Making Music.\n\nWant that one?',
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        findAsk: 'music',
        activities: [{ child: 'A', activity: 'music', when: null }],
        language: 'en' as const,
      },
    });
  }
  if (/music classes/i.test(words)) {
    const lines = input.findLines;
    if (lines.length === 0 && input.search?.ran !== true) {
      return withModelFields(input, {
        reply: BARE_NOTHING,
        asks: false,
        saysNothing: true,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          findAsk: 'music',
          activities: [{ child: null, activity: 'music', when: null }],
          language: 'en' as const,
        },
      });
    }
    const named = lines[0]
      ? ((JSON.parse(lines[0]) as { name?: string }).name ?? 'Making Music')
      : 'Making Music';
    return withModelFields(input, {
      reply: `I found ${named}.\n\nWant that one?`,
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        findAsk: 'music',
        activities: [{ child: 'A', activity: 'music', when: null }],
        language: 'en' as const,
      },
    });
  }
  return scriptedFriendVoice.compose(input);
}
