import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { PROVIDER_CREDENTIALS_ENABLED_ENV } from '~/lib/signup/credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from '~/lib/signup/credentials/kms';
import { saveProviderCredentials } from '~/lib/signup/credentials/store';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from '~/lib/signup/flag';
import type { SignupLoginSaveReader } from '~/lib/signup/login-save-reader';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from '~/lib/signup/plan/flag';
import type { PlanReader, PlanReading } from '~/lib/signup/plan/reader';
import type { PlanReplyFacts, PlanReplyWriter } from '~/lib/signup/plan/writer';
import { sentSignupText } from '~/lib/signup/sent-text.fixture';
import { recordSignupOffer } from '~/lib/signup/store';
import { echoOutcomeWriter, stubConsentReader } from '~/lib/signup/test-models';
import type { SignupBrowser, SignupPage } from '~/lib/signup/types';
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
import { stampIntakeOfferSend } from './pending-signup';
import { scriptedTurn } from './scripted-friend-voice.fixture';
import { createSession, loadOpenSession, saveSession } from './session';
import { FakeTransport } from './transport';

// A parent still in awaiting_cold_start already holds a pending offer, and the
// login is saved. A later yes never reached the router. This suite parks that
// state and checks the intake turn hands the yes to the signup path.

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165551234';
const NOW = new Date('2026-12-22T23:56:48.000Z');
const URL = 'https://register.example-rec.test/Clients/BookMe4LandingPages/CoursesLandingPage';
const HOST = 'register.example-rec.test';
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
  vi.stubEnv(PROVIDER_CREDENTIALS_MASTER_KEY_ENV, Buffer.alloc(32, 9).toString('base64'));
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, '');
  vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', '');
});

afterEach(async () => {
  process.env.APP_ENCRYPTION_KEY = '';
  vi.unstubAllEnvs();
  await db.close();
});

function voice(calls: string[]): FriendVoiceComposer {
  return {
    async compose(input: FriendVoiceInput) {
      calls.push(input.parentWords);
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

function intakeDeps(
  transport: FakeTransport,
  over: Partial<IntakeDeps> = {},
  voiceCalls: string[] = [],
): IntakeDeps {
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
    friendVoice: voice(voiceCalls),
    now: NOW,
    ...over,
  };
}

function saveReader(save: boolean): SignupLoginSaveReader {
  return { read: vi.fn(async () => ({ save })) };
}

function browserFor() {
  const calls = { opened: 0 };
  const browser: SignupBrowser = {
    async open(): Promise<SignupPage> {
      calls.opened += 1;
      return {
        async snapshot() {
          return {
            href: URL,
            captcha: false,
            confirmed: false,
            priceCents: [9800],
            formText: '',
            waitingRoom: false,
            controls: [],
          };
        },
        async fill() {},
        async select() {},
        async continue() {},
        async submit() {},
        async close() {},
      };
    },
  };
  return { browser, calls };
}

async function coldStartFamily() {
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
          body: `Gymnastics - Beginner is open now. ${URL}`,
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
  const offer = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: 'gymnastics-beginner',
    activityLabel: 'Gymnastics - Beginner',
    registrationUrl: URL,
    sessions: SESSIONS,
    approvedPriceCents: 9800,
    planOpensAt: NOW,
    planAlreadyOpen: true,
    now: new Date(NOW.getTime() - 30_000),
  });
  if (!offer.ok) throw new Error(offer.reason);
  await sentSignupText(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    sentAt: new Date(NOW.getTime() - 60_000),
  });
  const saved = await saveProviderCredentials(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    providerHost: HOST,
    username: 'parent-login',
    password: 'fixture-pass',
    now: NOW,
  });
  if (!saved.ok) throw new Error('credentials not saved');
  return { ...seeded, childId, offerId: offer.id };
}

async function offerStatus(offerId: string) {
  const [row] = await db.database
    .select({ status: schema.authorizedSignupOffers.status })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, offerId));
  return row?.status ?? null;
}

const TERMS_SHOWN = {
  v: 1 as const,
  read: 'page_text' as const,
  program: { courseIds: ['c-1'], name: 'Gymnastics - Beginner' },
  residency: 'unknown' as const,
  age: { fit: 'unknown' as const, band: null, rule: null },
  prerequisite: { required: 'no' as const, quote: null },
  refund: null,
  currency: 'cad' as const,
  countsAgainstSeason: false,
  priorChargeUnknown: false,
  sessions: [
    {
      sessionId: 'sat-0900',
      rates: [{ rate: 'flat' as const, cents: 9800 }],
      tax: 'unknown' as const,
      source: 'page_quote' as const,
    },
  ],
};

const PLAN_YES: PlanReading = {
  verdict: 'approve',
  choiceIds: ['sat-0900'],
  maxPriceCents: 9800,
  waiverAccepted: true,
  named: null,
};

function planFakes() {
  const written: PlanReplyFacts[] = [];
  const planReader: PlanReader = { read: vi.fn(async () => PLAN_YES) };
  const planWriter: PlanReplyWriter = {
    write: vi.fn(async (facts: PlanReplyFacts) => {
      written.push(facts);
      return `reply for ${facts.moment}`;
    }),
  };
  return { planReader, planWriter, written };
}

async function termsRow(offerId: string) {
  const [row] = await db.database
    .select()
    .from(schema.authorizedSignupTerms)
    .where(eq(schema.authorizedSignupTerms.offerId, offerId));
  return row ?? null;
}

/** A cold-start family whose intake offer carries terms, still unstamped. */
async function coldStartTermsFamily(options: { derivedDob?: boolean } = {}) {
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
  const f = await coldStartFamily();
  if (options.derivedDob) {
    await db.database
      .update(schema.children)
      .set({ dobPrecision: 'derived' })
      .where(eq(schema.children.id, f.childId));
  }
  await db.database.insert(schema.authorizedSignupTerms).values({
    offerId: f.offerId,
    familyId: f.familyId,
    childId: f.childId,
    parentUserId: f.parentUserId,
    shown: TERMS_SHOWN,
  });
  return f;
}

async function outboundOfferId(f: { familyId: string; parentUserId: string }) {
  const [row] = await db.database
    .select({ id: schema.channelMessages.id })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, f.familyId),
        eq(schema.channelMessages.direction, 'out'),
      ),
    );
  if (!row) throw new Error('no outbound offer text');
  return row.id;
}

describe('intake yes to a pending signup offer while cold start is still open', () => {
  it('starts the signup run when the parent says yes', async () => {
    const f = await coldStartFamily();
    const transport = new FakeTransport();
    const voiceCalls: string[] = [];
    const { browser, calls } = browserFor();
    const result = await handleInboundSms(
      db.database,
      transport.inbound(PHONE, 'Yes, please sign Ada up.'),
      intakeDeps(
        transport,
        {
          loginSaveReader: saveReader(false),
          authorizedSignup: {
            browser,
            consentReader: stubConsentReader(() => ({
              verdict: 'consent',
              sessionId: 'sat-0900',
            })),
            outcomeWriter: echoOutcomeWriter(),
            loginSaveReader: saveReader(false),
          },
        },
        voiceCalls,
      ),
    );
    expect(result).toEqual({ status: 'first_touch', step: 'authorized_signup' });
    expect(calls.opened).toBe(1);
    expect(await offerStatus(f.offerId)).not.toBe('pending');
    expect(voiceCalls).toEqual([]);
    const session = await loadOpenSession(db.database, PHONE);
    expect(session?.state).toBe('awaiting_cold_start');
  });

  it('leaves a non-answer to the onboarding reply and keeps the offer pending', async () => {
    const f = await coldStartFamily();
    const transport = new FakeTransport();
    const voiceCalls: string[] = [];
    const { browser, calls } = browserFor();
    const result = await handleInboundSms(
      db.database,
      transport.inbound(PHONE, 'what time is pickup'),
      intakeDeps(
        transport,
        {
          loginSaveReader: saveReader(false),
          authorizedSignup: {
            browser,
            consentReader: stubConsentReader(() => ({ verdict: 'unrelated' })),
            outcomeWriter: echoOutcomeWriter(),
            loginSaveReader: saveReader(false),
          },
        },
        voiceCalls,
      ),
    );
    expect(result).toEqual({ status: 'first_touch', step: 'find_sent' });
    expect(calls.opened).toBe(0);
    expect(await offerStatus(f.offerId)).toBe('pending');
    expect(voiceCalls.length).toBeGreaterThan(0);
    expect(transport.sent.length).toBeGreaterThan(0);
  });
});

describe('intake stamp of an offer that carried terms', () => {
  it('records the terms message the same way the offer stamp does', async () => {
    const f = await coldStartTermsFamily();
    const sent = await outboundOfferId(f);
    await stampIntakeOfferSend(db.database, {
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      offerId: f.offerId,
      channelMessageId: sent,
    });
    expect((await termsRow(f.offerId))?.askedMessageId).toBe(sent);
  });

  it('a yes binds those terms instead of offering the class again', async () => {
    const f = await coldStartTermsFamily();
    const transport = new FakeTransport();
    const { planReader, planWriter, written } = planFakes();
    const result = await handleInboundSms(
      db.database,
      transport.inbound(PHONE, 'Yes, please sign Ada up.'),
      intakeDeps(transport, {
        authorizedSignup: { planReader, planWriter },
      }),
    );
    expect(result).toEqual({ status: 'first_touch', step: 'authorized_signup' });
    expect(written.at(-1)?.moment).toBe('approved');
    expect(await offerStatus(f.offerId)).toBe('planned');
    expect((await termsRow(f.offerId))?.askedMessageId).not.toBeNull();
    expect((await termsRow(f.offerId))?.approved).not.toBeNull();
  });

  it('a yes with a derived date of birth is not asked for the date', async () => {
    const f = await coldStartTermsFamily({ derivedDob: true });
    const transport = new FakeTransport();
    const { planReader, planWriter, written } = planFakes();
    const result = await handleInboundSms(
      db.database,
      transport.inbound(PHONE, 'Yes, please sign Ada up.'),
      intakeDeps(transport, {
        authorizedSignup: { planReader, planWriter },
      }),
    );
    expect(result).toEqual({ status: 'first_touch', step: 'authorized_signup' });
    expect(written.at(-1)?.moment).toBe('approved');
    expect(written.at(-1)?.question ?? '').not.toMatch(/date of birth/i);
    expect(await offerStatus(f.offerId)).toBe('planned');
    expect((await termsRow(f.offerId))?.approved?.hold).toBe('age_unconfirmed');
  });
});
