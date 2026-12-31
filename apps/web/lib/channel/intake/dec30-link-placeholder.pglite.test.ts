import { schema } from '@hale/db';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ActivityFinder } from '~/lib/channel/activity/lane';
import { linkRef } from '~/lib/channel/coach/activity-links';
import { fakeLinq } from '~/lib/channel/linq/one-linq-key.fixture';
import { createLinqPhoneTransport } from '~/lib/channel/linq/transport';
import {
  UNRESOLVED_FIND_REF,
  parentSmsOutboundViolations,
} from '~/lib/channel/parent-sms-outbound-guard.fixture';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { sendGoogleConnectorCard } from './connector-offer';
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
import type { InboundMessage } from './transport';

/**
 * Dec 30 Google-card intake leak, guarded at the Linq send boundary.
 * The model's `[link-4ea57c]` must not appear in any body Linq posts.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14375550177';
const FROM = '+14165550100';
const CHAT = 'chat-dec30-link';
const NOW = new Date('2026-12-30T18:20:44.000Z');
const EMPTY: IntakeCollected = { children: [], postalCode: null };
const SMITHFIELD_URL =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/gymnastics---beginner/205038?locale=en-US';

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
  vi.stubEnv('LINQ_FROM_E164', FROM);
  vi.stubEnv('URL_OWN_BUBBLE_ENABLED', '');
  // Model and preview HTTP stay off the network. Linq posts use the fake wire.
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

it('Google-card intake never posts a [link-] placeholder on the Linq wire', async () => {
  expect(linkRef(SMITHFIELD_URL)).toBe('link-4ea57c');
  const linq = fakeLinq([], { directChat: CHAT });
  const transport = createLinqPhoneTransport({ fetch: linq.fetch });
  const { deps } = harness(transport);
  const say = talk(transport, deps);

  await say(
    'Hi! I am in east-end Toronto looking for beginner gymnastics for my daughter Ada, she is 6.',
  );
  await say(
    'You can call me Sam! Is there a Tuesday 6:45 PM Gymnastics - Beginner class starting Jan 5?',
  );

  expect(linq.bubbles.length).toBeGreaterThan(0);
  expect(linq.bubbles.join('\n')).not.toMatch(UNRESOLVED_FIND_REF);
  expect(parentSmsOutboundViolations(linq.bubbles, { urlOwnBubble: false })).toEqual([]);
  expect(linq.bubbles.some((body) => body.includes(SMITHFIELD_URL))).toBe(true);
  expect(linq.bubbles.some((body) => body.includes('to=google'))).toBe(true);
});

it('a leftover [link-] marker on the Google card never reaches the Linq wire', async () => {
  const parent = await seedParent();
  const linq = fakeLinq([], { directChat: CHAT });
  const transport = createLinqPhoneTransport({ fetch: linq.fetch });

  expect(
    await sendGoogleConnectorCard(
      db.database,
      {
        ...parent,
        phoneE164: PHONE,
        now: NOW,
        ridesReply: true,
        inGroup: false,
        voice: "Nice to meet you, Sam! Smithfield's 6:45 PM Gymnastics is open [link-4ea57c].",
      },
      { transport, threadMessage: async () => 'conv-1' },
    ),
  ).toBe('sent');

  expect(linq.bubbles.length).toBeGreaterThan(0);
  expect(parentSmsOutboundViolations(linq.bubbles, { urlOwnBubble: false })).toEqual([]);
  expect(linq.bubbles.join('\n')).not.toMatch(UNRESOLVED_FIND_REF);
});

async function seedParent() {
  const [family] = await db.database
    .insert(schema.families)
    .values({ displayName: 'Dec 30 card family', provinceOrState: 'ON' })
    .returning({ id: schema.families.id });
  const [user] = await db.database
    .insert(schema.users)
    .values({ externalAuthId: 'sms:dec30-card', name: 'Sam', timezone: 'America/Toronto' })
    .returning({ id: schema.users.id });
  const familyId = family?.id as string;
  const parentUserId = user?.id as string;
  await db.database
    .insert(schema.familyMembers)
    .values({ familyId, userId: parentUserId, role: 'primary_parent' });
  await db.database.insert(schema.parentChannels).values({
    userId: parentUserId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(PHONE),
    phoneE164Hash: phoneBlindIndex(PHONE),
    verifiedAt: new Date('2026-12-01T00:00:00.000Z'),
  });
  return { familyId, parentUserId };
}

function harness(transport: IntakeDeps['transport']): { deps: IntakeDeps } {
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
  return { deps };
}

let sequence = 0;
function talk(transport: IntakeDeps['transport'], deps: IntakeDeps) {
  return (body: string) =>
    handleInboundSms(db.database, inbound(body), { ...deps, transport, now: new Date(NOW) });
}

function inbound(body: string): InboundMessage {
  sequence += 1;
  return {
    from: PHONE,
    body,
    providerId: `dec30-link-${sequence}`,
    receivedAt: new Date(NOW.getTime() + sequence * 60_000),
  };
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
      : 'Got it, east-end Toronto and gymnastics for Ada.\n\nWhat should I call you?',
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
