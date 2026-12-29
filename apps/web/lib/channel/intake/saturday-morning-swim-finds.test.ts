import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { rankPicksByConstraints } from '~/lib/channel/activity/find-constraints';
import type { ActivityFindOptions, ActivityFinder, ActivityPick } from '~/lib/channel/activity/lane';
import { resetTorontoPlaceCache } from '~/lib/channel/activity/toronto-place';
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
import { EMPTY_ONBOARDING_CAPTURE, type OnboardingCapture } from './onboarding-turn';
import { withModelFields } from './scripted-friend-voice.fixture';
import { loadOpenSession } from './session';
import { FakeTransport, type InboundMessage } from './transport';

/**
 * Saturday mornings, max $20 a class, a 7-year-old, Toronto east end.
 * The model names those constraints as structured find fields. Search and
 * ranking keep a mismatch off the find lines the reply can offer as a fit.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165550992';
const NOW = new Date('2026-12-29T00:30:00.000Z');
const EMPTY: IntakeCollected = { children: [], postalCode: null };

const GUARDIAN_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/guardian-swim-1/223218?locale=en-US';
const ULTRA_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/adapted-ultra-swim/223219?locale=en-US';
const SATURDAY_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/ultra-swim-1/223220?locale=en-US';

type StatedCapture = OnboardingCapture;

type FindCall = { keyword: string | null; options?: ActivityFindOptions };

beforeEach(() => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
  vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
  vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'true');
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'false');
  resetTorontoPlaceCache();
  vi.stubGlobal('fetch', async () => ({
    ok: true,
    json: async () => ({ features: [] }),
  }));
});

afterEach(() => {
  process.env.APP_ENCRYPTION_KEY = '';
  resetTorontoPlaceCache();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** The catalog ranks before it returns. runNamedFind keeps that order. */
function catalogRanked(
  picks: readonly ActivityPick[],
  options?: ActivityFindOptions,
): ActivityPick[] {
  const marked = picks.map((pick) =>
    pick.name.trim().toLowerCase().startsWith('adapted ') ? { ...pick, adapted: true } : pick,
  );
  return rankPicksByConstraints(marked, {
    day: options?.day ?? options?.toronto?.day ?? null,
    time: options?.timeOfDay ?? options?.toronto?.time ?? null,
    maxPrice: options?.maxPrice ?? options?.toronto?.maxPrice ?? null,
    ageMonths: options?.ageMonths,
    openSpots: true,
  });
}

function swimFinder(calls: FindCall[]): ActivityFinder {
  return {
    async find(_query, options) {
      const keyword = options?.toronto?.keyword ?? options?.toronto?.catalog ?? null;
      calls.push({ keyword: typeof keyword === 'string' ? keyword : null, options });
      return {
        found: true,
        picks: catalogRanked(
          [
            {
              name: 'Guardian Swim 1',
              ageFit: 'Age at least 6m but less than 6 yrs',
              when: 'Mondays 4:30 PM - 5:00 PM',
              price: '$56.43',
              venue: 'Agincourt Cmty Rec Centre',
              sourceName: 'City of Toronto',
              source: 'web',
              url: GUARDIAN_URL,
            },
            {
              name: 'Adapted Ultra Swim Beginner',
              ageFit: 'Age at least 5 yrs but less than 17 yrs',
              when: 'Mondays 5:00 PM - 5:30 PM',
              price: '$117.32',
              venue: 'Agincourt Cmty Rec Centre',
              sourceName: 'City of Toronto',
              source: 'web',
              url: ULTRA_URL,
            },
            {
              name: 'Ultra Swim 1',
              ageFit: 'Age at least 5 yrs but less than 17 yrs',
              when: 'Saturdays 9:00 AM - 9:30 AM',
              price: '$18.00',
              venue: 'East York Cmty Centre',
              sourceName: 'City of Toronto',
              source: 'web',
              url: SATURDAY_URL,
            },
          ],
          options,
        ),
      };
    },
  };
}

function namedFrom(input: FriendVoiceInput): string | null {
  const line = input.findLines.find((text) => {
    try {
      const row = JSON.parse(text) as { name?: string; misses?: unknown };
      return typeof row.name === 'string' && row.misses == null;
    } catch {
      return false;
    }
  });
  if (!line) return null;
  try {
    const row = JSON.parse(line) as { name?: string };
    return row.name ?? null;
  } catch {
    return null;
  }
}

async function saturdayVoice(input: FriendVoiceInput) {
  const words = input.parentWords.trim();
  const capture: StatedCapture = { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' };

  if (/east end/i.test(words) && /\b7\b/.test(words)) {
    capture.city = 'Toronto';
    capture.findArea = 'east end';
    capture.children = [{ name: null, ageMonths: 84, agePrecision: 'years' }];
    capture.ageGiven = true;
    const found = namedFrom(input);
    return withModelFields(input, {
      reply: found
        ? `${found} is on in the east end.\n\nWhat's their name?`
        : "Toronto east end, and a 7-year-old. What's their name?",
      asks: true,
      asksKidsName: true,
      capture,
    });
  }

  if (/saturday mornings/i.test(words) || /\$20/.test(words)) {
    capture.findAsk = 'swim';
    capture.findKeywords = ['swim'];
    capture.findArea = 'east end';
    capture.findDay = 'saturday';
    capture.findTimeOfDay = 'morning';
    capture.findMaxPrice = 20;
    const found = namedFrom(input);
    return withModelFields(input, {
      reply: found
        ? `${found} is a Saturday morning swim under $20.\n\nWant that one?`
        : 'Looking for a Saturday morning swim under $20.',
      asks: true,
      capture,
    });
  }

  return withModelFields(input, {
    reply: "What's their name?",
    asks: true,
    asksKidsName: true,
    capture,
  });
}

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
    friendVoice: { compose: saturdayVoice },
    readAreaPlace: async (text) => {
      if (/east end/i.test(text)) {
        return { city: 'Toronto', area: 'east end', region: 'Ontario', country: 'CA' };
      }
      return null;
    },
    now: NOW,
  };
  return { fake, transport, deps };
}

let sequence = 0;
function inbound(transport: FakeTransport, body: string): InboundMessage {
  sequence += 1;
  return transport.inbound(PHONE, body, {
    providerId: `saturday-${sequence}`,
    receivedAt: new Date(NOW.getTime() + sequence * 60_000),
  });
}

it('keeps Saturday morning, $20, and age 7 off Monday over-budget swim fits', async () => {
  const calls: FindCall[] = [];
  const seenLines: string[] = [];
  const { fake, transport, deps } = harness(swimFinder(calls));
  deps.friendVoice = {
    async compose(input) {
      if (
        input.search?.ran === true &&
        (/saturday mornings/i.test(input.parentWords) || /\$20/.test(input.parentWords))
      ) {
        seenLines.push(...input.findLines);
      }
      return saturdayVoice(input);
    },
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto east end, my kid is 7');
  const before = transport.bodies().length;
  await say('Swim Saturday mornings, max $20 a class');

  const stored = (await loadOpenSession(fake.db, PHONE))?.firstTouch?.given;
  expect(stored?.findDay).toBe('saturday');
  expect(stored?.findTimeOfDay).toBe('morning');
  expect(stored?.findMaxPrice).toBe(20);

  const swimCall = calls.find((call) => call.options?.toronto?.catalog === 'swim');
  expect(swimCall?.options?.ageMonths).toEqual([84]);
  expect(swimCall?.options?.toronto?.time).toBe('morning');
  expect(swimCall?.options?.toronto?.day).toBe('saturday');
  expect(swimCall?.options?.toronto?.maxPrice).toBe(20);

  const fitLines = seenLines.filter((line) => {
    try {
      const row = JSON.parse(line) as { misses?: unknown };
      return row.misses == null;
    } catch {
      return false;
    }
  });
  expect(fitLines.some((line) => line.includes('Ultra Swim 1'))).toBe(true);
  expect(fitLines.some((line) => line.includes('Guardian Swim 1'))).toBe(false);
  expect(fitLines.some((line) => line.includes('Adapted Ultra Swim Beginner'))).toBe(false);

  const sent = transport.bodies().slice(before).join('\n');
  expect(sent).toMatch(/Ultra Swim 1/);
  expect(sent).not.toMatch(/Guardian Swim 1/);
  expect(sent).not.toMatch(/Adapted Ultra Swim Beginner/);
});

it('marks the closest Monday swim as a miss when nothing is Saturday morning under $20', async () => {
  const seenLines: string[] = [];
  const finder: ActivityFinder = {
    async find(_query, options) {
      return {
        found: true,
        picks: catalogRanked(
          [
            {
              name: 'Guardian Swim 1',
              ageFit: 'Age at least 6m but less than 6 yrs',
              when: 'Mondays 4:30 PM - 5:00 PM',
              price: '$56.43',
              venue: 'Agincourt Cmty Rec Centre',
              sourceName: 'City of Toronto',
              source: 'web',
              url: GUARDIAN_URL,
            },
            {
              name: 'Adapted Ultra Swim Beginner',
              ageFit: 'Age at least 5 yrs but less than 17 yrs',
              when: 'Mondays 5:00 PM - 5:30 PM',
              price: '$117.32',
              venue: 'Agincourt Cmty Rec Centre',
              sourceName: 'City of Toronto',
              source: 'web',
              url: ULTRA_URL,
            },
          ],
          options,
        ),
      };
    },
  };
  const { fake, transport, deps } = harness(finder);
  deps.friendVoice = {
    async compose(input) {
      if (
        input.search?.ran === true &&
        (/saturday mornings/i.test(input.parentWords) || /\$20/.test(input.parentWords))
      ) {
        seenLines.push(...input.findLines);
      }
      const words = input.parentWords.trim();
      if (/saturday mornings/i.test(words) || /\$20/.test(words)) {
        const capture: OnboardingCapture = {
          ...EMPTY_ONBOARDING_CAPTURE,
          language: 'en',
          findAsk: 'swim',
          findKeywords: ['swim'],
          findArea: 'east end',
          findDay: 'saturday',
          findTimeOfDay: 'morning',
          findMaxPrice: 20,
        };
        const miss = input.findLines
          .map((line) => {
            try {
              return JSON.parse(line) as { name?: string; misses?: string[] };
            } catch {
              return null;
            }
          })
          .find((row) => row?.misses && row.misses.length > 0);
        return withModelFields(input, {
          reply: miss?.name
            ? `${miss.name} is the closest, and it misses ${miss.misses?.join(', ')}.\n\nWant me to look at another day?`
            : 'Nothing on Saturday morning under $20.\n\nWant me to look at another day?',
          asks: true,
          capture,
        });
      }
      return saturdayVoice(input);
    },
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale');
  await say('Toronto east end, my kid is 7');
  await say('Swim Saturday mornings, max $20 a class');
  expect(seenLines.length).toBeGreaterThan(0);
  expect(
    seenLines.every((line) => {
      try {
        const row = JSON.parse(line) as { misses?: unknown };
        return Array.isArray(row.misses) && row.misses.length > 0;
      } catch {
        return false;
      }
    }),
  ).toBe(true);
  expect(
    seenLines.some((line) => {
      try {
        const row = JSON.parse(line) as { misses?: unknown };
        return row.misses == null;
      } catch {
        return false;
      }
    }),
  ).toBe(false);
});
