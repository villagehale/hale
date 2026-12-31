import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ActivityFinder } from '~/lib/channel/activity/lane';
import { linkRef } from '~/lib/channel/coach/activity-links';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import type { IntakeCollected } from './extract';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeSilentAnswerComposer,
} from './fakes';
import type { FriendVoiceInput } from './friend-voice';
import { type IntakeDeps, handleInboundSms } from './machine';
import { EMPTY_ONBOARDING_CAPTURE, type OnboardingCapture } from './onboarding-turn';
import { withModelFields } from './scripted-friend-voice.fixture';
import { FakeTransport, type InboundMessage } from './transport';

/**
 * VIL-977 a. Dec 30 08:21:26 HST, dummy family b62c5396, message 538a049b:
 * intake sent "Nice to meet you, Sam! Smithfield's 6:45 PM Gymnastics is open
 * [link-4ea57c]." The marker is the real ref for that class page. The Google
 * card path sent the model's raw prose and never ran the find-page resolver.
 *
 * Postgres, because the Google card reads the family row before it sends.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14375550177';
const NOW = new Date('2026-12-30T18:20:44.000Z');
const EMPTY: IntakeCollected = { children: [], postalCode: null };
const SMITHFIELD_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/gymnastics---beginner/205038?locale=en-US';
const MARKER = /\[link-[0-9a-f]{6}\]/i;

let db: TestDb;

beforeEach(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  db = await createTestDb();
  vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
  vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
  vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'true');
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'false');
  vi.stubEnv('APP_URL', 'https://app.example.com');
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ error: { code: 2001 } }, { status: 400 })),
  );
});

afterEach(async () => {
  process.env.APP_ENCRYPTION_KEY = '';
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await db.close();
});

it('resolves a cited find ref on the Google-card intake reply, including the Prod inline marker', async () => {
  expect(linkRef(SMITHFIELD_URL)).toBe('link-4ea57c');

  const { transport, deps } = harness();
  const say = talk(transport, deps);

  await say(
    'Hi! I am in east-end Toronto looking for beginner gymnastics for my daughter Ada, she is 6.',
  );
  const beforeName = transport.bodies().length;
  await say(
    'You can call me Sam! Is there a Tuesday 6:45 PM Gymnastics - Beginner class starting Jan 5?',
  );
  const sent = transport.bodies().slice(beforeName);

  expect(sent.join('\n')).not.toMatch(MARKER);
  expect(sent.some((body) => body.includes(SMITHFIELD_URL))).toBe(true);
  expect(sent.some((body) => body.includes('to=google'))).toBe(true);
});

function harness(): { transport: FakeTransport; deps: IntakeDeps } {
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
    weekFinder: smithfieldFinder(),
    friendVoice: { compose: leakVoice },
    readAreaPlace: async (text) => {
      if (/east[- ]end|toronto/i.test(text)) {
        return { city: 'Toronto', area: 'east end', region: 'Ontario', country: 'CA' };
      }
      return null;
    },
    now: NOW,
  };
  return { transport, deps };
}

let sequence = 0;
function talk(transport: FakeTransport, deps: IntakeDeps) {
  return (body: string) =>
    handleInboundSms(db.database, inbound(transport, body), { ...deps, now: new Date(NOW) });
}

function inbound(transport: FakeTransport, body: string): InboundMessage {
  sequence += 1;
  return transport.inbound(PHONE, body, {
    providerId: `vil977-${sequence}`,
    receivedAt: new Date(NOW.getTime() + sequence * 60_000),
  });
}

function smithfieldFinder(): ActivityFinder {
  return {
    async find() {
      return {
        found: true,
        picks: [
          {
            name: 'Gymnastics - Beginner',
            ageFit: 'Age at least 6 yrs but less than 13 yrs',
            when: 'Tuesdays 6:45 PM - 7:45 PM, Smithfield',
            price: '$62.10',
            openings: 3,
            sourceName: 'City of Toronto',
            source: 'web',
            url: SMITHFIELD_URL,
          },
        ],
      };
    },
  };
}

async function leakVoice(input: FriendVoiceInput) {
  const words = input.parentWords.trim();
  const capture: OnboardingCapture = {
    ...EMPTY_ONBOARDING_CAPTURE,
    language: 'en',
    city: 'Toronto',
    findArea: 'east end',
    findAsk: 'gymnastics',
    findKeywords: ['gymnastics'],
    children: [{ name: 'Ada', ageMonths: 72, agePrecision: 'years' }],
  };
  const ref = findRef(input);

  if (/call me Sam/i.test(words)) {
    capture.parentName = 'Sam';
    const cited = ref ?? 'link-4ea57c';
    return withModelFields(input, {
      reply: [
        `Nice to meet you, Sam! Smithfield's 6:45 PM Gymnastics is open [${cited}].`,
        "Want me to watch your Gmail and calendar for Ada's stuff?",
        'Google shows an unverified app screen, tap Advanced then continue.',
      ].join('\n\n'),
      asks: true,
      connectorsOffered: ['gmail', 'calendar'],
      capture,
    });
  }

  return withModelFields(input, {
    reply: ref
      ? `Gymnastics - Beginner is open Tuesday at Smithfield [${ref}].\n\nWhat should I call you?`
      : "Got it, east-end Toronto and gymnastics for Ada.\n\nWhat should I call you?",
    asks: true,
    capture,
  });
}

function findRef(input: FriendVoiceInput): string | null {
  for (const line of input.findLines) {
    try {
      const parsed = JSON.parse(line) as { ref?: unknown };
      if (typeof parsed.ref === 'string' && parsed.ref.trim()) return parsed.ref.trim();
    } catch {
      // A line that is not fields has no ref.
    }
  }
  return null;
}
