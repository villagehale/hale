import { schema } from '@hale/db';
import { setFlagEvaluatorForTests } from '@hale/flags';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { loadClaimShadowContext } from '~/lib/channel/reconcile/candidate-rows';
import { createClaimEnforcer } from '~/lib/channel/reconcile/claim-enforce';
import type { ClaimShadow } from '~/lib/channel/reconcile/claim-shadow';
import { refuseUnbackedSend } from '~/lib/channel/reconcile/gate';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { scriptedClaimReader } from '~/lib/testing/claim-reader';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { runBrowserUseAssistedSignup } from '../browser-use/assisted-engine';
import { browserUseApi } from '../browser-use/client';
import type { BrowserUseEngineDeps } from '../browser-use/engine';
import { BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV } from '../browser-use/flag';
import {
  type BrowserUsePlanInput,
  type BrowserUsePlanResult,
  PlanEngineThrew,
  type PlanPayingToken,
  type PlanResumeToken,
  releasePlanRun,
  runBrowserUsePlanSignup,
} from '../browser-use/plan-engine';
import { recordBrowserUseProfile, storeProviderSession } from '../browser-use/vault';
import { recordSignupOffer } from '../store';
import { priorChargeUnknown } from '../terms/store';
import {
  REGISTRATION_PLAN_RUN_ENABLED_ENV,
  REGISTRATION_TAKE_BACK_UNVERIFIED_ENABLED_ENV,
  registrationTakeBackUnverifiedEnabled,
} from './flag';
import { createPlanNotifier } from './notice';
import {
  type PlanOutcomeNotice,
  type PlanRunDetail,
  type PlanSignupRunner,
  runDueSignupPlans,
} from './run';
import { approveSignupPlan, cancelSignupPlan, requestStopForRunningPlans } from './store';
import type { PlanReplyFacts } from './writer';

// Invented hosts and details only. Browser Use answers from a fake fetch behind the real
// engines, and the notice's words are a stipulated answer at the writer's port: what is
// tested is which facts the writer gets, what is recorded and what the claim gate then says.
const NOW = new Date('2026-12-01T11:58:00.000Z');
const OPENS = new Date('2026-12-01T12:00:00.000Z');
const NEXT_SWEEP = new Date(NOW.getTime() + 60_000);
const HOST = 'register.example-rec.test';
const URL_ = `https://${HOST}/Clients/BookMe4LandingPages/CoursesLandingPage`;
const LIVE = 'https://live.browser-use.com/s/fixture-live-view-token';
const ACTIVITY = 'swim-preschool';
const TEXT = 'Hale cannot tell how that ended. Check any email from the site first.';
const SESSIONS = [
  {
    id: 'sat-0900',
    label: 'Preschool Swim Sat 9:00',
    startsAt: '2027-01-09T14:00:00.000Z',
    endsAt: '2027-01-09T14:45:00.000Z',
    full: false,
    priceCents: 9800,
  },
];
const UNSTARTED: PlanResumeToken = {
  phase: 'signup',
  runId: null,
  sessionId: null,
  browserId: null,
};
const QUEUED: PlanResumeToken = {
  phase: 'signup',
  runId: 'run-queue',
  sessionId: 'bu-session-queue',
  browserId: null,
};
const PAYING: PlanPayingToken = {
  phase: 'paying',
  runId: 'pay-run-1',
  sessionId: 'bu-session-pay',
  browserId: 'browser-pay',
  choiceIndex: 0,
  cartTotalCents: 9800,
  holdExpiresAt: null,
  costUsd: '0.0400',
};
/** The engine read this run's answer and closed its browser. */
const CLOSED: BrowserUsePlanResult = {
  outcome: 'needs_human',
  detail: 'no_saved_card',
  choiceIndex: 0,
  liveViewUrl: null,
  checkoutUrl: null,
  holdExpiresAt: null,
  cartTotalCents: 9800,
  confirmationNumber: null,
  opensAt: null,
  amountChargedCents: null,
  runId: 'run-1',
  sessionId: 'bu-session-1',
  costUsd: '0.0400',
  sessionCostUsd: '0.050000',
  browserId: 'browser-1',
  charged: 'nothing',
};

let db: TestDb;
let seq = 0;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.database.delete(schema.authorizedSignupOffers);
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv(REGISTRATION_TAKE_BACK_UNVERIFIED_ENABLED_ENV, 'true');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
  // VIL-825. This file is the sweep with the engines' refusals off; run.pglite.test.ts lights them.
  vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', '');
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
});
afterEach(() => {
  setFlagEvaluatorForTests(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

interface Plan {
  offerId: string;
  familyId: string;
  parentUserId: string;
  childId: string;
  phone: string;
}

/** An enrolled parent with a city login and a plan whose open is now. */
async function dueFamily(): Promise<Plan> {
  const seeded = await seedFamily(db.database);
  seq += 1;
  const phone = `+1202555${String(100 + (seq % 100)).padStart(4, '0')}`;
  await db.database.delete(schema.parentChannels);
  await db.database.insert(schema.parentChannels).values({
    userId: seeded.parentUserId,
    familyId: seeded.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(NOW.getTime() - 30 * 24 * 60 * 60_000),
  });
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
  const offer = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: ACTIVITY,
    registrationUrl: URL_,
    sessions: SESSIONS,
    approvedPriceCents: null,
    now: new Date(NOW.getTime() - 24 * 60 * 60_000),
  });
  if (!offer.ok) throw new Error(offer.reason);
  const approved = await approveSignupPlan(db.database, {
    offerId: offer.id,
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    messageId: `msg-take-back-${seq}`,
    choiceIds: ['sat-0900'],
    maxPriceCents: 10000,
    opensAt: OPENS,
    waiverAccepted: true,
    now: new Date(NOW.getTime() - 20 * 60 * 60_000),
  });
  if (!approved.ok) throw new Error(approved.reason);
  const stored = await storeProviderSession(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    providerHost: HOST,
    storageState: { cookies: [{ name: 'SID', value: 'c', domain: `.${HOST}` }] },
    capturedAt: new Date(NOW.getTime() - 60 * 60_000),
  });
  if (!stored.ok) throw new Error('the city login was not stored');
  const [session] = await db.database
    .select({
      id: schema.providerSignupSessions.id,
      parentUserId: schema.providerSignupSessions.parentUserId,
      capturedAt: schema.providerSignupSessions.capturedAt,
    })
    .from(schema.providerSignupSessions)
    .where(eq(schema.providerSignupSessions.familyId, seeded.familyId));
  await recordBrowserUseProfile(db.database, {
    sessionRowId: session?.id as string,
    profileId: 'profile-seeded',
    parentUserId: session?.parentUserId as string,
    capturedAt: session?.capturedAt as Date,
  });
  return { ...seeded, offerId: offer.id, childId, phone };
}

/** The terms Hale read from the page, approved with the plan: a bound approval. */
async function bindTerms(plan: Plan) {
  await db.database.insert(schema.authorizedSignupTerms).values({
    offerId: plan.offerId,
    familyId: plan.familyId,
    childId: plan.childId,
    parentUserId: plan.parentUserId,
    shown: {
      v: 1,
      read: 'course_model',
      program: { courseIds: ['c-1'], name: 'Preschool Swim' },
      residency: 'resident',
      age: { fit: 'in_band', band: null, rule: null },
      prerequisite: { required: 'no', quote: null },
      refund: null,
      currency: 'cad',
      countsAgainstSeason: false,
      priorChargeUnknown: false,
      sessions: SESSIONS.map((session) => ({
        sessionId: session.id,
        rates: [{ rate: 'resident' as const, cents: 9800 }],
        tax: 'included' as const,
        source: 'course_model' as const,
      })),
    },
    approved: {
      v: 1,
      sessions: SESSIONS.map((session) => ({
        sessionId: session.id,
        program: { courseIds: ['c-1'], name: 'Preschool Swim' },
        startsAt: session.startsAt,
        sharesDate: false,
        amount: { kind: 'exact' as const, cents: [9800], currency: 'cad' as const, plusTax: null },
      })),
      quantity: 1,
      maxCents: 10000,
      countsAgainstSeason: false,
      seasonKey: null,
      hold: null,
    },
    approvingMessageId: `msg-take-back-${seq}`,
    approvedAt: new Date(NOW.getTime() - 20 * 60 * 60_000),
  });
}

/** A due plan, with pre-flight off, or on with the approval it needs. */
async function dueFamilyWith(preflight: 'off' | 'on') {
  vi.stubEnv(BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV, 'true');
  const plan = await dueFamily();
  if (preflight === 'on') {
    vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
    await bindTerms(plan);
  }
  return plan;
}

const takeBack = (plan: Plan, now = NOW) =>
  cancelSignupPlan(db.database, {
    offerId: plan.offerId,
    familyId: plan.familyId,
    actor: plan.parentUserId,
    now,
  });

/** A plan an earlier sweep claimed and let go of: the next sweep picks it up. */
async function runningPlan(resume: PlanResumeToken) {
  const plan = await dueFamily();
  await db.database
    .update(schema.authorizedSignupOffers)
    .set({ status: 'submitting', planResume: resume, planLeaseUntil: null })
    .where(eq(schema.authorizedSignupOffers.id, plan.offerId));
  return plan;
}

const ASSISTED_READY = {
  outcome: 'ready_for_parent',
  detail: 'none',
  choice_index: 0,
  page_url: null,
  fee_cents: 9800,
  submitted: false,
  payment_details_entered: false,
};
const AUTO_STOPPED = {
  outcome: 'sold_out',
  detail: 'none',
  choice_index: null,
  checkout_url: null,
  cart_total_cents: null,
  cart_currency: null,
  hold_minutes: null,
  saved_card_on_file: false,
  security_code_required: false,
  payment_details_entered: false,
};

type Engine = typeof runBrowserUsePlanSignup | typeof runBrowserUseAssistedSignup;
/** What the run answered, and the engine that reads it. */
interface Answer {
  engine: Engine;
  output: Record<string, unknown>;
}
const SUBMITTED: Answer = {
  engine: runBrowserUseAssistedSignup,
  output: { ...ASSISTED_READY, submitted: true },
};
const PAYMENT_ENTERED: Answer = {
  engine: runBrowserUsePlanSignup,
  output: { ...AUTO_STOPPED, outcome: 'needs_human', payment_details_entered: true },
};
const WAITLIST: Answer = {
  engine: runBrowserUsePlanSignup,
  output: { ...AUTO_STOPPED, outcome: 'waitlist' },
};
const SOLD_OUT: Answer = { engine: runBrowserUsePlanSignup, output: AUTO_STOPPED };

/** A real engine on a fake Browser Use. `midRun` lands while the run is going. */
function engineRunner(answer: Answer, midRun: () => Promise<unknown>) {
  const inputs: BrowserUsePlanInput[] = [];
  let landed = false;
  const fetchImpl = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace('/api/v4', '');
    if (init.method === 'POST' && path === '/runs') {
      return Response.json({ id: 'run-1', sessionId: 'bu-session-1' });
    }
    if (path === '/runs/run-1/status') {
      if (!landed) {
        landed = true;
        await midRun();
      }
      return Response.json({ status: 'completed' });
    }
    if (path === '/runs/run-1/events') {
      const data = { live_view_url: LIVE, browser_session_id: 'browser-1' };
      return Response.json({ events: [{ id: 1, type: 'browser.ready', data }], nextAfter: null });
    }
    if (path === '/runs/run-1') {
      return Response.json({
        id: 'run-1',
        status: 'completed',
        sessionId: 'bu-session-1',
        output: answer.output,
        error: null,
        totalCostUsd: '0.0400',
      });
    }
    if (path === '/sessions/bu-session-1/cost') {
      return Response.json({ sessionId: 'bu-session-1', totalCostUsd: '0.060000' });
    }
    if (path.startsWith('/browsers/')) return Response.json({ solveCaptchas: true });
    throw new Error(`unexpected ${init.method} ${path}`);
  };
  let clock = NOW.getTime();
  const engineDeps: BrowserUseEngineDeps = {
    api: browserUseApi({ apiKey: 'test-key', fetch: fetchImpl as never }),
    seeder: null,
    loadTask: async (skill) => `# skill ${skill}`,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => new Date(clock),
  };
  const runner: PlanSignupRunner = {
    run: async (input) => {
      inputs.push(input);
      return answer.engine(input, engineDeps);
    },
    release: (resume) => releasePlanRun(resume, engineDeps),
    settlePayment: async () => {
      throw new Error('no payment under way');
    },
  };
  return { runner, inputs };
}

/** A stand-in runner that ends as `ending`, for what no fake answer reaches. */
function endingAt(
  ending: BrowserUsePlanResult | (() => never),
  midRun: () => Promise<unknown>,
): PlanSignupRunner {
  return {
    run: async (input) => {
      await input.onCheckpoint(QUEUED);
      await midRun();
      return typeof ending === 'function' ? ending() : ending;
    },
    release: async () => '0.120000',
    settlePayment: async () => {
      throw new Error('no payment under way');
    },
  };
}

/** Never runs anything: the sweep lets go of what an earlier one left, or reads a payment. */
function lettingGo(settled: BrowserUsePlanResult | null = null) {
  return {
    run: vi.fn(async (): Promise<BrowserUsePlanResult> => {
      throw new Error('a plan taken back never starts a run');
    }),
    release: vi.fn(async (_resume: PlanResumeToken) => null),
    settlePayment: vi.fn(async () => {
      if (!settled) throw new Error('no payment under way');
      return settled;
    }),
  };
}

/** The real sweep and the real notifier. `text` is what the writer answers. */
async function sweep(
  runner: PlanSignupRunner,
  options: { now?: Date; text?: string | null; onPage?: () => Promise<unknown> } = {},
) {
  const { now = NOW, text = TEXT, onPage } = options;
  const paged: string[] = [];
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('OPS_SLACK_WEBHOOK_URL', 'https://hooks.slack.test/ops-fixture');
  vi.stubGlobal('fetch', async (_url: string, init?: { body?: string }) => {
    paged.push(JSON.parse(init?.body ?? '{}').text);
    await onPage?.();
    return new Response('ok', { status: 200 });
  });
  const told: PlanReplyFacts[] = [];
  const sent: { to: string; body: string }[] = [];
  const notices: PlanOutcomeNotice[] = [];
  const notify = createPlanNotifier(db.database, {
    writer: {
      write: async (facts) => {
        told.push(facts);
        return text;
      },
    },
    transport: {
      send: async (input: { to: string; body: string }) => {
        sent.push({ to: input.to, body: input.body });
        return { providerMessageId: `prov-${sent.length}` };
      },
    } as unknown as ChannelTransport,
    now: () => now,
  });
  const result = await runDueSignupPlans(
    db.database,
    { now },
    {
      runner,
      autoHosts: [HOST],
      notifyParent: async (notice) => {
        notices.push(notice);
        return notify(notice);
      },
    },
  );
  return { plans: result.plans, paged, told, sent, notices };
}

const takeBackPage = (plan: Plan, notice: 'sent' | 'failed' | 'withheld') =>
  `Hale: ops page. site registration_takeback_unverified. notice ${notice}. ref ${plan.offerId}.`;

async function finishedRow(plan: Plan) {
  const rows = await db.database
    .select({ after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.targetId, plan.offerId),
        sql`${schema.auditLog.after}->>'step' = 'plan_finished'`,
      ),
    );
  expect(rows).toHaveLength(1);
  return rows[0]?.after as Record<string, unknown>;
}

const noShadow: ClaimShadow = {
  sweep: () => 'off',
  coachTurn: () => 'off',
  dispatch: () => 'off',
};
/** The real claim gate on the family's real rows; only the reader's answer is scripted. */
const cancelledClaim = (plan: Plan) =>
  refuseUnbackedSend(
    db.database,
    {
      familyId: plan.familyId,
      body: "I cancelled the swim sign-up, so you won't be charged.",
      now: NOW,
      lane: 'activity_followup',
    },
    noShadow,
    createClaimEnforcer({
      enforces: () => true,
      reader: scriptedClaimReader(() => [{ segment: 0, kind: 'cancelled', row: 'x1' }]),
      loadContext: loadClaimShadowContext,
    }),
  );

describe.each(['off', 'on'] as const)(
  "a parent's take-back while the run is going, pre-flight %s",
  (preflight) => {
    const endings: Array<[string, Answer, { outcome: string; detail: string }]> = [
      ['submit_boundary', SUBMITTED, { outcome: 'error', detail: 'submit_boundary' }],
      ['payment_boundary', PAYMENT_ENTERED, { outcome: 'error', detail: 'payment_boundary' }],
      ['waitlist', WAITLIST, { outcome: 'waitlist', detail: 'none' }],
    ];

    it.each(endings)(
      'ending at %s, the parent is told, #ops is paged once and "cancelled" is refused',
      async (_name, answer, ending) => {
        const plan = await dueFamilyWith(preflight);
        const { runner, inputs } = engineRunner(answer, async () => {
          expect(await takeBack(plan)).toBe('cancel_requested');
        });

        const { plans, paged, told, sent } = await sweep(runner);

        expect(plans).toEqual([{ offerId: plan.offerId, ...ending, notice: 'sent' }]);
        expect(await finishedRow(plan)).toMatchObject({
          ...ending,
          charged: 'unknown',
          notice: 'sent',
        });
        expect(told.map((facts) => facts.run)).toEqual([
          expect.objectContaining({ ...ending, charged: 'unknown', confirmed: false }),
        ]);
        expect(sent).toEqual([{ to: plan.phone, body: `${TEXT}\n${URL_}` }]);
        expect(paged).toEqual([takeBackPage(plan, 'sent')]);
        expect(await cancelledClaim(plan)).toEqual(['no_cancel_record']);
        // Pre-flight decides what the run may do: no card without a bound approval (#1386),
        // and none with the hardening flag off, as in this file (VIL-871).
        expect(inputs.map((i) => [i.binding !== null, i.paymentEnabled])).toEqual([
          [preflight === 'on', false],
        ]);
      },
    );

    it.each(endings)(
      'with the flag off, ending at %s records and says what main does',
      async (_name, answer, ending) => {
        vi.stubEnv(REGISTRATION_TAKE_BACK_UNVERIFIED_ENABLED_ENV, '');
        const plan = await dueFamilyWith(preflight);
        const { runner } = engineRunner(answer, () => takeBack(plan));

        const { plans, paged, told } = await sweep(runner);

        expect(plans).toEqual([{ offerId: plan.offerId, ...ending, notice: 'sent' }]);
        expect(await finishedRow(plan)).toMatchObject({ ...ending, charged: 'nothing' });
        expect(told.map((facts) => facts.run?.charged)).toEqual(['nothing']);
        expect(paged).toEqual([]);
        expect(await cancelledClaim(plan)).toEqual([]);
      },
    );

    it.each(['true', ''])(
      'a run read as stopping short still backs "cancelled", with the flag set to "%s"',
      async (flag) => {
        vi.stubEnv(REGISTRATION_TAKE_BACK_UNVERIFIED_ENABLED_ENV, flag);
        const plan = await dueFamilyWith(preflight);
        const { runner } = engineRunner(SOLD_OUT, async () => {
          expect(await takeBack(plan)).toBe('cancel_requested');
        });

        const { paged, told } = await sweep(runner);

        expect(await finishedRow(plan)).toMatchObject({ outcome: 'sold_out', charged: 'nothing' });
        expect(told.map((facts) => facts.run?.charged)).toEqual(['nothing']);
        expect(paged).toEqual([]);
        expect(await cancelledClaim(plan)).toEqual([]);
      },
    );
  },
);

describe('which endings a take-back cannot call cancelled', () => {
  const threw = () => {
    throw new PlanEngineThrew(new TypeError('fetch failed'), {
      runId: 'run-1',
      sessionId: 'bu-session-1',
      browserId: null,
      sessionCostUsd: null,
      reviewStarted: false,
    });
  };

  it.each<[string, BrowserUsePlanResult | (() => never)]>([
    ['a waitlist with a listed detail', { ...CLOSED, outcome: 'waitlist', detail: 'page_error' }],
    ['a failed run', { ...CLOSED, outcome: 'error', detail: 'run_failed' }],
    ['a run that timed out', { ...CLOSED, detail: 'timeout' }],
    ['an answer it could not read', { ...CLOSED, outcome: 'error', detail: 'unreadable_output' }],
    ['an API error', { ...CLOSED, outcome: 'error', detail: 'api_error' }],
    ['an error with no detail', { ...CLOSED, outcome: 'error', detail: 'none' }],
    [
      'a detail added later',
      {
        ...CLOSED,
        detail: 'a_detail_added_later' as PlanRunDetail as BrowserUsePlanResult['detail'],
      },
    ],
    ['an engine that threw', threw],
  ])('%s: told, paged, refused; on main it is backed', async (_name, ending) => {
    const plan = await dueFamily();
    const { paged, told } = await sweep(endingAt(ending, () => takeBack(plan)));
    expect(told.map((facts) => facts.run?.charged)).toEqual(['unknown']);
    expect(paged).toEqual([takeBackPage(plan, 'sent')]);
    expect(await cancelledClaim(plan)).toEqual(['no_cancel_record']);

    vi.stubEnv(REGISTRATION_TAKE_BACK_UNVERIFIED_ENABLED_ENV, '');
    const control = await dueFamily();
    const off = await sweep(endingAt(ending, () => takeBack(control)));
    expect(off.paged).toEqual([]);
    expect(await cancelledClaim(control)).toEqual([]);
  });

  it.each<[string, BrowserUsePlanResult, 'sent' | 'withheld']>([
    ['a cart left for the parent', { ...CLOSED, liveViewUrl: LIVE }, 'sent'],
    [
      'the check before payment',
      { ...CLOSED, outcome: 'cancelled', detail: 'authorization_lapsed' },
      'withheld',
    ],
  ])('%s is clean: nothing charged, no page, backed', async (_name, ending, notice) => {
    const plan = await dueFamily();
    const { plans, paged } = await sweep(endingAt(ending, () => takeBack(plan)));
    expect(plans).toEqual([
      { offerId: plan.offerId, outcome: ending.outcome, detail: ending.detail, notice },
    ]);
    expect(await finishedRow(plan)).toMatchObject({ charged: 'nothing', notice });
    expect(paged).toEqual([]);
    expect(await cancelledClaim(plan)).toEqual([]);
  });

  it('a review that may have placed the order keeps its own page and is paged once', async () => {
    const plan = await dueFamily();
    const placed: BrowserUsePlanResult = {
      ...CLOSED,
      detail: 'review_placed_order',
      charged: 'unknown',
    };
    const { paged, told } = await sweep(endingAt(placed, () => takeBack(plan)));
    expect(told.map((facts) => facts.run?.charged)).toEqual(['unknown']);
    expect(paged).toEqual([
      `Hale: ops page. site registration_review_placed_order. ref ${plan.offerId}.`,
    ]);
    expect(await cancelledClaim(plan)).toEqual(['no_cancel_record']);
  });

  it('a take-back before any run still backs it', async () => {
    const plan = await dueFamily();
    expect(await takeBack(plan)).toBe('cancelled');
    expect(await cancelledClaim(plan)).toEqual([]);
  });

  it('the same ending with no take-back is recorded and told as on main', async () => {
    const plan = await dueFamily();
    const { runner } = engineRunner(SUBMITTED, async () => undefined);
    const { paged, told } = await sweep(runner);
    expect(await finishedRow(plan)).toMatchObject({
      detail: 'submit_boundary',
      charged: 'nothing',
    });
    expect(told.map((facts) => facts.run?.charged)).toEqual(['nothing']);
    expect(paged).toEqual([]);
  });

  it('an ending before any run is clean, whatever its detail', async () => {
    vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
    const plan = await dueFamily();
    // The take-back lands after the claim, as #ops is paged that no approval was read.
    const { paged } = await sweep(lettingGo(), {
      onPage: async () => expect(await takeBack(plan)).toBe('cancel_requested'),
    });
    expect(await finishedRow(plan)).toMatchObject({
      detail: 'terms_unreadable',
      charged: 'nothing',
    });
    expect(paged).toEqual([
      `Hale: ops page. site registration_terms_unreadable. ref ${plan.offerId}.`,
    ]);
    expect(await cancelledClaim(plan)).toEqual([]);
  });
});

describe('a take-back between two sweeps', () => {
  it.each([
    ['a queued run', QUEUED],
    ['a claim whose sweep died before it stored a run', UNSTARTED],
  ])('%s let go unread is told as unconfirmed, paged and refused', async (_name, resume) => {
    const plan = await runningPlan(resume);
    expect(await takeBack(plan)).toBe('cancel_requested');

    const { plans, paged, told, notices } = await sweep(lettingGo(), { now: NEXT_SWEEP });

    const ending = { outcome: 'needs_human', detail: 'unconfirmed' };
    expect(plans).toEqual([{ offerId: plan.offerId, ...ending, notice: 'sent' }]);
    expect(await finishedRow(plan)).toMatchObject({ ...ending, charged: 'unknown' });
    expect(told.map((facts) => facts.run)).toEqual([
      expect.objectContaining({ ...ending, charged: 'unknown' }),
    ]);
    expect(notices.map((n) => n.liveViewUrl)).toEqual([null]);
    expect(paged).toEqual([takeBackPage(plan, 'sent')]);
    expect(await cancelledClaim(plan)).toEqual(['no_cancel_record']);
  });

  it.each([
    ['a queued run', QUEUED],
    ['a claim whose sweep died before it stored a run', UNSTARTED],
  ])('with the flag off, %s is let go silently as on main', async (_name, resume) => {
    vi.stubEnv(REGISTRATION_TAKE_BACK_UNVERIFIED_ENABLED_ENV, '');
    const plan = await runningPlan(resume);
    await takeBack(plan);

    const { plans, paged, told } = await sweep(lettingGo(), { now: NEXT_SWEEP });

    expect(plans).toEqual([
      {
        offerId: plan.offerId,
        outcome: 'cancelled',
        detail: 'authorization_lapsed',
        notice: 'withheld',
      },
    ]);
    expect(told).toEqual([]);
    expect(paged).toEqual([]);
    expect(await cancelledClaim(plan)).toEqual([]);
  });

  it('a declined card read from a payment under way is told as declined, with no page', async () => {
    const plan = await runningPlan(PAYING);
    expect(await takeBack(plan)).toBe('paying');
    const declined: BrowserUsePlanResult = {
      ...CLOSED,
      outcome: 'payment_not_approved',
      detail: 'card_declined',
    };
    const { paged, told } = await sweep(lettingGo(declined), { now: NEXT_SWEEP });
    expect(told.map((facts) => [facts.run?.detail, facts.run?.charged])).toEqual([
      ['card_declined', 'nothing'],
    ]);
    expect(paged).toEqual([]);
  });

  it('an ops stop on the same plan keeps its own page and is paged once', async () => {
    const plan = await runningPlan(QUEUED);
    await takeBack(plan);
    await requestStopForRunningPlans(db.database, { now: NOW });
    const { paged } = await sweep(lettingGo(), { now: NEXT_SWEEP });
    expect(paged).toEqual([
      `Hale: ops page. site registration_stop_unverified. ref ${plan.offerId}.`,
    ]);
  });
});

describe('the parent and #ops', () => {
  it('a text the model could not write is not sent, and the page says so', async () => {
    const plan = await dueFamily();
    const { runner } = engineRunner(SUBMITTED, () => takeBack(plan));
    const { sent, paged } = await sweep(runner, { text: null });
    expect(sent).toEqual([]);
    expect(paged).toEqual([takeBackPage(plan, 'failed')]);
    expect(await finishedRow(plan)).toMatchObject({ charged: 'unknown', notice: 'failed' });
    expect(await cancelledClaim(plan)).toEqual(['no_cancel_record']);
  });

  it('a parent who opted out after taking it back is not texted, and #ops still hears', async () => {
    const plan = await dueFamily();
    const { runner } = engineRunner(SUBMITTED, async () => {
      await takeBack(plan);
      await db.database
        .update(schema.parentChannels)
        .set({ revokedAt: NOW })
        .where(eq(schema.parentChannels.userId, plan.parentUserId));
    });
    const { sent, told, paged } = await sweep(runner);
    expect(told).toEqual([]);
    expect(sent).toEqual([]);
    expect(paged).toEqual([takeBackPage(plan, 'withheld')]);
  });

  it('a second family in the same hour is paged too', async () => {
    const first = await dueFamily();
    const one = await sweep(engineRunner(SUBMITTED, () => takeBack(first)).runner);
    const second = await dueFamily();
    const two = await sweep(engineRunner(SUBMITTED, () => takeBack(second)).runner);
    expect([...one.paged, ...two.paged]).toEqual([
      takeBackPage(first, 'sent'),
      takeBackPage(second, 'sent'),
    ]);
  });

  it('the next ask on this class knows an earlier run may have charged', async () => {
    const asked = (plan: Plan) =>
      priorChargeUnknown(db.database, {
        familyId: plan.familyId,
        childId: plan.childId,
        activityKey: ACTIVITY,
      });
    const unread = await dueFamily();
    await sweep(engineRunner(SUBMITTED, () => takeBack(unread)).runner);
    expect(await asked(unread)).toBe(true);

    const clean = await dueFamily();
    await sweep(engineRunner(SOLD_OUT, () => takeBack(clean)).runner);
    expect(await asked(clean)).toBe(false);
  });
});

describe('REGISTRATION_TAKE_BACK_UNVERIFIED_ENABLED', () => {
  it('is on only for exact true, and PostHog can never turn it on or off', () => {
    const env = { POSTHOG_FLAGS_ENABLED: 'true', POSTHOG_ID_SALT: 'salt' };
    const name = REGISTRATION_TAKE_BACK_UNVERIFIED_ENABLED_ENV;
    setFlagEvaluatorForTests(() => true);
    expect(registrationTakeBackUnverifiedEnabled(env)).toBe(false);
    for (const value of ['true\n', 'TRUE', ' true', 'on', '1', '']) {
      expect(registrationTakeBackUnverifiedEnabled({ ...env, [name]: value }), value).toBe(false);
    }
    expect(registrationTakeBackUnverifiedEnabled({ ...env, [name]: 'true' })).toBe(true);
    setFlagEvaluatorForTests(() => false);
    expect(registrationTakeBackUnverifiedEnabled({ ...env, [name]: 'true' })).toBe(true);
  });
});
