import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { PROVIDER_CREDENTIALS_ENABLED_ENV } from '~/lib/signup/credentials/flag';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from '~/lib/signup/flag';
import type { SignupLoginSaveReader } from '~/lib/signup/login-save-reader';
import type { PlanPrepWriter } from '~/lib/signup/plan/prep';
import { recordSignupOffer } from '~/lib/signup/store';
import { stubConsentReader } from '~/lib/signup/test-models';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeSilentAnswerComposer,
} from './fakes';
import type { FriendVoiceComposer, FriendVoiceInput } from './friend-voice';
import { type IntakeDeps, handleInboundSms } from './machine';
import { scriptedTurn } from './scripted-friend-voice.fixture';
import { createSession, loadOpenSession, saveSession } from './session';
import { FakeTransport } from './transport';

// The proof family stayed in awaiting_cold_start. A later login-save text never
// reached the router. This suite parks that state, records a pending offer, and
// checks the intake turn mints a login_ask link without approving the offer.

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165551234';
const NOW = new Date('2026-12-22T22:53:21.000Z');
const URL = 'https://register.example-rec.test/Clients/BookMe4LandingPages/CoursesLandingPage';
const LOGIN_URL = /^https:\/\/app\.villagehale\.com\/l\/[0-9A-Za-z]{10}$/;
const SESSIONS = [
  {
    id: 'sat-0900',
    label: 'Beginner Sat 9:00',
    startsAt: '2027-01-09T14:00:00.000Z',
    endsAt: '2027-01-09T14:45:00.000Z',
    full: false,
    priceCents: 9800,
  },
];

let db: TestDb;

beforeEach(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  db = await createTestDb();
  vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
  vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'false');
  vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
  vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, 'true');
});

afterEach(async () => {
  process.env.APP_ENCRYPTION_KEY = '';
  vi.unstubAllEnvs();
  await db.close();
});

function voice(): FriendVoiceComposer {
  return {
    async compose(input: FriendVoiceInput) {
      const { capture, ...rest } = await scriptedTurn(input);
      const { parentRole, ...fields } = capture;
      return {
        ...rest,
        capture: {
          ...fields,
          parentRole: parentRole?.role ?? null,
          parentRoleBasis: parentRole?.basis ?? null,
        },
      };
    },
  };
}

function intakeDeps(transport: FakeTransport, over: Partial<IntakeDeps> = {}): IntakeDeps {
  return {
    transport,
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([{ children: [], postalCode: null }]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: {
      async compose() {
        return {
          message: 'RADAR',
          itemCount: 0,
          followUpNeeded: false,
          checkpointTold: null,
          weekendPickOffered: false,
          findWon: true,
          firstFindPromised: false,
          actionMove: null,
          actionHeld: 'no_move',
          voiceFallback: null,
        };
      },
    },
    answerComposer: fakeSilentAnswerComposer,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    friendVoice: voice(),
    now: NOW,
    ...over,
  };
}

function saveReader(save: boolean): SignupLoginSaveReader {
  return { read: vi.fn(async () => ({ save })) };
}

function loginWriter(): PlanPrepWriter {
  return {
    write: vi.fn(async () => ({
      bubbles: ['login line for save'],
      card: { title: 'Login', description: null },
    })),
  };
}

async function coldStartFamily(options: { offer?: boolean } = {}) {
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 48, undefined, NOW);
  await db.database.insert(schema.parentChannels).values({
    userId: seeded.parentUserId,
    familyId: seeded.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(PHONE),
    phoneE164Hash: phoneBlindIndex(PHONE),
    verifiedAt: NOW,
  });
  const session = await createSession(db.database, {
    phoneE164: PHONE,
    state: 'awaiting_cold_start',
    sourceCode: null,
  });
  await saveSession(
    db.database,
    session,
    {
      familyId: seeded.familyId,
      userId: seeded.parentUserId,
      collected: {
        children: [{ name: 'Ada', ageMonths: 48, agePrecision: 'years' }],
        postalCode: null,
      },
      ladderLanguage: 'en',
      transcript: [
        {
          direction: 'out',
          body: 'Want me to sign Ada up?',
          providerId: 'offer-ask',
          at: new Date(NOW.getTime() - 60_000).toISOString(),
          asked: true,
        },
      ],
      firstTouch: {
        language: 'en',
        place: null,
        locationRequest: null,
        given: {
          parentName: 'Pat',
          activityPick: null,
          connectCalendar: false,
          connectGmail: false,
          connectGoogle: false,
          nameDeclined: false,
          kidsNamesDeclined: false,
          calendarLater: false,
          gmailLater: false,
          scheduleDone: true,
          scheduled: [],
          activitiesNone: true,
          coparentGroup: null,
          coparentGroupMode: null,
        },
        coldStart: {
          step: 'follow',
          group: false,
          findBody: '',
          activity: null,
          day: null,
          nameLineSent: true,
          signupDateKnown: false,
          signupAsked: true,
          calendarAsked: true,
          emailAsked: true,
          schoolMentioned: false,
          findDelivered: true,
        },
      },
    },
    NOW,
  );
  let offerId: string | null = null;
  if (options.offer !== false) {
    const offer = await recordSignupOffer(db.database, {
      familyId: seeded.familyId,
      childId,
      parentUserId: seeded.parentUserId,
      activityKey: 'gymnastics-beginner',
      activityLabel: 'Gymnastics - Beginner',
      registrationUrl: URL,
      sessions: SESSIONS,
      approvedPriceCents: 9800,
      now: new Date(NOW.getTime() - 30_000),
    });
    if (!offer.ok) throw new Error(offer.reason);
    offerId = offer.id;
  }
  return { ...seeded, childId, offerId };
}

describe('intake login save while cold start is still open', () => {
  it('mints a login_ask link and leaves the pending offer pending', async () => {
    const f = await coldStartFamily();
    const transport = new FakeTransport();
    const result = await handleInboundSms(
      db.database,
      transport.inbound(PHONE, 'Can you save my existing login for that site before we start?'),
      intakeDeps(transport, {
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
        authorizedSignup: {
          consentReader: stubConsentReader(() => ({ verdict: 'unrelated' })),
          loginSaveReader: saveReader(true),
          loginSaveWriter: loginWriter(),
        },
      }),
    );
    expect(result).toEqual({ status: 'first_touch', step: 'login_save' });
    expect(transport.sent.map((item) => item.body)).toEqual([
      'login line for save',
      expect.stringMatching(LOGIN_URL),
    ]);
    const session = await loadOpenSession(db.database, PHONE);
    expect(session?.state).toBe('awaiting_cold_start');
    if (!f.offerId) throw new Error('no offer');
    const [offer] = await db.database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect(offer?.status).toBe('pending');
    const links = await db.database
      .select({ purpose: schema.providerLoginLinks.purpose })
      .from(schema.providerLoginLinks)
      .where(eq(schema.providerLoginLinks.offerId, f.offerId));
    expect(links).toHaveLength(1);
    expect(links[0]?.purpose).toMatchObject({ kind: 'login_ask' });
  });

  it('mints nothing with no pending offer, in a group, or with the credentials flag off', async () => {
    const none = await coldStartFamily({ offer: false });
    const noneTransport = new FakeTransport();
    await handleInboundSms(
      db.database,
      noneTransport.inbound(PHONE, 'Can you save my existing login for that site?'),
      intakeDeps(noneTransport, {
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
        authorizedSignup: {
          consentReader: stubConsentReader(() => ({ verdict: 'unrelated' })),
        },
      }),
    );
    const noneLinks = await db.database
      .select()
      .from(schema.providerLoginLinks)
      .where(eq(schema.providerLoginLinks.familyId, none.familyId));
    expect(noneLinks).toEqual([]);

    await db.close();
    db = await createTestDb();
    const grouped = await coldStartFamily();
    const groupTransport = new FakeTransport();
    await handleInboundSms(
      db.database,
      groupTransport.inbound(PHONE, 'Can you save my existing login for that site?', {
        transport: 'imessage',
        chatId: 'group-chat',
        isGroup: true,
      }),
      intakeDeps(groupTransport, {
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
      }),
    );
    if (!grouped.offerId) throw new Error('no offer');
    const groupLinks = await db.database
      .select()
      .from(schema.providerLoginLinks)
      .where(eq(schema.providerLoginLinks.offerId, grouped.offerId));
    expect(groupLinks).toEqual([]);

    await db.close();
    db = await createTestDb();
    vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, '');
    const flagged = await coldStartFamily();
    const flagTransport = new FakeTransport();
    await handleInboundSms(
      db.database,
      flagTransport.inbound(PHONE, 'Can you save my existing login for that site?'),
      intakeDeps(flagTransport, {
        loginSaveReader: saveReader(true),
        loginSaveWriter: loginWriter(),
        authorizedSignup: {
          consentReader: stubConsentReader(() => ({ verdict: 'unrelated' })),
          loginSaveReader: saveReader(true),
          loginSaveWriter: loginWriter(),
        },
      }),
    );
    if (!flagged.offerId) throw new Error('no offer');
    const flagLinks = await db.database
      .select()
      .from(schema.providerLoginLinks)
      .where(eq(schema.providerLoginLinks.offerId, flagged.offerId));
    expect(flagLinks).toEqual([]);
  });
});
