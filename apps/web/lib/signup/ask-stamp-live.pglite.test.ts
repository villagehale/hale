import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelMessageReceivedJob } from '~/lib/channel/inbound-route';
import { loadReconcileView } from '~/lib/channel/reconcile/view';
import { createDisambiguationStore } from '~/lib/channel/router/disambiguation';
import { FakeReplyTransport } from '~/lib/channel/router/reply-route';
import type { ChannelRouterDeps } from '~/lib/channel/router/route';
import { routeChannelMessage } from '~/lib/channel/router/route';
import { darkSideTurn } from '~/lib/channel/router/side-turn.fixture';
import {
  auditSmokeAlarmClaim,
  auditTurnLedger,
  defaultOpenQuestionReader,
  loadInboundContext,
} from '~/lib/channel/router/wiring';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { calendarOffersIdle } from '~/lib/integrations/calendar-offer-read';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { PROVIDER_CREDENTIALS_ENABLED_ENV } from './credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from './credentials/kms';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from './flag';
import { authorizedSignupHandler } from './handler';
import { lookupLoginLink } from './login-link/store';
import { PAYMENT_HANDOFF_ENABLED_ENV } from './payment-handoff/flag';
import type { PlanNoticePart } from './plan/bubbles';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from './plan/flag';
import type { PlanPrepFacts } from './plan/prep';
import type { PlanReader, PlanReading } from './plan/reader';
import { type PlanRunDeps, runDueSignupPlans } from './plan/run';
import type { PlanReplyWriter } from './plan/writer';
import { planReplyBody } from './plan/writer';
import { recordSignupOffer } from './store';

// Live 2026-12-21: Hale asked "Want me to sign Ada up?" on iMessage, the offer's
// last_asked_* columns stayed null, a bare Yes stopped as plan_unnamed, and the coach
// then promised to fill the class. Invented hosts and details only. The plan read and
// the coach reply are stipulated; what is tested is the stamp, the Yes, and the text
// that may go out when the Yes did not move the ask.
const NOW = new Date('2026-12-21T20:26:00.000Z');
const PAGE = 'https://anc.ca.apm.activecommunities.com/exampleville/activity/search/detail/1';
const ASK = "Want me to sign Ada up? I'll fill it in and stop at payment for you to tap.";
const OFFER_TEXT = planReplyBody(ASK, PAGE);
const FALSE_PROMISE =
  "Got it, I'll get Gymnastics - Beginner filled in for Ada and stop at payment for you to tap.";
const SESSIONS = [
  {
    id: 'wed-1630',
    label: 'Wed 4:30',
    startsAt: '2027-01-13T21:30:00.000Z',
    endsAt: '2027-01-13T22:30:00.000Z',
    full: false,
    priceCents: 2208,
  },
];
const APPROVE: PlanReading = {
  verdict: 'approve',
  choiceIds: ['wed-1630'],
  maxPriceCents: 2208,
  waiverAccepted: false,
  named: null,
};

let db: TestDb;
let phones = 0;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
  vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
  vi.stubEnv('COACH_BUBBLES_ENABLED', 'true');
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

type Household = { familyId: string; parentUserId: string; childId: string; phone: string };

async function household(): Promise<Household> {
  phones += 1;
  const phone = `+1416555${String(2000 + phones).slice(-4)}`;
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
  await db.database.insert(schema.parentChannels).values({
    familyId: seeded.familyId,
    userId: seeded.parentUserId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(NOW.getTime() - 24 * 3_600_000),
  });
  return { ...seeded, childId, phone };
}

const planWriter: PlanReplyWriter = {
  write: vi.fn(async (facts) => `reply for ${facts.moment}`),
};

function reader(): PlanReader {
  return { read: vi.fn(async () => APPROVE) };
}

function deps(
  now: Date,
  options: {
    transport: FakeReplyTransport;
    coachReply: string;
    signupOffers?: { offerId: string; text: string; replacedDifferentProgram?: true }[];
    planReader?: PlanReader;
    recordOffer?: () => Promise<string>;
    offerText?: string;
    replacedDifferentProgram?: true;
    coachCalls?: { n: number };
    loseOfferOnRetry?: true;
  },
): ChannelRouterDeps {
  return {
    database: db.database,
    loadContext: loadInboundContext,
    transport: options.transport,
    handlers: [
      authorizedSignupHandler({
        planReader: options.planReader ?? reader(),
        planWriter,
      }),
    ],
    questions: defaultOpenQuestionReader(),
    offDomain: { consider: async () => ({ status: 'in_domain', fallback: null }) },
    coach: {
      async respond() {
        // The offer is recorded on the coach turn, after the handlers, as offer_signup does.
        if (options.coachCalls) options.coachCalls.n += 1;
        if (options.loseOfferOnRetry && (options.coachCalls?.n ?? 0) > 1) {
          return {
            reply: 'Okay.',
            planOffer: null,
            activityPromise: null,
            spotWatch: null,
            signupOffers: [],
          };
        }
        const recorded = options.recordOffer ? await options.recordOffer() : null;
        const offerText = options.offerText ?? OFFER_TEXT;
        return {
          reply: options.coachReply,
          planOffer: null,
          activityPromise: null,
          spotWatch: null,
          signupOffers: recorded
            ? [
                {
                  offerId: recorded,
                  text: offerText,
                  ...(options.replacedDifferentProgram
                    ? { replacedDifferentProgram: true as const }
                    : {}),
                },
              ]
            : (options.signupOffers ?? []),
        };
      },
    },
    smokeAlarm: auditSmokeAlarmClaim(db.database),
    turns: auditTurnLedger(db.database),
    burst: { plan: async () => ({ kind: 'lone', waitedMs: 0, why: 'flag_off' }) },
    sideTurn: darkSideTurn(),
    apology: { compose: async () => ({ status: 'composed', reply: 'sorry' }) },
    sendParentReaction: async () => ({ status: 'sent' }),
    floodLine: { compose: async () => ({ status: 'composed', line: 'busy' }) },
    recordPlanOffer: async () => ({ status: 'recorded' }),
    recordCapabilityNotes: async () => ({ status: 'recorded', declined: 0, corrected: 0 }),
    recordActivityPromise: async () => ({
      status: 'recorded',
      commitmentId: '77777777-7777-4777-8777-777777777777',
    }),
    replyResolver: { read: async () => ({ status: 'unresolved', reason: 'no_target' }) },
    calendarOffers: calendarOffersIdle,
    weekdayCareReader: { read: async () => ({ status: 'nothing_stated' as const }) },
    schoolBreakReplyReader: { read: async () => ({ status: 'nothing_stated' as const }) },
    recordSchoolBreak: async () => {},
    disambiguation: createDisambiguationStore(),
    reconcileView: loadReconcileView,
    claimShadow: { coachTurn: () => 'off', sweep: () => 'off', dispatch: () => 'off' },
    claimEnforcer: {
      enforces: () => false,
      read: async () => {
        throw new Error('the claim reader is not enforced here');
      },
    },
    recordStatedState: async () => ({ status: 'nothing_stated' }),
    weekdayCareAnswerTarget: async () => ({ status: 'no_open_ask' as const }),
    searchWeekdays: async () => ({ status: 'abstain' as const, reason: 'not_configured' }),
    recordWeekdayCare: async (_db, input) => ({
      status: 'recorded' as const,
      care: input.care,
      providerNamed: input.provider !== null,
    }),
    recordRegistrationWatch: async () => ({ status: 'recorded' }),
    armWatchedSpot: async () => ({ status: 'armed', spotId: 'spot-1' }),
    dispatchDeepResearch: async () => ({ status: 'enqueued' }),
    limiter: new FakeRateLimiter(() => now.getTime()),
    bubbleGapMs: 0,
    now: () => now,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  };
}

async function parentTexts(
  f: Household,
  body: string,
  at: Date,
  options: {
    transport?: FakeReplyTransport;
    coachReply: string;
    signupOffers?: { offerId: string; text: string; replacedDifferentProgram?: true }[];
    planReader?: PlanReader;
    recordOffer?: () => Promise<string>;
    offerText?: string;
    replacedDifferentProgram?: true;
    coachCalls?: { n: number };
    loseOfferOnRetry?: true;
    channel?: 'sms' | 'imessage';
  },
) {
  const channel = options.channel ?? 'imessage';
  const providerMessageId = `in-${f.familyId}-${at.getTime()}`;
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      channel,
      direction: 'in',
      category: 'reply',
      providerMessageId,
      ...(channel === 'imessage'
        ? { providerChatId: 'chat-ada', providerService: 'iMessage' as const }
        : {}),
      status: 'delivered',
      body,
      inGroup: false,
      createdAt: at,
      sentAt: at,
    })
    .returning({ id: schema.channelMessages.id });
  const transport = options.transport ?? new FakeReplyTransport();
  const job: ChannelMessageReceivedJob = {
    family_id: f.familyId,
    parent_user_id: f.parentUserId,
    channel_message_id: row?.id as string,
    provider_message_id: providerMessageId,
    received_at: at.toISOString(),
    in_group: false,
  };
  const result = await routeChannelMessage(
    deps(at, {
      transport,
      coachReply: options.coachReply,
      signupOffers: options.signupOffers,
      planReader: options.planReader,
      recordOffer: options.recordOffer,
      offerText: options.offerText,
      replacedDifferentProgram: options.replacedDifferentProgram,
      coachCalls: options.coachCalls,
      loseOfferOnRetry: options.loseOfferOnRetry,
    }),
    job,
  );
  return { result, transport, inboundId: row?.id as string };
}

async function offerRow(offerId: string) {
  const [row] = await db.database
    .select()
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, offerId));
  if (!row) throw new Error('no offer');
  return row;
}

async function recordGym(f: Household) {
  const recorded = await recordSignupOffer(db.database, {
    familyId: f.familyId,
    childId: f.childId,
    parentUserId: f.parentUserId,
    activityKey: 'gymnastics-beginner',
    activityLabel: 'Gymnastics - Beginner',
    registrationUrl: PAGE,
    sessions: SESSIONS,
    approvedPriceCents: null,
    planOpensAt: new Date(NOW.getTime() - 60 * 60_000),
    planAlreadyOpen: true,
    now: NOW,
  });
  if (!recorded.ok) throw new Error(recorded.reason);
  return recorded.id;
}

async function recordKickers(f: Household) {
  const recorded = await recordSignupOffer(db.database, {
    familyId: f.familyId,
    childId: f.childId,
    parentUserId: f.parentUserId,
    activityKey: 'little-kickers',
    activityLabel: 'Little Kickers',
    registrationUrl: 'https://kickers.example-sport.test/register/sat',
    sessions: SESSIONS,
    approvedPriceCents: null,
    planOpensAt: new Date(NOW.getTime() - 60 * 60_000),
    planAlreadyOpen: true,
    now: NOW,
  });
  if (!recorded.ok) throw new Error(recorded.reason);
  return recorded.id;
}

/** The four bubbles the live iMessage turn sent, ending on the ask and its link. */
function liveBubbles(): string {
  return [
    'Gymnastics - Beginner is already open.',
    'Ada fits the ages on the page.',
    ASK,
    PAGE,
  ].join('\n');
}

describe('a signup ask that went out as iMessage bubbles', () => {
  it('stamps last_asked on the offer, then a bare Yes approves it and the run asks for the login', async () => {
    const f = await household();
    let offerId = '';
    const asked = await parentTexts(f, 'Can you sign Ada up for Gymnastics - Beginner?', NOW, {
      coachReply: liveBubbles(),
      recordOffer: async () => {
        offerId = await recordGym(f);
        return offerId;
      },
    });

    expect(asked.transport.bodies()).toEqual([ASK, PAGE]);
    expect(asked.transport.bodies().join('\n').split(ASK)).toHaveLength(2);
    const stamped = await offerRow(offerId);
    expect(stamped.lastAskedAt).not.toBeNull();
    expect(stamped.lastAskedSeq).not.toBeNull();
    expect(stamped.lastAskedMessageId).not.toBeNull();
    expect(stamped.askProviderMessageIds.length).toBeGreaterThan(0);

    const yesAt = new Date(NOW.getTime() + 35_000);
    const yes = await parentTexts(f, 'Yes', yesAt, {
      coachReply: FALSE_PROMISE,
      planReader: reader(),
    });
    expect(yes.result).toMatchObject({ status: 'handled', handler: 'authorized_signup' });
    const approved = await offerRow(offerId);
    expect(approved.status).toBe('planned');
    expect(approved.authorizingMessageId).toBe(yes.inboundId);
    const consents = await db.database
      .select({ id: schema.authorizedSignupConsents.id })
      .from(schema.authorizedSignupConsents)
      .where(
        and(
          eq(schema.authorizedSignupConsents.familyId, f.familyId),
          eq(schema.authorizedSignupConsents.activityKey, 'gymnastics-beginner'),
        ),
      );
    expect(consents).toHaveLength(1);
    expect(yes.transport.bodies().join('\n')).not.toContain("I'll get Gymnastics");

    vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, 'true');
    vi.stubEnv(PROVIDER_CREDENTIALS_MASTER_KEY_ENV, Buffer.alloc(32, 9).toString('base64'));
    vi.stubEnv(PAYMENT_HANDOFF_ENABLED_ENV, 'true');
    const links: string[] = [];
    const prep = {
      writer: {
        write: async (input: PlanPrepFacts) => ({
          bubbles: [JSON.stringify(input)],
          card: input.loginCard ? { title: 'Login', description: 'Gymnastics' } : null,
        }),
      },
      deliver: async (input: { offerId: string; parts: readonly PlanNoticePart[] }) => {
        for (const part of input.parts) {
          if (part.type === 'link') links.push(part.url);
        }
        return 'sent' as const;
      },
    };
    const runner: PlanRunDeps['runner'] = {
      run: vi.fn(async () => {
        throw new Error('a plan with no saved login must not start a browser');
      }),
      release: vi.fn(async () => null),
      settlePayment: vi.fn(async () => {
        throw new Error('no payment under way');
      }),
    };
    const swept = await runDueSignupPlans(
      db.database,
      { now: yesAt },
      {
        runner,
        autoHosts: [],
        notifyParent: async () => 'sent',
        prep,
      },
    );
    expect(swept.plans.find((plan) => plan.offerId === offerId)).toMatchObject({
      outcome: 'needs_login',
      detail: 'no_provider_session',
    });
    expect(runner.run).not.toHaveBeenCalled();
    const link = links.find((url) => url.includes('/l/'));
    expect(link).toBeDefined();
    const code = link?.slice(link.indexOf('/l/') + 3);
    expect(await lookupLoginLink(db.database, code ?? '', yesAt)).toMatchObject({ ok: true });
    const stored = await db.database
      .select({ id: schema.providerLoginLinks.id })
      .from(schema.providerLoginLinks)
      .where(eq(schema.providerLoginLinks.familyId, f.familyId));
    expect(stored.length).toBeGreaterThan(0);
  });

  it('stamps the offer when the coach flattened the ask onto one SMS text', async () => {
    const f = await household();
    let offerId = '';
    await parentTexts(f, 'Can you sign Ada up for Gymnastics - Beginner?', NOW, {
      channel: 'sms',
      coachReply: `${ASK} ${PAGE}`,
      recordOffer: async () => {
        offerId = await recordGym(f);
        return offerId;
      },
    });
    const stamped = await offerRow(offerId);
    expect(stamped.lastAskedSeq).not.toBeNull();
    expect(stamped.lastAskedMessageId).not.toBeNull();
    expect(stamped.askProviderMessageIds.length).toBeGreaterThan(0);
  });

  it('stamps a paraphrased offer that kept its registration link, then a bare Yes approves it', async () => {
    vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
    const f = await household();
    let offerId = '';
    const asked = await parentTexts(f, 'Can you sign Ada up for Gymnastics - Beginner?', NOW, {
      coachReply: [
        'Should I go ahead with Gymnastics - Beginner for Ada, and is it okay to accept the activity waiver?',
        PAGE,
      ].join('\n'),
      recordOffer: async () => {
        offerId = await recordGym(f);
        await db.database.insert(schema.authorizedSignupTerms).values({
          offerId,
          familyId: f.familyId,
          childId: f.childId,
          parentUserId: f.parentUserId,
          shown: {
            v: 1,
            read: 'page_text',
            program: { courseIds: ['205038'], name: 'Gymnastics - Beginner' },
            residency: 'unknown',
            age: { fit: 'in_band', band: null, rule: null },
            prerequisite: { required: 'no', quote: null },
            refund: null,
            currency: 'cad',
            countsAgainstSeason: false,
            priorChargeUnknown: false,
            sessions: [
              {
                sessionId: 'wed-1630',
                rates: [{ rate: 'flat' as const, cents: 2208 }],
                tax: 'unknown' as const,
                source: 'page_quote' as const,
              },
            ],
          },
        });
        return offerId;
      },
    });
    expect(asked.transport.bodies()).toEqual([ASK, PAGE]);
    const stamped = await offerRow(offerId);
    expect(stamped.lastAskedSeq).not.toBeNull();
    const [terms] = await db.database
      .select({ askedMessageId: schema.authorizedSignupTerms.askedMessageId })
      .from(schema.authorizedSignupTerms)
      .where(eq(schema.authorizedSignupTerms.offerId, offerId));
    expect(terms?.askedMessageId).not.toBeNull();

    const yes = await parentTexts(f, 'Yes', new Date(NOW.getTime() + 35_000), {
      coachReply: FALSE_PROMISE,
      planReader: reader(),
    });
    expect(yes.result).toMatchObject({ status: 'handled', handler: 'authorized_signup' });
    const approved = await offerRow(offerId);
    expect(approved.status).toBe('planned');
    expect(approved.planApprovedAt).not.toBeNull();
    expect(approved.authorizingMessageId).toBe(yes.inboundId);
    const consents = await db.database
      .select({ id: schema.authorizedSignupConsents.id })
      .from(schema.authorizedSignupConsents)
      .where(eq(schema.authorizedSignupConsents.familyId, f.familyId));
    expect(consents).toHaveLength(1);
    expect(yes.transport.bodies().join('\n')).not.toContain("I'll get Gymnastics");
  });

  it('stamps a rewritten coach offer that dropped the registration link, then a bare yes binds', async () => {
    const f = await household();
    let offerId = '';
    const asked = await parentTexts(f, 'Can you sign Ada up for Gymnastics - Beginner?', NOW, {
      coachReply: [
        'Gymnastics - Beginner (Tue 6:45-7:45pm, Jan 5-Mar 2) is open now for $62.10.',
        'Ada fits the age range, and withdrawals are prorated less an administration fee.',
        'Want me to sign Ada up?',
        "I'll fill it in and stop at payment for you to tap.",
      ].join('\n'),
      recordOffer: async () => {
        offerId = await recordGym(f);
        return offerId;
      },
    });
    expect(asked.transport.bodies()).toEqual([ASK, PAGE]);
    expect(asked.transport.bodies().join('\n').split(ASK)).toHaveLength(2);
    expect(asked.transport.bodies().join('\n')).not.toContain('Ada fits the age range');
    const stamped = await offerRow(offerId);
    expect(stamped.lastAskedSeq).not.toBeNull();
    expect(stamped.lastAskedMessageId).not.toBeNull();

    const yes = await parentTexts(f, 'yes, sign Ada up', new Date(NOW.getTime() + 35_000), {
      coachReply: FALSE_PROMISE,
      planReader: reader(),
    });
    expect(yes.result).toMatchObject({ status: 'handled', handler: 'authorized_signup' });
    const approved = await offerRow(offerId);
    expect(approved.status).toBe('planned');
    expect(approved.authorizingMessageId).toBe(yes.inboundId);
  });

  it('presents a recorded offer the coach reply did not mention, then stamps it', async () => {
    const f = await household();
    let offerId = '';
    const asked = await parentTexts(f, 'Can you sign Ada up for Gymnastics - Beginner?', NOW, {
      coachReply: 'Sure thing.',
      recordOffer: async () => {
        offerId = await recordGym(f);
        return offerId;
      },
    });
    expect(asked.transport.bodies()).toEqual([ASK, PAGE]);
    expect(asked.transport.bodies().join('\n')).not.toContain('Sure thing.');
    const stamped = await offerRow(offerId);
    expect(stamped.lastAskedSeq).not.toBeNull();
  });

  it('keeps the coach words before a replaced offer when the reply already carries that text', async () => {
    const f = await household();
    let offerId = '';
    const asked = await parentTexts(f, 'Forget gymnastics, sign Ada up for kickers.', NOW, {
      coachReply: `Gymnastics is off.\n${OFFER_TEXT}`,
      replacedDifferentProgram: true,
      recordOffer: async () => {
        offerId = await recordGym(f);
        return offerId;
      },
    });
    expect(asked.transport.bodies().join('\n')).toContain('Gymnastics is off.');
    expect(asked.transport.bodies()).toEqual(['Gymnastics is off.', ASK, PAGE]);
    const stamped = await offerRow(offerId);
    expect(stamped.lastAskedSeq).not.toBeNull();
  });
});

describe('a Yes that did not move the signup ask', () => {
  it('does not tell the parent the class will be filled in', async () => {
    const f = await household();
    const offerId = await recordGym(f);
    // The live row after the ask: pending, and none of last_asked_* written.
    const before = await offerRow(offerId);
    expect(before.status).toBe('pending');
    expect(before.lastAskedSeq).toBeNull();

    const yes = await parentTexts(f, 'Yes', new Date(NOW.getTime() + 35_000), {
      coachReply: FALSE_PROMISE,
      planReader: reader(),
    });

    const after = await offerRow(offerId);
    expect(after.status).toBe('pending');
    expect(after.authorizingMessageId).toBeNull();
    const said = yes.transport.bodies().join('\n');
    expect(said).not.toContain("I'll get Gymnastics - Beginner filled in");
    expect(said).not.toContain('filled in for Ada');
    expect(said).not.toContain("I'll fill");
    const links = await db.database
      .select({ id: schema.providerLoginLinks.id })
      .from(schema.providerLoginLinks)
      .where(eq(schema.providerLoginLinks.familyId, f.familyId));
    expect(links).toHaveLength(0);
  });

  it('sends and stamps a recorded corpus offer on a stopped signup turn with one coach call', async () => {
    const f = await household();
    await recordKickers(f);
    // saved-2139 from the blast-radius corpus: the writer's offer, including the
    // payment sentence that claimsSignupStarted also matches.
    const corpusText =
      "Gymnastics - Beginner (Tue 6:45-7:45pm, Jan 5–Mar 2) is open now for $62.10. Ada fits the age range, there's no prerequisite, and withdrawals are prorated from the request date less an administration fee. Want me to sign Ada up? I'll fill it in and stop at payment for you to tap.";
    const corpusOffer = planReplyBody(corpusText, PAGE);
    let offerId = '';
    const coachCalls = { n: 0 };
    const asked = await parentTexts(f, 'Yes', new Date(NOW.getTime() + 35_000), {
      coachReply: 'Sure thing.',
      offerText: corpusOffer,
      coachCalls,
      loseOfferOnRetry: true,
      planReader: reader(),
      recordOffer: async () => {
        offerId = await recordGym(f);
        return offerId;
      },
    });
    expect(coachCalls.n).toBe(1);
    expect(asked.transport.bodies()).toEqual([corpusText, PAGE]);
    expect(asked.transport.bodies().join('\n')).toContain(
      "I'll fill it in and stop at payment for you to tap.",
    );
    const stamped = await offerRow(offerId);
    expect(stamped.lastAskedSeq).not.toBeNull();
    expect(stamped.lastAskedMessageId).not.toBeNull();
  });
});
