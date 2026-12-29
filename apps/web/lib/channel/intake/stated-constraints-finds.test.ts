import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ActivityFindOptions, ActivityFinder } from '~/lib/channel/activity/lane';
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
 * Family 435e8b86 and Dec 22 problem 4. The parent already named the activity,
 * the area, the time, the price, and transit. Code keeps those fields, puts
 * venue and distance on the find lines, and does not treat a second name ask
 * or an activities ask as a finished reply.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165550991';
const NOW = new Date('2026-12-25T16:00:00.000Z');
const EMPTY: IntakeCollected = { children: [], postalCode: null };

const DRUM_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/drum-circle/11?locale=en-US';
const PIANO_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/piano-lessons/12?locale=en-US';
const MUSIC_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/making-music/13?locale=en-US';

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

type FindCall = { keyword: string | null; options?: ActivityFindOptions };

function lessonFinder(calls: FindCall[]): ActivityFinder {
  return {
    async find(_query, options) {
      const keyword = options?.toronto?.keyword ?? null;
      calls.push({ keyword, options });
      if (keyword === 'piano') {
        return {
          found: true,
          picks: [
            {
              name: 'Piano Lessons',
              ageFit: 'Age at least 6 yrs',
              when: 'Tuesdays 4:30 PM',
              price: '$70.00',
              venue: 'Bayview Community Centre',
              distanceKm: 1.8,
              area: 'Bayview Village',
              sourceName: 'City of Toronto',
              source: 'web',
              url: PIANO_URL,
            },
            {
              name: 'Making Music',
              ageFit: 'Age at least 6 yrs',
              when: 'Thursdays 6:00 PM',
              price: '$63.72',
              venue: 'Hilltop Cmty School',
              sourceName: 'City of Toronto',
              source: 'web',
              url: MUSIC_URL,
            },
          ],
        };
      }
      if (keyword === 'drum') {
        return {
          found: true,
          picks: [
            {
              name: 'Drum Circle',
              ageFit: 'Age at least 6 yrs',
              when: 'Mondays 4:30 PM',
              price: '$55.00',
              venue: 'York Mills Community Centre',
              distanceKm: 2.1,
              area: 'York Mills',
              sourceName: 'City of Toronto',
              source: 'web',
              url: DRUM_URL,
            },
            {
              name: 'Making Music',
              ageFit: 'Age at least 6 yrs',
              when: 'Thursdays 6:00 PM',
              price: '$63.72',
              venue: 'Hilltop Cmty School',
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
            name: 'Tiny Gym',
            ageFit: 'Age at least 6 yrs',
            when: 'Saturdays 10:00 AM',
            price: '$40.00',
            venue: 'York Mills Community Centre',
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/tiny-gym/1?locale=en-US',
          },
        ],
      };
    },
  };
}

async function statedVoice(input: FriendVoiceInput) {
  const words = input.parentWords.trim();
  const capture: OnboardingCapture = { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' };

  if (/^Toronto, 6$/i.test(words)) {
    capture.city = 'Toronto';
    capture.children = [{ name: null, ageMonths: 72, agePrecision: 'years' }];
    return withModelFields(input, {
      reply: "Toronto, and a 6-year-old. What's their name?",
      asks: true,
      asksKidsName: true,
      capture,
    });
  }

  if (/drum lessons/i.test(words)) {
    capture.findAsk = 'drum';
    capture.findKeywords = ['drum', 'drums'];
    const line = input.findLines.find((text) => {
      try {
        const row = JSON.parse(text) as { name?: string; requested?: string };
        return row.requested === 'drum' || /drum/i.test(row.name ?? '');
      } catch {
        return false;
      }
    });
    const named = line
      ? (JSON.parse(line) as { name?: string; venue?: string; distanceKm?: number })
      : null;
    if (!named) {
      return withModelFields(input, {
        reply: input.search?.ran
          ? 'Looking for drum lessons. Want a later session?'
          : "Looking for drum lessons. What's their name?",
        asks: true,
        asksKidsName: input.search?.ran !== true,
        asksActivities: input.search?.ran !== true,
        capture,
      });
    }
    return withModelFields(input, {
      reply: `${named.name} is at ${named.venue}, ${named.distanceKm} km away.\n\nWant that one?`,
      asks: true,
      capture,
    });
  }

  if (/york mills/i.test(words) || /terrible time/i.test(words) || /late afternoon/i.test(words)) {
    capture.findAsk = input.findAsk ?? 'drum';
    capture.findKeywords = [...(input.findKeywords ?? ['drum'])];
    capture.findArea = 'York Mills and Bayview';
    capture.findPreferCheap = true;
    capture.findShortCommitment = true;
    capture.findPreferTransit = true;
    capture.findTimeOfDay = 'late_afternoon';
    capture.findAvoidMidday = true;
    const line = input.findLines[0];
    const named = line ? (JSON.parse(line) as { name?: string }) : null;
    return withModelFields(input, {
      reply: named
        ? `${named.name} is the later, closer drum class.\n\nWant that one?`
        : 'Looking near York Mills and Bayview.',
      asks: true,
      capture,
    });
  }

  if (/^Tom$/i.test(words)) {
    capture.children = [{ name: 'Tom', ageMonths: null, agePrecision: null }];
    capture.findAsk = input.findAsk ?? 'drum';
    return withModelFields(input, {
      reply: 'Tom. Want the drum class?',
      asks: true,
      capture,
    });
  }

  if (/piano lessons/i.test(words)) {
    capture.findAsk = 'piano';
    capture.findKeywords = ['piano'];
    const line = input.findLines.find((text) => /Piano/i.test(text));
    const named = line ? (JSON.parse(line) as { name?: string }) : null;
    if (!named) {
      return withModelFields(input, {
        reply: 'Looking for piano lessons.',
        asks: false,
        capture,
      });
    }
    return withModelFields(input, {
      reply: `${named.name} is the piano class.\n\nWant that one?`,
      asks: true,
      capture,
    });
  }

  if (input.retry) {
    const line = input.findLines[0];
    const named = line ? (JSON.parse(line) as { name?: string }) : null;
    return withModelFields(input, {
      reply: named ? `${named.name} is still the class.\n\nWant that one?` : 'Want that one?',
      asks: true,
      asksKidsName: false,
      asksActivities: false,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        language: 'en',
        ...(input.findAsk ? { findAsk: input.findAsk } : {}),
      },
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
    friendVoice: { compose: statedVoice },
    readAreaPlace: async (text) => {
      if (/york mills/i.test(text) || /bayview/i.test(text)) {
        return {
          city: 'Toronto',
          area: 'York Mills and Bayview',
          region: 'Ontario',
          country: 'CA',
        };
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
    providerId: `stated-${sequence}`,
    receivedAt: new Date(NOW.getTime() + sequence * 60_000),
  });
}

it('keeps drum, then piano, with venue and distance, and stores the stated constraints', async () => {
  const calls: FindCall[] = [];
  const { fake, transport, deps } = harness(lessonFinder(calls));
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });

  await say('Hey Hale');
  await say('Toronto, 6');
  const afterDrum = transport.bodies().length;
  await say('Looking for drum lessons');
  const drumCalls = calls.filter((call) => call.keyword === 'drum');
  expect(drumCalls.length).toBeGreaterThan(0);
  const drumSent = transport.bodies().slice(afterDrum).join('\n');
  expect(drumSent).toMatch(/Drum Circle/);
  expect(drumSent).not.toMatch(/Making Music|Piano Lessons/);
  expect(drumSent).not.toMatch(/what activities/i);

  const afterDrumSession = await loadOpenSession(fake.db, PHONE);
  expect(afterDrumSession?.firstTouch?.given?.findAsk).toBe('drum');
  expect(afterDrumSession?.firstTouch?.given?.kidsNameAsked).toBe(true);

  await say(
    'Too far, within 15 min of York Mills and Bayview. Not too expensive, short session, on transit. No terrible time in the middle of the day. Late afternoon.',
  );
  const stored = (await loadOpenSession(fake.db, PHONE))?.firstTouch?.given;
  expect(stored?.findAsk).toBe('drum');
  expect(stored?.findArea).toBe('York Mills and Bayview');
  expect(stored?.findPreferCheap).toBe(true);
  expect(stored?.findShortCommitment).toBe(true);
  expect(stored?.findPreferTransit).toBe(true);
  expect(stored?.findTimeOfDay).toBe('late_afternoon');
  expect(stored?.findAvoidMidday).toBe(true);
  const constrained = calls.at(-1);
  expect(constrained?.options?.toronto?.preferCheap).toBe(true);
  expect(constrained?.options?.toronto?.shortCommitment).toBe(true);
  expect(constrained?.options?.toronto?.time).toBe('late_afternoon');
  expect(constrained?.options?.toronto?.avoidMidday).toBe(true);
  expect(constrained?.options?.near).toBe('York Mills and Bayview');

  await say('Tom');
  const afterPiano = transport.bodies().length;
  const callsBeforePiano = calls.length;
  await say('Find piano lessons');
  const pianoCalls = calls.slice(callsBeforePiano);
  expect(pianoCalls.some((call) => call.keyword === 'piano')).toBe(true);
  expect(pianoCalls.every((call) => call.keyword !== 'drum')).toBe(true);
  const pianoSent = transport.bodies().slice(afterPiano).join('\n');
  expect(pianoSent).toMatch(/Piano Lessons/);
  expect(pianoSent).not.toMatch(/Making Music|Drum Circle/);
  expect((await loadOpenSession(fake.db, PHONE))?.firstTouch?.given?.findAsk).toBe('piano');
  expect((await loadOpenSession(fake.db, PHONE))?.collected.children[0]?.name).toBe('Tom');
});

it('puts venue, distance, and area on the drum find line the reply can use', async () => {
  const calls: FindCall[] = [];
  const seenLines: string[] = [];
  const { fake, transport, deps } = harness(lessonFinder(calls));
  deps.friendVoice = {
    async compose(input) {
      seenLines.push(...input.findLines);
      return statedVoice(input);
    },
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale');
  await say('Toronto, 6');
  await say('Looking for drum lessons');
  const drumLine = seenLines.find((line) => {
    try {
      const row = JSON.parse(line) as { name?: string; requested?: string };
      return row.name === 'Drum Circle' && row.requested === 'drum';
    } catch {
      return false;
    }
  });
  expect(drumLine).toBeTruthy();
  expect(JSON.parse(drumLine ?? '{}')).toMatchObject({
    name: 'Drum Circle',
    requested: 'drum',
    venue: 'York Mills Community Centre',
    distanceKm: 2.1,
    area: 'York Mills',
    price: '$55.00',
  });
});

it('does not offer Making Music as the drum result, and still sends a model-written reply', async () => {
  const calls: FindCall[] = [];
  const seenLines: string[] = [];
  const finder: ActivityFinder = {
    async find(_query, options) {
      const keyword = options?.toronto?.keyword ?? null;
      calls.push({ keyword, options });
      return {
        found: true,
        picks: [
          {
            name: 'Making Music',
            ageFit: 'Age at least 6 yrs',
            when: 'Thursdays 6:00 PM',
            price: '$63.72',
            venue: 'Hilltop Cmty School',
            sourceName: 'City of Toronto',
            source: 'web',
            url: MUSIC_URL,
          },
        ],
      };
    },
  };
  const { fake, transport, deps } = harness(finder);
  let drumSearchSpoken = false;
  deps.friendVoice = {
    async compose(input) {
      if (input.search?.ran === true && /drum lessons/i.test(input.parentWords)) {
        drumSearchSpoken = true;
        seenLines.push(...input.findLines);
      }
      return statedVoice(input);
    },
  };
  const say = (body: string) =>
    handleInboundSms(fake.db, inbound(transport, body), { ...deps, now: new Date(NOW) });
  await say('Hey Hale');
  await say('Toronto, 6');
  const before = transport.bodies().length;
  await say('Looking for drum lessons');
  const sent = transport.bodies().slice(before).join('\n');
  expect(calls.some((call) => call.keyword === 'drum')).toBe(true);
  expect(drumSearchSpoken).toBe(true);
  expect(seenLines.some((line) => line.includes('Making Music'))).toBe(false);
  expect(sent.trim().length).toBeGreaterThan(0);
  expect(sent).not.toMatch(/Making Music/);
});
