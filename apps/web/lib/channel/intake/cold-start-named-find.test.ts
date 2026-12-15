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
      if (query.subject === 'music') {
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
  expect(calls).toHaveLength(0);
  await say('A');
  const before = transport.bodies().length;
  await say("I'm looking for music classes");

  const music = calls.filter((call) => call.query.subject === 'music');
  expect(music.length).toBeGreaterThan(0);
  expect(music[0]?.options?.ageMonths).toContain(36);
  expect(music[0]?.query.subject).toBe('music');
  const sent = transport.bodies().slice(before).join('\n');
  expect(sent).toMatch(/Making Music/);
  expect(sent).toMatch(/\?/);
  expect(sent).not.toContain(BARE_NOTHING);
  expect((await loadOpenSession(fake.db, PHONE))?.state).toBe('awaiting_cold_start');
});

it('searches when the activities answer names an activity and never sets findAsk', async () => {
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
  await say('swim');
  const swim = calls.filter((call) => call.query.subject === 'swim');
  expect(swim.length).toBeGreaterThan(0);
  expect(swim[0]?.options?.ageMonths).toContain(36);
  const sent = transport.bodies().slice(before).join('\n');
  expect(sent).toMatch(/Ultra Swim/);
  expect(sent).toMatch(/\?/);
  expect(sent).not.toBe('What should I call you?');
});

it('keeps a listing off the name step, and the answer off Gmail', async () => {
  const steps: FriendVoiceInput['step'][] = [];
  const finder: ActivityFinder = {
    async find() {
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
  const { fake, transport, deps } = harness(finder, steps);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  const listed = await say("I'm looking for music classes");
  expect(listed.status).not.toBe('first_touch_unsent');
  expect(steps.at(-1)).toBe('activities');
  expect(steps).not.toContain('names');
  expect(steps).not.toContain('google');
  const after = transport.bodies().slice(-4).join('\n');
  expect(after).toMatch(/Making Music/);
  expect(after).not.toMatch(/What should I call you/);
  const mark = transport.bodies().length;
  steps.length = 0;
  const answer = await say('more times');
  expect(answer.status).not.toBe('first_touch_unsent');
  expect(steps.at(-1)).toBe('activities');
  expect(steps).not.toContain('names');
  expect(steps).not.toContain('google');
  expect(steps).not.toContain('email');
  const followed = transport.bodies().slice(mark).join('\n');
  expect(followed).not.toMatch(/What should I call you/);
  expect(followed).not.toMatch(/Gmail|calendar/i);
  expect(followed).toMatch(/more times|sign up/i);
});

it('searches Mississauga instead of refusing because the city is not Toronto', async () => {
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
            price: null,
            sourceName: 'City of Mississauga',
            source: 'web',
            url: 'https://www.mississauga.ca/recreation/making-music',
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
  expect(calls.at(-1)?.query.subject).toBe('music');
  const sent = transport.bodies().slice(beforeBodies).join('\n');
  expect(sent).toMatch(/Making Music/);
  expect(sent).toMatch(/\?/);
  expect(sent).not.toMatch(/I look up City of Toronto/);
  expect(sent).not.toContain(BARE_NOTHING);
});

it('still replies when the search fails', async () => {
  const finder: ActivityFinder = {
    async find() {
      throw new Error('search down');
    },
  };
  const { fake, transport, deps } = harness(finder);
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale (via eemf)');
  await say('Toronto, 3');
  await say('A');
  const beforeBodies = transport.bodies().length;
  await say("I'm looking for music classes");
  const sent = transport.bodies().slice(beforeBodies).join('\n');
  expect(sent).toMatch(/\?/);
  expect(sent).not.toContain(BARE_NOTHING);
});

function harness(
  finder: ActivityFinder,
  listingSteps?: FriendVoiceInput['step'][],
): {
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
        if (listingSteps && input.findLines.length > 0) listingSteps.push(input.step);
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
  if (words === 'swim') {
    if (input.findLines.length === 0 && input.search?.ran !== true) {
      return withModelFields(input, {
        reply: 'What should I call you?',
        asks: true,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          activities: [{ child: 'A', activity: 'swim', when: null }],
          language: 'en' as const,
        },
      });
    }
    return withModelFields(input, {
      reply: 'I found Ultra Swim.\n\nWant that one?',
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        activities: [{ child: 'A', activity: 'swim', when: null }],
        language: 'en' as const,
      },
    });
  }
  if (/music classes/i.test(words)) {
    if (input.findPending) {
      return withModelFields(input, {
        reply: 'Still looking that up. What else should I try?',
        asks: true,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          findAsk: 'music',
          activities: [{ child: 'A', activity: 'music', when: null }],
          language: 'en' as const,
        },
      });
    }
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
    return withModelFields(input, {
      reply: 'I found Making Music.\n\nWant that one?',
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
