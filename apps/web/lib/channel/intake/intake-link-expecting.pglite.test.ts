import { schema } from '@hale/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeInboundText } from '~/lib/channel/inbound-route';
import { HALE_CONTACT_FIRST_NAME } from '~/lib/channel/linq/contact-card';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeSilentAnswerComposer,
} from './fakes';
import type { FriendVoiceInput } from './friend-voice';
import { findResult } from './golden-conversation-v2.fixture';
import type { IntakeDeps } from './machine';
import { EMPTY_ONBOARDING_CAPTURE } from './onboarding-turn';
import { scriptedOptOutReader } from './scripted-opt-out-reader.fixture';
import { loadOpenSession } from './session';
import { FakeTransport, type InboundMessage } from './transport';

/**
 * A link and an expecting parent, through the intake machine. The composer is a
 * stand-in. The page reader and the offer writer are stood in so the turn does
 * not call a model or the network.
 */

const SOCCER = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/55821';
const { OFFER } = vi.hoisted(() => ({
  OFFER:
    "Saturday Soccer at Agincourt Cmty Rec Centre is $120. Refunds up to 7 days before the first class. The page says ages 3 to 5. I can sign Leo up and I'll stop at checkout so you can pay.",
}));

vi.mock('~/lib/signup/activenet-detail', async () => {
  const actual = await vi.importActual<typeof import('~/lib/signup/activenet-detail')>(
    '~/lib/signup/activenet-detail',
  );
  return {
    ...actual,
    readActiveNetActivity: vi.fn(async () => ({
      name: 'Saturday Soccer',
      priceCents: 12000,
      opensAt: null,
      sessions: [
        {
          id: '55821-sat',
          label: 'Saturday 10:00 at Agincourt Cmty Rec Centre',
          startsAt: '2026-09-12T14:00:00.000Z',
          endsAt: '2026-09-12T15:00:00.000Z',
          full: false,
          priceCents: 12000,
        },
      ],
    })),
    readActiveNetTermFacts: vi.fn(async () => ({
      activityId: '55821',
      activityNumber: null,
      name: 'Saturday Soccer',
      priceCents: 12000,
      refundQuote: 'Refunds up to 7 days before the first class.',
      ageBand: '3 to 5 years',
      ageRule: null,
      ageAsOf: 'today',
      prerequisite: { required: 'no', quote: null },
      currency: 'cad',
      tax: 'included',
    })),
  };
});

vi.mock('~/lib/signup/plan/writer', async () => {
  const actual = await vi.importActual<typeof import('~/lib/signup/plan/writer')>(
    '~/lib/signup/plan/writer',
  );
  return {
    ...actual,
    createPlanReplyWriter: () => ({
      write: async () => OFFER,
    }),
  };
});

vi.mock('~/lib/signup/offer-from-facts', async () => {
  const actual = await vi.importActual<typeof import('~/lib/signup/offer-from-facts')>(
    '~/lib/signup/offer-from-facts',
  );
  return {
    ...actual,
    offerSignupFromFacts: vi.fn(async () => ({
      ok: true as const,
      offerId: 'offer-saturday',
      text: OFFER,
      replaced: [],
    })),
  };
});

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14375550121';
const CHAT = '11111111-2222-4333-8444-555555555521';
const FROM = '+14375550100';
const T0 = new Date('2026-09-01T15:00:00.000Z');

function conversation(
  database: TestDb['database'],
  compose: (input: FriendVoiceInput) => {
    reply: string;
    capture: typeof EMPTY_ONBOARDING_CAPTURE;
    signupAsk?: boolean;
    deniesCapability?: boolean;
    expecting?: boolean;
    ageGiven?: boolean;
    stillAsksAge?: boolean;
  },
) {
  const transport = new FakeTransport();
  let clock = new Date(T0.getTime());
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/contact_card') && (init?.method ?? 'GET') === 'GET') {
        return Response.json({
          contact_cards: [
            { phone_number: FROM, first_name: HALE_CONTACT_FIRST_NAME, is_active: true },
          ],
        });
      }
      if (target.includes('/contact_card')) {
        return Response.json({
          phone_number: FROM,
          first_name: HALE_CONTACT_FIRST_NAME,
          is_active: true,
        });
      }
      return new Response(null, { status: 204 });
    }),
  );
  const deps = (): IntakeDeps => ({
    transport,
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([{ children: [], postalCode: null }]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: { compose: async () => findResult() },
    answerComposer: fakeSilentAnswerComposer,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => clock.getTime()),
    friendVoice: { compose: async (input) => compose(input) },
    optOutReader: scriptedOptOutReader,
    capture: async () => 'sent' as const,
    now: clock,
  });
  return {
    transport,
    say: async (body: string) => {
      clock = new Date(clock.getTime() + 60_000);
      vi.setSystemTime(clock);
      const sentFrom = transport.bodies().length;
      const inbound: InboundMessage = {
        from: PHONE,
        body,
        providerId: `link-expecting-${clock.getTime()}`,
        receivedAt: clock,
        transport: 'imessage',
        chatId: CHAT,
      };
      await routeInboundText(
        {
          database,
          log: { info: () => undefined, warn: () => undefined, error: () => undefined },
          countOutcome: async () => undefined,
          intake: () => ({ ...deps(), now: clock }),
          enqueue: async () => undefined,
          now: () => clock,
        },
        inbound,
      );
      return transport.bodies().slice(sentFrom);
    },
  };
}

describe('a link and an expecting parent through the intake machine', () => {
  let db: TestDb;

  beforeEach(async () => {
    process.env.APP_ENCRYPTION_KEY = KEY;
    db = await createTestDb();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'false');
    vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'false');
    vi.stubEnv('INTAKE_STATED_PLACE_ENABLED', 'true');
    vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
    vi.stubEnv('LINQ_FROM_E164', FROM);
    vi.stubEnv('APP_URL', 'https://app.example.com');
  });

  afterEach(async () => {
    process.env.APP_ENCRYPTION_KEY = '';
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    await db.close();
  });

  it('sends the offer for a link glued to the words, through the machine', async () => {
    const talk = conversation(db.database, () => ({
      reply: "I can't open links, and I don't do sign-ups.",
      capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' },
      signupAsk: true,
      deniesCapability: true,
    }));
    const bodies = await talk.say(`帮我给Leo报这个${SOCCER}`);
    const sent = bodies.join('\n');
    expect(sent).toContain('Saturday Soccer');
    expect(sent).toContain('Agincourt Cmty Rec Centre');
    expect(sent).toContain(SOCCER);
    expect(sent).not.toContain('Guardian Swim');
    expect(sent).not.toMatch(/can't open links|don't do sign-ups/i);
    expect(sent.length).toBeGreaterThan(0);
  });

  it('provisions an expecting parent and inserts no child', async () => {
    const talk = conversation(db.database, () => ({
      reply:
        "That's lovely. Are you looking for an older sibling, a prenatal class, or nothing yet?",
      capture: { ...EMPTY_ONBOARDING_CAPTURE, postalCode: 'M5V 2T6', language: 'en' },
      expecting: true,
      ageGiven: true,
      stillAsksAge: false,
    }));
    const bodies = await talk.say("Hasn't come yet. M5V 2T6");
    expect(bodies.join('\n').length).toBeGreaterThan(0);
    const kids = await db.database.select().from(schema.children);
    expect(kids).toEqual([]);
    const families = await db.database.select({ id: schema.families.id }).from(schema.families);
    expect(families).toHaveLength(1);
  });

  it('offers a link sent after the city, the ages, and the name', async () => {
    vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'true');
    const talk = conversation(db.database, (input) => {
      const words = input.parentWords;
      if (words.includes(SOCCER)) {
        return {
          reply: "I can't open links, and I don't do sign-ups.",
          capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' },
          signupAsk: true,
          deniesCapability: true,
        };
      }
      if (/toronto/i.test(words)) {
        return {
          reply: 'Toronto, and Leo is four.',
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            language: 'en',
            city: 'Toronto',
            children: [{ name: 'Leo', ageMonths: 48, agePrecision: 'years' }],
          },
        };
      }
      if (/\bSam\b/.test(words)) {
        return {
          reply: 'Hi Sam.',
          capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en', parentName: 'Sam' },
        };
      }
      return {
        reply: 'Okay.',
        capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' },
      };
    });
    await talk.say('Toronto, Leo is 4 years');
    await talk.say("I'm Sam");
    const before = await loadOpenSession(db.database, PHONE);
    expect(before?.firstTouch?.place?.city).toMatch(/Toronto/i);
    expect(before?.collected.children.some((child) => child.ageMonths != null)).toBe(true);
    expect(before?.firstTouch?.given?.parentName).toBe('Sam');
    const bodies = await talk.say(`sign Leo up ${SOCCER}`);
    const sent = bodies.join('\n');
    expect(sent).toContain('Saturday Soccer');
    expect(sent).toContain('Agincourt Cmty Rec Centre');
    expect(sent).toContain(SOCCER);
    expect(sent).not.toMatch(/can't open links|don't do sign-ups/i);
    const after = await loadOpenSession(db.database, PHONE);
    expect(after?.firstTouch?.coldStart?.findDelivered).not.toBe(false);
  });
});
