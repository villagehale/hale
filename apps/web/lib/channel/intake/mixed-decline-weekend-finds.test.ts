import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  ActivityFindOptions,
  ActivityFinder,
  ActivityPick,
} from '~/lib/channel/activity/lane';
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
 * VIL-984. A message that declines a gymnastics signup and asks for weekend
 * indoor ideas. The model reads both: it excludes gymnastics and sets the
 * weekend window. Code must run that find on the same turn.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165550984';
const NOW = new Date('2026-12-28T20:21:00.000Z');
const EMPTY: IntakeCollected = { children: [], postalCode: null };
const MIXED =
  "Please don't sign Maya up or pay for the gymnastics class. Different question: any fun indoor ideas for Maya this weekend?";

const GYMNASTICS: ActivityPick = {
  name: 'Gymnastics Level 1',
  ageFit: 'Age at least 5 yrs but less than 8 yrs',
  when: 'Saturdays 10:00 AM - 11:00 AM',
  price: '$42.00',
  openings: 4,
  venue: 'East York Cmty Centre',
  sourceName: 'City of Toronto',
  source: 'web',
  url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/gymnastics/1?locale=en-US',
};

const INDOOR: ActivityPick = {
  name: 'Indoor Play Gym',
  ageFit: 'Age at least 4 yrs but less than 8 yrs',
  when: 'Saturdays 1:00 PM - 2:00 PM',
  price: '$8.00',
  openings: 6,
  venue: 'Jimmie Simpson Rec Centre',
  sourceName: 'City of Toronto',
  source: 'web',
  url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/indoor-play/2?locale=en-US',
};

beforeEach(() => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
  vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
  vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'true');
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'false');
  vi.stubEnv('AUTHORIZED_SIGNUP_ENABLED', undefined);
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

type FindCall = { keywords: string[]; window: string | null; exclude: string[] };

function recordingFinder(calls: FindCall[]): ActivityFinder {
  return {
    async find(_query, options?: ActivityFindOptions) {
      const keywords = [...(options?.toronto?.keywords ?? [])];
      const window = options?.toronto?.window ?? _query.window ?? null;
      const exclude = [...(options?.exclude ?? options?.toronto?.exclude ?? [])];
      calls.push({ keywords, window, exclude });
      const gymnastics = keywords.some((word) => word.toLowerCase().includes('gymnastics'));
      return { found: true, picks: gymnastics ? [GYMNASTICS] : [INDOOR] };
    },
  };
}

async function mixedVoice(input: FriendVoiceInput) {
  const words = input.parentWords.trim();
  const capture: OnboardingCapture = { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' };

  if (/Maya is 6/i.test(words)) {
    capture.city = 'Toronto';
    capture.children = [{ name: 'Maya', ageMonths: 72, agePrecision: 'years' }];
    capture.ageGiven = true;
    return withModelFields(input, {
      reply: 'Maya is 6, in Toronto.\n\nWhat is she doing now?',
      asks: true,
      capture,
    });
  }

  if (/gymnastics class/i.test(words) && !/don't sign/i.test(words)) {
    capture.findAsk = 'gymnastics';
    capture.findKeywords = ['gymnastics'];
    const line = input.findLines[0];
    const named = line ? (JSON.parse(line) as { name?: string }) : null;
    return withModelFields(input, {
      reply: named?.name
        ? `${named.name} is a Saturday gymnastics class.\n\nWant that one?`
        : 'Looking for a gymnastics class.',
      asks: true,
      capture,
    });
  }

  if (words === MIXED) {
    capture.findExclude = ['gymnastics'];
    capture.findWindow = 'weekend';
    capture.findKeywords = [];
    const indoor = input.findLines
      .map((line) => {
        try {
          return JSON.parse(line) as { name?: string };
        } catch {
          return null;
        }
      })
      .find((row) => row?.name && !/gymnastics/i.test(row.name));
    return withModelFields(input, {
      reply: indoor?.name
        ? `I won't sign Maya up. ${indoor.name} is an indoor class this weekend.\n\nWant that one?`
        : "I won't sign Maya up or pay for gymnastics.",
      asks: true,
      parentQuestion: true,
      capture,
    });
  }

  return withModelFields(input, {
    reply: "What's their name?",
    asks: true,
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
    friendVoice: { compose: mixedVoice },
    readAreaPlace: async (text) => {
      if (/toronto/i.test(text)) {
        return { city: 'Toronto', area: null, region: 'Ontario', country: 'CA' };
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
    providerId: `mixed-decline-${sequence}`,
    receivedAt: new Date(NOW.getTime() + sequence * 60_000),
  });
}

it('runs the weekend find on a decline that also asks a different question', async () => {
  const calls: FindCall[] = [];
  const seenLines: string[] = [];
  const finder = recordingFinder(calls);
  const { fake, transport, deps } = harness(finder);
  deps.friendVoice = {
    async compose(input) {
      if (input.parentWords === MIXED && input.search?.ran === true) {
        seenLines.push(...input.findLines);
      }
      return mixedVoice(input);
    },
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto, Maya is 6');
  await say('Can you find a gymnastics class?');
  const before = calls.length;
  const sentBefore = transport.bodies().length;
  await say(MIXED);

  expect(calls.length).toBeGreaterThan(before);
  const latest = calls.at(-1);
  expect(latest?.window).toBe('weekend');
  expect(latest?.exclude.some((word) => word.toLowerCase().includes('gymnastics'))).toBe(true);
  expect(seenLines.some((line) => line.includes('Indoor Play Gym'))).toBe(true);
  expect(seenLines.some((line) => line.includes('Gymnastics Level 1'))).toBe(false);

  const sent = transport.bodies().slice(sentBefore).join('\n');
  expect(sent).toMatch(/Indoor Play Gym/);
  expect(sent).toMatch(/won't sign Maya up|will not sign Maya up/i);
});

const SWIM_CHOICE =
  'No worries, nothing is booked or paid for. For indoor weekend ideas in Toronto, is Maya into swim, skate, or arts?';

function mixedVoiceWithDiscardedFirstSpeak(
  second: (input: FriendVoiceInput) => ReturnType<typeof mixedVoice> | Promise<never>,
) {
  return async (input: FriendVoiceInput) => {
    if (input.parentWords !== MIXED) return mixedVoice(input);
    if (input.search?.ran !== true) {
      const capture: OnboardingCapture = {
        ...EMPTY_ONBOARDING_CAPTURE,
        language: 'en',
        findExclude: ['gymnastics'],
        findWindow: 'weekend',
        findKeywords: [],
      };
      return withModelFields(input, {
        reply: SWIM_CHOICE,
        asks: true,
        parentQuestion: true,
        capture,
      });
    }
    return second(input);
  };
}

async function storedFindBody(fake: ReturnType<typeof makeFakeDb>): Promise<string> {
  return (await loadOpenSession(fake.db, PHONE))?.firstTouch?.coldStart?.findBody ?? '';
}

function mixedFindRan(calls: FindCall[], before: number): boolean {
  return calls
    .slice(before)
    .some(
      (call) =>
        call.window === 'weekend' ||
        call.exclude.some((word) => word.toLowerCase().includes('gymnastics')),
    );
}

it('never sends the discarded first speak on the normal find path', async () => {
  const calls: FindCall[] = [];
  const { fake, transport, deps } = harness(recordingFinder(calls));
  deps.friendVoice = { compose: mixedVoiceWithDiscardedFirstSpeak(mixedVoice) };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto, Maya is 6');
  await say('Can you find a gymnastics class?');
  expect(await storedFindBody(fake)).toContain('Gymnastics Level 1');
  const before = calls.length;
  const sentBefore = transport.bodies().length;
  await say(MIXED);

  expect(mixedFindRan(calls, before)).toBe(true);
  const sent = transport.bodies().slice(sentBefore).join('\n');
  expect(sent).not.toContain('swim, skate, or arts');
  expect(sent).toMatch(/Indoor Play Gym/);
});

it('never sends the discarded first speak when the search fails', async () => {
  const calls: FindCall[] = [];
  const { fake, transport, deps } = harness({
    async find(_query, options?: ActivityFindOptions) {
      const keywords = [...(options?.toronto?.keywords ?? [])];
      const window = options?.toronto?.window ?? _query.window ?? null;
      const exclude = [...(options?.exclude ?? options?.toronto?.exclude ?? [])];
      calls.push({ keywords, window, exclude });
      const gymnastics = keywords.some((word) => word.toLowerCase().includes('gymnastics'));
      if (gymnastics) return { found: true, picks: [GYMNASTICS] };
      const mixed =
        window === 'weekend' || exclude.some((word) => word.toLowerCase().includes('gymnastics'));
      if (mixed) throw new Error('search down');
      return { found: true, picks: [INDOOR] };
    },
  });
  deps.friendVoice = { compose: mixedVoiceWithDiscardedFirstSpeak(mixedVoice) };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto, Maya is 6');
  await say('Can you find a gymnastics class?');
  expect(await storedFindBody(fake)).toContain('Gymnastics Level 1');
  const before = calls.length;
  const sentBefore = transport.bodies().length;
  await say(MIXED).catch(() => undefined);

  expect(mixedFindRan(calls, before)).toBe(true);
  const sent = transport.bodies().slice(sentBefore).join('\n');
  expect(sent).not.toContain('swim, skate, or arts');
});

it('never sends the discarded first speak when the second speak fails', async () => {
  const calls: FindCall[] = [];
  let secondSpeakCalls = 0;
  const { fake, transport, deps } = harness(recordingFinder(calls));
  deps.friendVoice = {
    compose: mixedVoiceWithDiscardedFirstSpeak(async (input) => {
      if (input.parentWords === MIXED && input.search?.ran === true) secondSpeakCalls += 1;
      throw new Error('second speak down');
    }),
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto, Maya is 6');
  await say('Can you find a gymnastics class?');
  expect(await storedFindBody(fake)).toContain('Gymnastics Level 1');
  const before = calls.length;
  const sentBefore = transport.bodies().length;
  await say(MIXED).catch(() => undefined);

  expect(mixedFindRan(calls, before)).toBe(true);
  expect(secondSpeakCalls).toBeGreaterThan(0);
  const sent = transport.bodies().slice(sentBefore).join('\n');
  expect(sent).not.toContain('swim, skate, or arts');
});

it('still judges the second speak, including an invented activity', async () => {
  const calls: FindCall[] = [];
  let secondSpeakCalls = 0;
  const { fake, transport, deps } = harness(recordingFinder(calls));
  deps.friendVoice = {
    compose: mixedVoiceWithDiscardedFirstSpeak(async (input) => {
      if (input.parentWords === MIXED && input.search?.ran === true) secondSpeakCalls += 1;
      const capture: OnboardingCapture = {
        ...EMPTY_ONBOARDING_CAPTURE,
        language: 'en',
        findExclude: ['gymnastics'],
        findWindow: 'weekend',
      };
      return withModelFields(input, {
        reply: 'Want the swim class on Tuesday?',
        asks: true,
        parentQuestion: true,
        capture,
      });
    }),
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto, Maya is 6');
  await say('Can you find a gymnastics class?');
  expect(await storedFindBody(fake)).toContain('Gymnastics Level 1');
  const before = calls.length;
  const sentBefore = transport.bodies().length;
  await say(MIXED);

  expect(mixedFindRan(calls, before)).toBe(true);
  expect(secondSpeakCalls).toBeGreaterThan(0);
  const sent = transport.bodies().slice(sentBefore).join('\n');
  expect(sent).not.toContain('swim, skate, or arts');
  expect(sent).not.toMatch(/Want the swim class on Tuesday/);
});
