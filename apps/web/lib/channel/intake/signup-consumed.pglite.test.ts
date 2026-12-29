import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { AUTO_REGISTRATION_ENABLED_ENV } from '~/lib/signup/auto-registration/flag';
import { freshAutoRun } from '~/lib/signup/auto-registration/flow';
import { savePersistedAuto } from '~/lib/signup/auto-registration/persist';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from '~/lib/signup/flag';
import { authorizedSignupHandler } from '~/lib/signup/handler';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from '~/lib/signup/plan/flag';
import type { PlanReader } from '~/lib/signup/plan/reader';
import { approveSignupPlan } from '~/lib/signup/plan/store';
import type { PlanReplyWriter } from '~/lib/signup/plan/writer';
import { recordSignupOffer } from '~/lib/signup/store';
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
import { intakeSignupAskOpen } from './pending-signup';
import { scriptedTurn } from './scripted-friend-voice.fixture';
import { createSession, loadOpenSession, saveSession } from './session';
import { FakeTransport } from './transport';
import { releaseIntakeTurn } from './turn-claim';

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165551998';
const NOW = new Date('2026-12-29T18:13:00.000Z');
const URL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/205038';
const SESSIONS = [
  {
    id: '205038-tue-1845',
    label: 'Gymnastics - Beginner',
    startsAt: '2027-01-05T23:45:00.000Z',
    endsAt: '2027-01-05T00:45:00.000Z',
    full: false,
    priceCents: 6210,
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
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv(AUTO_REGISTRATION_ENABLED_ENV, 'true');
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

function intakeDeps(transport: FakeTransport, voiceCalls: string[]): IntakeDeps {
  const planReader: PlanReader = {
    read: vi.fn(async () => ({ verdict: 'unrelated' as const })),
  };
  const planWriter: PlanReplyWriter = {
    write: vi.fn(async (facts) => `reply for ${facts.moment}`),
  };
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
    authorizedSignup: {
      planReader,
      planWriter,
      fieldAnswerRead: async (_client, field, body) =>
        field === 'medical_notes' ? { field: 'medical_notes', value: body } : null,
      fieldAskWrite: async () => 'ask for field',
    },
  };
}

async function parkedFamily(options: { conversable?: boolean } = {}) {
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 48, undefined, NOW);
  await db.database
    .update(schema.children)
    .set({ lastName: 'Brightwater', dobPrecision: 'exact' })
    .where(eq(schema.children.id, childId));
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
          body: 'Would a reminder the day before help?',
          providerId: 'reminder-ask',
          at: new Date(NOW.getTime() - 120_000).toISOString(),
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
    approvedPriceCents: 6210,
    planOpensAt: NOW,
    planAlreadyOpen: true,
    now: new Date(NOW.getTime() - 180_000),
  });
  if (!offer.ok) throw new Error(offer.reason);
  const approved = await approveSignupPlan(db.database, {
    offerId: offer.id,
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    messageId: 'msg-yes',
    choiceIds: ['205038-tue-1845'],
    maxPriceCents: 6210,
    opensAt: NOW,
    waiverAccepted: true,
    alreadyOpen: true,
    now: new Date(NOW.getTime() - 90_000),
  });
  expect(approved).toEqual({ ok: true });
  if (options.conversable === false) {
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ planAlreadyOpen: false, planOpensAt: new Date(NOW.getTime() - 60_000) })
      .where(eq(schema.authorizedSignupOffers.id, offer.id));
  }
  await savePersistedAuto(db.database, {
    offerId: offer.id,
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    state: {
      ...freshAutoRun(),
      phase: 'awaiting_field',
      parentSaidYes: true,
      pendingField: 'medical_notes',
      asked: ['medical_notes'],
      actions: ['yes'],
    },
    required: ['child_first_name', 'medical_notes'],
    now: NOW,
    releaseClaim: true,
  });
  return { ...seeded, childId, offerId: offer.id };
}

describe('a signup field answer during onboarding', () => {
  it('is reachable when no other live ask is open', async () => {
    const f = await parkedFamily({ conversable: false });
    expect(
      await intakeSignupAskOpen(db.database, {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        now: NOW,
        openQuestions: [],
      }),
    ).toBe(true);
    const handler = authorizedSignupHandler();
    expect(
      await handler.detects(db.database, {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        now: NOW,
      } as never),
    ).toBe(true);
  });

  it('does not replay a consumed last-field answer into onboarding', async () => {
    const f = await parkedFamily();
    const transport = new FakeTransport();
    const voiceCalls: string[] = [];
    const inbound = { ...transport.inbound(PHONE, 'None.'), providerId: 'none-field-1' };
    const first = await handleInboundSms(db.database, inbound, intakeDeps(transport, voiceCalls));
    expect(first).toMatchObject({ status: 'first_touch' });
    expect(voiceCalls).toEqual([]);

    const [row] = await db.database
      .select()
      .from(schema.channelMessages)
      .where(
        and(
          eq(schema.channelMessages.familyId, f.familyId),
          eq(schema.channelMessages.direction, 'in'),
        ),
      );
    expect(row?.body).toBe('None.');

    await db.database
      .update(schema.smsIntakeSessions)
      .set({ lastProviderId: null })
      .where(eq(schema.smsIntakeSessions.familyId, f.familyId));
    await releaseIntakeTurn(db.database, inbound.providerId);
    const replay = await handleInboundSms(db.database, inbound, intakeDeps(transport, voiceCalls));
    expect(voiceCalls).toEqual([]);
    const declined = await db.database
      .select({ actionTaken: schema.auditLog.actionTaken })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.familyId, f.familyId),
          eq(schema.auditLog.actionTaken, 'onboarding_ask_declined'),
        ),
      );
    expect(declined).toEqual([]);
    expect(replay.status).not.toBe('unhandled');
    const session = await loadOpenSession(db.database, PHONE);
    expect(session?.state).toBe('awaiting_cold_start');
  });
});
