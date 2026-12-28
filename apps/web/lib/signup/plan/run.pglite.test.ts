import { schema } from '@hale/db';
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { loadClaimShadowContext } from '~/lib/channel/reconcile/candidate-rows';
import { createClaimEnforcer } from '~/lib/channel/reconcile/claim-enforce';
import type { ClaimShadow } from '~/lib/channel/reconcile/claim-shadow';
import { refuseUnbackedSend } from '~/lib/channel/reconcile/gate';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { pageOps } from '~/lib/monitoring/failure-page';
import { scriptedClaimReader } from '~/lib/testing/claim-reader';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { browserUseApi } from '../browser-use/client';
import type { BrowserUseEngineDeps } from '../browser-use/engine';
import {
  BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV,
  REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV,
} from '../browser-use/flag';
import {
  type BrowserUsePlanCheckpoint,
  type BrowserUsePlanInput,
  type BrowserUsePlanResult,
  PlanEngineThrew,
  type PlanPayingToken,
  type PlanPaymentInput,
  type PlanResumeToken,
  releasePlanRun,
  runBrowserUsePlanSignup,
} from '../browser-use/plan-engine';
import { recordBrowserUseProfile, storeProviderSession } from '../browser-use/vault';
import {
  PROVIDER_ACCOUNT_CREATE_ENABLED_ENV,
  PROVIDER_CREDENTIALS_ENABLED_ENV,
} from '../credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from '../credentials/kms';
import { saveProviderCredentials } from '../credentials/store';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from '../flag';
import { loginPurposeLine } from '../login-link/page-copy';
import { lookupLoginLink } from '../login-link/store';
import { PAYMENT_HANDOFF_ENABLED_ENV, PAYMENT_HANDOFF_FAMILIES_ENV } from '../payment-handoff/flag';
import {
  SIGNUP_HELP_SLOT_RELEASE_ENABLED_ENV,
  claimSignupHelpAttempt,
  signupHelpAttempted,
} from '../signup-help-season';
import { siteChoiceSchema } from '../site-choices';
import {
  BROWSER_USE_COST_FINAL_AFTER_MS,
  isOneSubmittingViolation,
  reconcileBrowserUseSpend,
  recordSignupOffer,
} from '../store';
import { priorChargeMayExist } from '../terms/prior-charge';
import { priorChargeUnknown } from '../terms/store';
import type { PlanNoticePart } from './bubbles';
import {
  REGISTRATION_ASSISTED_RUN_ENABLED_ENV,
  REGISTRATION_PLAN_AT_OPEN_ENABLED_ENV,
  REGISTRATION_PLAN_RUN_ENABLED_ENV,
  REGISTRATION_TAKE_BACK_UNVERIFIED_ENABLED_ENV,
} from './flag';
import { signupMismatchReadUserMessage } from './mismatch-reader';
import { PLAN_NOTICE_TEMPLATE, createPlanNotifier } from './notice';
import { providerNoticeUserMessage } from './notice-writer';
import { type PlanPrepFacts, runDueSignupPlanPrep } from './prep';
import {
  PLAN_JOIN_LEAD_MS,
  PLAN_LEASE_MS,
  PLAN_MAX_LATE_MS,
  PLAN_RUN_ALLOWANCE_USD,
  type PlanOutcomeNotice,
  type PlanRunDeps,
  type PlanSignupRunner,
  runDueSignupPlans,
} from './run';
import {
  approveSignupPlan,
  cancelSignupPlan,
  claimDuePlan,
  clearLoginWait,
  parkSignupPlan,
  releaseUnstartedPlansBeforeOpen,
  requestStopForRunningPlans,
  savePlanResume,
} from './store';
import type { PlanReplyFacts } from './writer';

// Invented hosts and details only. The Browser Use engine is its own tested unit
// (plan-engine.test.ts); here a stand-in runner reports steps the way it does.
const NOW = new Date('2026-12-01T11:58:00.000Z');
const OPENS = new Date('2026-12-01T12:00:00.000Z');
const AUTO_HOST = 'register.example-rec.test';
const AUTO_URL = `https://${AUTO_HOST}/Clients/BookMe4LandingPages/CoursesLandingPage`;
const ASSISTED_URL = 'https://anc.ca.apm.activecommunities.com/exampleville/activity/detail/1';
const SESSIONS = [
  {
    id: 'sat-0900',
    label: 'Preschool Swim Sat 9:00',
    startsAt: '2027-01-09T14:00:00.000Z',
    endsAt: '2027-01-09T14:45:00.000Z',
    full: false,
    priceCents: 9800,
  },
  {
    id: 'sun-1000',
    label: 'Preschool Swim Sun 10:00',
    startsAt: '2027-01-10T15:00:00.000Z',
    endsAt: '2027-01-10T15:45:00.000Z',
    full: false,
    priceCents: 9800,
  },
];

let db: TestDb;
let messageSeq = 0;
let phoneSeq = 0;

/** The parent's live channel: enrolled, verified, not revoked. */
async function enrolParent(familyId: string, userId: string) {
  phoneSeq += 1;
  const phone = `+1202555${String(100 + phoneSeq).padStart(4, '0')}`;
  await db.database.insert(schema.parentChannels).values({
    userId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(NOW.getTime() - 30 * 24 * 60 * 60_000),
  });
  return phone;
}

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.database.update(schema.authorizedSignupOffers).set({ browserUseCostUsd: null });
  await db.database.delete(schema.browserUseSpend);
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
  // VIL-825. This file is the sweep with the engines' refusals off; the last describe lights them.
  vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', '');
  // Path scope is its own flag. These proofs keep today's checkout URL.
  vi.stubEnv('SIGNUP_PATH_SCOPE_ENABLED', '');
  // VIL-718 · the takeover link is takeover.pglite.test.ts's.
  vi.stubEnv('TAKEOVER_LINK_ENABLED', '');
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const OPS_WEBHOOK = 'https://hooks.slack.test/ops-fixture';

/** Slack #ops on the real page path: every text the webhook is posted. */
function stubOpsSlack(): string[] {
  const posted: string[] = [];
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('OPS_SLACK_WEBHOOK_URL', OPS_WEBHOOK);
  vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
    if (url === OPS_WEBHOOK) posted.push(JSON.parse(init?.body ?? '{}').text);
    return new Response('ok', { status: 200 });
  });
  return posted;
}

async function plannedFamily(
  options: {
    url?: string;
    maxPriceCents?: number;
    opensAt?: Date;
    session?: boolean;
    alreadyOpen?: boolean;
  } = {},
) {
  const seeded = await seedFamily(db.database);
  const phone = await enrolParent(seeded.familyId, seeded.parentUserId);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
  const url = options.url ?? AUTO_URL;
  const offer = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: 'swim-preschool',
    registrationUrl: url,
    sessions: SESSIONS,
    approvedPriceCents: null,
    now: new Date(NOW.getTime() - 24 * 60 * 60_000),
  });
  if (!offer.ok) throw new Error(offer.reason);
  messageSeq += 1;
  const approved = await approveSignupPlan(db.database, {
    offerId: offer.id,
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    messageId: `msg-plan-${messageSeq}`,
    choiceIds: ['sat-0900', 'sun-1000'],
    maxPriceCents: options.maxPriceCents ?? 10000,
    opensAt: options.opensAt ?? OPENS,
    waiverAccepted: true,
    alreadyOpen: options.alreadyOpen,
    now: new Date(NOW.getTime() - 20 * 60 * 60_000),
  });
  expect(approved).toEqual({ ok: true });
  if (options.session !== false) {
    const stored = await storeProviderSession(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      providerHost: new URL(url).hostname,
      storageState: { cookies: [{ name: 'SID', value: 'c', domain: `.${new URL(url).hostname}` }] },
      capturedAt: new Date(NOW.getTime() - 60 * 60_000),
    });
    expect(stored.ok).toBe(true);
  }
  return { ...seeded, phone, offerId: offer.id };
}

/** The terms Hale read from the page, approved with the plan: a bound approval. */
async function bindTerms(family: { familyId: string; parentUserId: string; offerId: string }) {
  const offer = await offerRow(family.offerId);
  await db.database.insert(schema.authorizedSignupTerms).values({
    offerId: family.offerId,
    familyId: family.familyId,
    childId: offer?.childId as string,
    parentUserId: family.parentUserId,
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
    approvingMessageId: `msg-plan-${messageSeq}`,
    approvedAt: new Date(NOW.getTime() - 20 * 60 * 60_000),
  });
}

const PAID: BrowserUsePlanResult = {
  outcome: 'completed',
  detail: 'none',
  choiceIndex: 1,
  liveViewUrl: null,
  checkoutUrl: null,
  holdExpiresAt: null,
  cartTotalCents: 9800,
  confirmationNumber: 'R-55120',
  opensAt: null,
  amountChargedCents: 9800,
  runId: 'run-1',
  sessionId: 'bu-session-1',
  costUsd: '0.0500',
  sessionCostUsd: '0.090000',
  browserId: 'browser-1',
  charged: { cents: 9800 },
};

/** Reports steps and asks the cap the way the engine does, then returns `result`. */
function engineLike(result: BrowserUsePlanResult, cartTotalCents = 9800) {
  const inputs: BrowserUsePlanInput[] = [];
  const caps: { ok: boolean }[] = [];
  const runner = {
    run: vi.fn(async (input: BrowserUsePlanInput) => {
      inputs.push(input);
      await input.onStep({ step: 'checkout', choiceIndex: 1, cartTotalCents });
      const cap = await input.checkSpendingCap(cartTotalCents);
      caps.push(cap);
      await input.onStep({ step: 'spending_cap', amountCents: cartTotalCents, ok: cap.ok });
      if (!cap.ok)
        return {
          ...result,
          outcome: 'needs_human' as const,
          detail: 'spending_cap' as const,
          charged: 'nothing' as const,
        };
      if (!(await input.stillAuthorized())) {
        return {
          ...result,
          outcome: 'cancelled' as const,
          detail: 'authorization_lapsed' as const,
          confirmationNumber: null,
          amountChargedCents: null,
          charged: 'nothing' as const,
        };
      }
      await input.onStep({
        step: 'payment',
        outcome: result.outcome,
        detail: result.detail,
        amountChargedCents: result.amountChargedCents,
        confirmed: result.confirmationNumber !== null,
      });
      return result;
    }),
    release: vi.fn(async (_resume: PlanResumeToken) => null),
    settlePayment: vi.fn(
      async (
        _input: PlanPaymentInput,
      ): Promise<BrowserUsePlanResult | BrowserUsePlanCheckpoint> => {
        throw new Error('no payment under way');
      },
    ),
  };
  return { runner, inputs, caps };
}

function deps(runner: PlanRunDeps['runner']) {
  const notices: PlanOutcomeNotice[] = [];
  const value: PlanRunDeps = {
    runner,
    autoHosts: [AUTO_HOST],
    notifyParent: async (notice) => {
      notices.push(notice);
      return 'sent';
    },
  };
  return { deps: value, notices };
}

async function offerRow(offerId: string) {
  const [row] = await db.database
    .select()
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, offerId));
  return row;
}

async function steps(offerId: string) {
  const rows = await db.database
    .select({ after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.targetId, offerId),
        eq(schema.auditLog.actionTaken, 'authorized_signup_step'),
      ),
    )
    .orderBy(schema.auditLog.occurredAt);
  return rows.map((row) => row.after as Record<string, unknown>);
}

describe('approving a day-before plan', () => {
  it('writes the consent from the approving message, then plans the offer', async () => {
    const family = await plannedFamily();
    const row = await offerRow(family.offerId);
    expect(row).toMatchObject({
      status: 'planned',
      planChoiceIds: ['sat-0900', 'sun-1000'],
      planMaxPriceCents: 10000,
      planWaiverAccepted: true,
    });
    expect(row?.planOpensAt?.toISOString()).toBe(OPENS.toISOString());
    const [consent] = await db.database
      .select()
      .from(schema.authorizedSignupConsents)
      .where(eq(schema.authorizedSignupConsents.familyId, family.familyId));
    expect(consent).toMatchObject({ providerHost: AUTO_HOST, activityKey: 'swim-preschool' });
    expect(consent?.fieldsAllowed).toContain('session');
    expect((await steps(family.offerId)).map((s) => s.step)).toEqual(['plan_approved']);
  });

  it.each([
    ['a session the offer does not have', { choiceIds: ['sat-0900', 'mon-0700'] }, 'choices'],
    ['the same session twice', { choiceIds: ['sat-0900', 'sat-0900'] }, 'choices'],
    ['no choices', { choiceIds: [] }, 'choices'],
    ['a maximum above the 500-dollar ceiling', { maxPriceCents: 50001 }, 'max_price'],
    ['an open time already past', { opensAt: new Date('2026-11-01T12:00:00.000Z') }, 'opens_at'],
  ])('refuses %s and leaves the offer pending', async (_name, change, reason) => {
    const seeded = await seedFamily(db.database);
    const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
    const offer = await recordSignupOffer(db.database, {
      familyId: seeded.familyId,
      childId,
      parentUserId: seeded.parentUserId,
      activityKey: 'swim-preschool',
      registrationUrl: AUTO_URL,
      sessions: SESSIONS,
      approvedPriceCents: null,
      now: NOW,
    });
    if (!offer.ok) throw new Error(offer.reason);
    const result = await approveSignupPlan(db.database, {
      offerId: offer.id,
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      messageId: 'msg-refused',
      choiceIds: ['sat-0900'],
      maxPriceCents: 10000,
      opensAt: OPENS,
      waiverAccepted: false,
      now: NOW,
      ...change,
    });
    expect(result).toEqual({ ok: false, reason });
    expect((await offerRow(offer.id))?.status).toBe('pending');
  });

  it('a register-now yes on an already-open program is stored', async () => {
    const seeded = await seedFamily(db.database);
    const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
    const offer = await recordSignupOffer(db.database, {
      familyId: seeded.familyId,
      childId,
      parentUserId: seeded.parentUserId,
      activityKey: 'swim-preschool',
      registrationUrl: AUTO_URL,
      sessions: SESSIONS,
      approvedPriceCents: null,
      now: NOW,
    });
    if (!offer.ok) throw new Error(offer.reason);
    const past = new Date('2026-11-01T12:00:00.000Z');
    const result = await approveSignupPlan(db.database, {
      offerId: offer.id,
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      messageId: 'msg-register-now',
      choiceIds: ['sat-0900'],
      maxPriceCents: 10000,
      opensAt: past,
      waiverAccepted: true,
      alreadyOpen: true,
      now: NOW,
    });
    expect(result).toEqual({ ok: true });
    expect((await offerRow(offer.id))?.planAlreadyOpen).toBe(true);
  });
});

describe("the plan runs only on its own parent's consent", () => {
  it('a consent row written by another parent does not carry the plan: consent_missing', async () => {
    const family = await plannedFamily();
    const [user] = await db.database
      .insert(schema.users)
      .values({ email: `co-${family.familyId}@example.test`, name: 'Co Parent' })
      .returning({ id: schema.users.id });
    if (!user) throw new Error('no co-parent');
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId: family.familyId, userId: user.id, role: 'co_parent' });
    await db.database
      .update(schema.authorizedSignupConsents)
      .set({ parentUserId: user.id })
      .where(eq(schema.authorizedSignupConsents.familyId, family.familyId));
    const { runner, inputs } = engineLike(PAID);
    const result = await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);

    expect(result.plans.find((p) => p.offerId === family.offerId)).toMatchObject({
      outcome: 'needs_human',
      detail: 'consent_missing',
    });
    expect(inputs.map((i) => i.correlationId)).not.toContain(family.offerId);

    // Positive control: the same plan on its own parent's consent runs.
    const own = await plannedFamily();
    const armed = await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
    expect(armed.plans.find((p) => p.offerId === own.offerId)?.outcome).toBe('completed');
  });
});

describe('carrying out plans at the open', () => {
  it('does nothing with the kill switch off: the plan stays planned', async () => {
    const family = await plannedFamily();
    vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true\n');
    const { runner } = engineLike(PAID);
    expect(await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps)).toEqual({
      skipped: 'flag_off',
      plans: [],
    });
    expect(runner.run).not.toHaveBeenCalled();
    expect((await offerRow(family.offerId))?.status).toBe('planned');

    // Positive control: armed, the same plan runs.
    vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
    const armed = await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
    expect(armed.plans.map((p) => p.offerId)).toContain(family.offerId);
  });

  it('registers on an auto town, one audit row per step, and tells the parent', async () => {
    const family = await plannedFamily();
    const { runner, inputs, caps } = engineLike(PAID);
    const { deps: d, notices } = deps(runner);
    const result = await runDueSignupPlans(db.database, { now: NOW }, d);

    expect(result.plans.find((p) => p.offerId === family.offerId)).toEqual({
      offerId: family.offerId,
      outcome: 'completed',
      detail: 'none',
      notice: 'sent',
    });
    const input = inputs.find((i) => i.correlationId === family.offerId);
    expect(input?.choices.map((c) => c.label)).toEqual([
      'Preschool Swim Sat 9:00',
      'Preschool Swim Sun 10:00',
    ]);
    expect(input).toMatchObject({ mode: 'auto', maxPriceCents: 10000, waiverAccepted: true });
    expect(caps).toEqual([{ ok: true, reason: expect.any(String) }]);
    expect((await offerRow(family.offerId))?.status).toBe('completed');
    expect((await offerRow(family.offerId))?.browserUseCostUsd).toBe('0.090000');

    const audit = await steps(family.offerId);
    expect(audit.map((s) => s.step)).toEqual([
      'plan_approved',
      'plan_started',
      'plan_checkout',
      'plan_spending_cap',
      'plan_payment',
      'plan_finished',
    ]);
    expect(audit.at(-1)).toMatchObject({ outcome: 'completed', confirmed: true, notice: 'sent' });
    const text = JSON.stringify(audit);
    expect(text).not.toContain('Ada');
    expect(text).not.toContain('R-55120');
    expect(text).not.toContain('example.test');
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      outcome: 'completed',
      confirmationNumber: 'R-55120',
      choiceIndex: 1,
    });
  });

  it('runs the spending cap at the plan maximum: a cart above it is never paid', async () => {
    const family = await plannedFamily({ maxPriceCents: 9000 });
    const { runner, caps } = engineLike(PAID, 9500);
    const result = await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);

    expect(caps).toEqual([{ ok: false, reason: expect.stringContaining('9000') }]);
    expect(result.plans.find((p) => p.offerId === family.offerId)).toMatchObject({
      outcome: 'needs_human',
      detail: 'spending_cap',
    });
    const audit = await steps(family.offerId);
    expect(audit.map((s) => s.step)).not.toContain('plan_payment');
    expect((await offerRow(family.offerId))?.status).toBe('handed_back');
  });

  it('waits for an open more than a few minutes away', async () => {
    const family = await plannedFamily({ opensAt: new Date(NOW.getTime() + 30 * 60_000) });
    const { runner } = engineLike(PAID);
    await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
    expect((await offerRow(family.offerId))?.status).toBe('planned');
  });

  it.each([
    ['exactly `true`', 'true'],
    ['`true` with a trailing newline', 'true\n'],
    ['unset', ''],
  ])(
    'a plan with no bound approval never arms the pay step: payment switch %s',
    async (_name, value) => {
      vi.stubEnv(BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV, value);
      const family = await plannedFamily();
      const { runner, inputs } = engineLike(PAID);
      await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
      const input = inputs.find((i) => i.correlationId === family.offerId);
      expect(input?.binding).toBeNull();
      expect(input?.paymentEnabled).toBe(false);
    },
  );

  it.each([
    ['exactly `true`', 'true', 'true', true],
    ['`true` with a trailing newline', 'true\n', 'true', false],
    ['unset', '', 'true', false],
    // VIL-871: payment never resolves on without the hardening flag.
    ['exactly `true` with the hardening flag unset', 'true', '', false],
  ])(
    'a bound plan: the pay step obeys the env-only payment kill switch: %s',
    async (_name, value, hardening, expected) => {
      vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
      vi.stubEnv(BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV, value);
      vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', hardening);
      const family = await plannedFamily();
      await bindTerms(family);
      const { runner, inputs } = engineLike(PAID);
      await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
      const input = inputs.find((i) => i.correlationId === family.offerId);
      expect(input?.binding?.approved.sessions.map((s) => s.sessionId)).toEqual([
        'sat-0900',
        'sun-1000',
      ]);
      expect(input?.paymentEnabled).toBe(expected);
    },
  );

  it('a final total it could not read hands the cart back, audited step by step, and tells the parent', async () => {
    const posted = stubOpsSlack();
    const family = await plannedFamily();
    const live = 'https://live.browser-use.com/s/fixture-live-view-token';
    const runner = {
      ...engineLike(PAID).runner,
      run: vi.fn(async (input: BrowserUsePlanInput) => {
        await input.onStep({ step: 'checkout', choiceIndex: 1, cartTotalCents: 9800 });
        await input.onStep({
          step: 'final_total',
          checkoutTotalCents: 9800,
          finalTotalCents: null,
          taxCents: null,
          feesCents: null,
          currency: null,
          detail: 'total_unread',
          ok: false,
        });
        return {
          ...PAID,
          outcome: 'needs_human' as const,
          detail: 'total_unread' as const,
          liveViewUrl: live,
          confirmationNumber: null,
          amountChargedCents: null,
          sessionCostUsd: null,
          charged: 'nothing' as const,
        };
      }),
    };
    const { deps: d, notices } = deps(runner);
    const result = await runDueSignupPlans(db.database, { now: NOW }, d);

    expect(result.plans.find((p) => p.offerId === family.offerId)).toEqual({
      offerId: family.offerId,
      outcome: 'needs_human',
      detail: 'total_unread',
      notice: 'sent',
    });
    expect((await offerRow(family.offerId))?.status).toBe('handed_back');
    const audit = await steps(family.offerId);
    expect(audit.map((s) => s.step)).toEqual([
      'plan_approved',
      'plan_started',
      'plan_checkout',
      'plan_final_total',
      'plan_finished',
    ]);
    // Every figure survives the audit redaction; the live view never reaches the row.
    expect(audit[3]).toEqual({
      step: 'plan_final_total',
      checkoutTotalCents: 9800,
      finalTotalCents: null,
      taxCents: null,
      feesCents: null,
      currency: null,
      detail: 'total_unread',
      ok: false,
      host: AUTO_HOST,
    });
    expect(audit.at(-1)).toMatchObject({ detail: 'total_unread', confirmed: false });
    expect(JSON.stringify(audit)).not.toContain(live);
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      detail: 'total_unread',
      charged: 'nothing',
      liveViewUrl: live,
    });
    // Nothing was charged here: no one is paged (the placed-order case below pages).
    expect(posted).toEqual([]);
  });

  it('a review that says it placed the order pages #ops with the offer, audits a payment of unknown amount, and never tells the parent nothing was charged', async () => {
    const posted = stubOpsSlack();
    const family = await plannedFamily();
    const live = 'https://live.browser-use.com/s/fixture-live-view-token';
    const runner = {
      ...engineLike(PAID).runner,
      run: vi.fn(async (input: BrowserUsePlanInput) => {
        await input.onStep({ step: 'checkout', choiceIndex: 1, cartTotalCents: 9800 });
        await input.onStep({
          step: 'final_total',
          checkoutTotalCents: 9800,
          finalTotalCents: 9800,
          taxCents: 0,
          feesCents: 0,
          currency: 'cad',
          detail: 'review_placed_order',
          ok: false,
        });
        await input.onStep({
          step: 'payment',
          outcome: 'needs_human',
          detail: 'review_placed_order',
          amountChargedCents: null,
          confirmed: false,
        });
        return {
          ...PAID,
          outcome: 'needs_human' as const,
          detail: 'review_placed_order' as const,
          liveViewUrl: live,
          confirmationNumber: null,
          amountChargedCents: null,
          sessionCostUsd: null,
          charged: 'unknown' as const,
        };
      }),
    };
    const { deps: d, notices } = deps(runner);
    const result = await runDueSignupPlans(db.database, { now: NOW }, d);

    expect(result.plans.find((p) => p.offerId === family.offerId)).toEqual({
      offerId: family.offerId,
      outcome: 'needs_human',
      detail: 'review_placed_order',
      notice: 'sent',
    });
    expect(posted).toEqual([
      `Hale: ops page. site registration_review_placed_order. ref ${family.offerId}.`,
    ]);
    const audit = await steps(family.offerId);
    expect(audit.map((s) => s.step)).toEqual([
      'plan_approved',
      'plan_started',
      'plan_checkout',
      'plan_final_total',
      'plan_payment',
      'plan_finished',
    ]);
    expect(audit[4]).toEqual({
      step: 'plan_payment',
      outcome: 'needs_human',
      detail: 'review_placed_order',
      amountChargedCents: null,
      confirmed: false,
      host: AUTO_HOST,
    });
    expect(audit.at(-1)).toMatchObject({
      outcome: 'needs_human',
      detail: 'review_placed_order',
      amountChargedCents: null,
    });
    expect(JSON.stringify({ audit, posted })).not.toContain(live);
    // The parent's facts: a charge of unknown amount, the live browser to check it on.
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      outcome: 'needs_human',
      detail: 'review_placed_order',
      amountChargedCents: null,
      charged: 'unknown',
      liveViewUrl: live,
    });
  });

  it('runs an ActiveNet host on the generic auto path even with the assisted switch off', async () => {
    const family = await plannedFamily({ url: ASSISTED_URL });
    const { runner, inputs } = engineLike(PAID);
    const { deps: d } = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, d);

    expect(inputs.find((i) => i.correlationId === family.offerId)?.mode).toBe('auto');
    expect((await offerRow(family.offerId))?.status).toBe('completed');
  });

  it('does not pick assisted from the host even with the assisted switch on', async () => {
    vi.stubEnv(REGISTRATION_ASSISTED_RUN_ENABLED_ENV, 'true');
    const family = await plannedFamily({ url: ASSISTED_URL });
    const { runner, inputs } = engineLike(PAID);
    const { deps: d } = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, d);

    expect(inputs.find((i) => i.correlationId === family.offerId)?.mode).toBe('auto');
    expect((await offerRow(family.offerId))?.status).toBe('completed');
  });

  it('runs Halton Hills the same as any other host', async () => {
    const family = await plannedFamily({
      url: 'https://haltonhills.perfectmind.com/Clients/BookMe4LandingPages/CoursesLandingPage',
    });
    const { runner, inputs } = engineLike(PAID);
    const { deps: d } = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, d);

    expect(inputs.find((i) => i.correlationId === family.offerId)?.mode).toBe('auto');
    expect((await offerRow(family.offerId))?.status).toBe('completed');
  });

  it('asks the parent to sign in again when no saved session is left', async () => {
    const family = await plannedFamily({ session: false });
    const { runner } = engineLike(PAID);
    const result = await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
    expect(result.plans.find((p) => p.offerId === family.offerId)).toMatchObject({
      outcome: 'needs_login',
      detail: 'no_provider_session',
    });
  });

  it('hardened, asks the same when the saved session is of another site, on the real engine', async () => {
    const outcomeOf = async (hardening: string) => {
      vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', hardening);
      const family = await plannedFamily({ session: false });
      await storeProviderSession(db.database, {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        providerHost: AUTO_HOST,
        storageState: { cookies: [{ name: 'SID', value: 'c', domain: '.bank.example' }] },
        capturedAt: new Date(NOW.getTime() - 60 * 60_000),
      });
      const fetchImpl = vi.fn(async () => Response.json({}, { status: 503 }));
      const { runner } = engineLike(PAID);
      const { deps: d, notices } = deps({
        ...runner,
        run: (input) =>
          runBrowserUsePlanSignup(input, {
            api: browserUseApi({ apiKey: 'test-key', fetch: fetchImpl }),
            seeder: { seed: async () => undefined },
            loadTask: async (skill) => skill,
            sleep: async () => undefined,
            now: () => NOW,
          }),
      });
      const result = await runDueSignupPlans(db.database, { now: NOW }, d);
      const row = await offerRow(family.offerId);
      return {
        requests: fetchImpl.mock.calls.length,
        plan: result.plans.find((p) => p.offerId === family.offerId),
        notice: notices.find((n) => n.offerId === family.offerId),
        status: row?.status,
        held: Number(row?.browserUseCostUsd),
      };
    };
    const refused = { outcome: 'needs_login', detail: 'no_provider_session' };
    expect(await outcomeOf('true')).toMatchObject({
      requests: 0,
      plan: refused,
      notice: { ...refused, charged: 'nothing', liveViewUrl: null },
      status: 'handed_back',
      held: 0,
    });
    expect(await outcomeOf('')).toMatchObject({
      requests: 1,
      plan: { outcome: 'error', detail: 'api_error' },
    });
  });

  it('runs one registration per family at a time', async () => {
    const family = await plannedFamily();
    const childId = await seedChild(db.database, family.familyId, 'Bo', 50, undefined, NOW);
    const second = await recordSignupOffer(db.database, {
      familyId: family.familyId,
      childId,
      parentUserId: family.parentUserId,
      activityKey: 'gym-preschool',
      registrationUrl: AUTO_URL,
      sessions: SESSIONS,
      approvedPriceCents: null,
      now: NOW,
    });
    if (!second.ok) throw new Error(second.reason);
    expect(
      await approveSignupPlan(db.database, {
        offerId: second.id,
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        messageId: 'msg-plan-second',
        choiceIds: ['sun-1000'],
        maxPriceCents: 10000,
        opensAt: OPENS,
        waiverAccepted: false,
        now: new Date(NOW.getTime() - 60 * 60_000),
      }),
    ).toEqual({ ok: true });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = {
      run: vi.fn(async (input: BrowserUsePlanInput) => {
        if (input.correlationId === family.offerId || input.correlationId === second.id) await held;
        return PAID;
      }),
      release: vi.fn(async () => null),
      settlePayment: vi.fn(async () => PAID),
    };
    const first = runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
    // A second sweep while the first family's registration is running claims nothing of theirs.
    await vi.waitFor(() => expect(runner.run).toHaveBeenCalled());
    const overlap = await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
    const ours = [family.offerId, second.id];
    expect(overlap.plans.filter((p) => ours.includes(p.offerId))).toEqual([]);
    release();
    const done = await first;
    expect(done.plans.filter((p) => ours.includes(p.offerId))).toHaveLength(1);
    const statuses = [
      (await offerRow(family.offerId))?.status,
      (await offerRow(second.id))?.status,
    ];
    expect(statuses.sort()).toEqual(['completed', 'planned']);
  });
});

describe("a plan runs only while the parent's yes still stands", () => {
  const lapses: [string, (family: Awaited<ReturnType<typeof plannedFamily>>) => Promise<void>][] = [
    [
      'the parent opted out (the live channel row is revoked)',
      async (family) => {
        await db.database
          .update(schema.parentChannels)
          .set({ revokedAt: NOW })
          .where(eq(schema.parentChannels.userId, family.parentUserId));
      },
    ],
    [
      'the parent left the family',
      async (family) => {
        await db.database
          .delete(schema.familyMembers)
          .where(
            and(
              eq(schema.familyMembers.familyId, family.familyId),
              eq(schema.familyMembers.userId, family.parentUserId),
            ),
          );
      },
    ],
    [
      'the family is scheduled for erasure',
      async (family) => {
        await db.database
          .update(schema.families)
          .set({ scheduledDeletionAt: new Date(NOW.getTime() + 7 * 24 * 60 * 60_000) })
          .where(eq(schema.families.id, family.familyId));
      },
    ],
    [
      'a stop the model already read is not recorded yet',
      async (family) => {
        await db.database.insert(schema.optOutHeldMessages).values({
          providerMessageId: `held-${family.offerId}`,
          phoneHash: phoneBlindIndex(family.phone),
          heldAt: NOW,
          nextReadAt: NOW,
          kind: 'stop_pending',
        });
      },
    ],
  ];

  it.each(lapses)(
    'ends with a named outcome and opens no browser when %s',
    async (_name, lapse) => {
      const family = await plannedFamily();
      await lapse(family);
      const { runner, inputs } = engineLike(PAID);
      const { deps: d, notices } = deps(runner);
      const result = await runDueSignupPlans(db.database, { now: NOW }, d);

      expect(result.plans.find((p) => p.offerId === family.offerId)).toEqual({
        offerId: family.offerId,
        outcome: 'cancelled',
        detail: 'authorization_lapsed',
        notice: 'withheld',
      });
      expect(inputs.some((i) => i.correlationId === family.offerId)).toBe(false);
      expect(notices.some((n) => n.offerId === family.offerId)).toBe(false);
      expect((await offerRow(family.offerId))?.status).toBe('handed_back');
      const audit = await steps(family.offerId);
      expect(audit.map((s) => s.step)).toEqual(['plan_approved', 'plan_started', 'plan_finished']);
      // One code for every lapse: a co-parent's export never says which (a stop is one adult's).
      expect(audit.at(-1)).toMatchObject({ detail: 'authorization_lapsed', notice: 'withheld' });
    },
  );

  it('still runs when a failed opt-out read is only queued, not held', async () => {
    const family = await plannedFamily();
    await db.database.insert(schema.optOutHeldMessages).values({
      providerMessageId: `queued-${family.offerId}`,
      phoneHash: phoneBlindIndex(family.phone),
      heldAt: NOW,
      nextReadAt: NOW,
      kind: 'message',
    });
    const { runner, inputs } = engineLike(PAID);
    const { deps: d, notices } = deps(runner);
    const result = await runDueSignupPlans(db.database, { now: NOW }, d);

    expect(result.plans.find((p) => p.offerId === family.offerId)).toMatchObject({
      offerId: family.offerId,
      outcome: 'completed',
      detail: 'none',
      notice: 'sent',
    });
    expect(inputs.some((i) => i.correlationId === family.offerId)).toBe(true);
    expect(notices.some((n) => n.offerId === family.offerId)).toBe(true);
    expect((await offerRow(family.offerId))?.status).toBe('completed');
  });

  it('re-checks just before paying: an opt-out during the run leaves the card unused', async () => {
    const family = await plannedFamily();
    const { runner: inner } = engineLike(PAID);
    const runner = {
      run: vi.fn(async (input: BrowserUsePlanInput) => {
        expect(await input.stillAuthorized()).toBe(true);
        if (input.correlationId === family.offerId) {
          await db.database
            .update(schema.parentChannels)
            .set({ revokedAt: NOW })
            .where(eq(schema.parentChannels.userId, family.parentUserId));
        }
        return inner.run(input);
      }),
      release: inner.release,
      settlePayment: inner.settlePayment,
    };
    const { deps: d, notices } = deps(runner);
    const result = await runDueSignupPlans(db.database, { now: NOW }, d);

    expect(result.plans.find((p) => p.offerId === family.offerId)).toMatchObject({
      outcome: 'cancelled',
      detail: 'authorization_lapsed',
      notice: 'withheld',
    });
    expect((await steps(family.offerId)).map((s) => s.step)).not.toContain('plan_payment');
    expect(notices.some((n) => n.offerId === family.offerId)).toBe(false);
    expect((await offerRow(family.offerId))?.status).toBe('handed_back');
  });
});

const MIN = 60_000;
const QUEUED: PlanResumeToken = {
  phase: 'signup',
  runId: 'run-queue',
  sessionId: 'bu-session-queue',
  browserId: null,
};

/**
 * A town queue longer than one sweep for `offerId`: the run is created (and its resume
 * token written) on the first sweep, then checkpoints `sweeps` times before it finishes
 * the way `engineLike` does. Every other plan finishes at once.
 */
function queueing(offerId: string, sweeps: number) {
  const { runner: finish } = engineLike(PAID);
  const resumes: (PlanResumeToken | null)[] = [];
  let left = sweeps;
  const runner = {
    run: vi.fn(async (input: BrowserUsePlanInput) => {
      if (input.correlationId !== offerId) return finish.run(input);
      resumes.push(input.resume);
      if (!input.resume) await input.onCheckpoint(QUEUED);
      if (left > 0) {
        left -= 1;
        return {
          outcome: 'checkpointed' as const,
          resume: { ...QUEUED, browserId: 'browser-queue' },
        };
      }
      return finish.run(input);
    }),
    release: vi.fn(async (_resume: PlanResumeToken) => '0.120000'),
    settlePayment: finish.settlePayment,
  };
  return { runner, resumes };
}

async function secondPlan(
  family: Awaited<ReturnType<typeof plannedFamily>>,
  opensAt: Date,
): Promise<string> {
  const childId = await seedChild(db.database, family.familyId, 'Bo', 50, undefined, NOW);
  const offer = await recordSignupOffer(db.database, {
    familyId: family.familyId,
    childId,
    parentUserId: family.parentUserId,
    activityKey: 'gym-preschool',
    registrationUrl: AUTO_URL,
    sessions: SESSIONS,
    approvedPriceCents: null,
    now: NOW,
  });
  if (!offer.ok) throw new Error(offer.reason);
  messageSeq += 1;
  expect(
    await approveSignupPlan(db.database, {
      offerId: offer.id,
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      messageId: `msg-plan-${messageSeq}`,
      choiceIds: ['sun-1000'],
      maxPriceCents: 10000,
      opensAt,
      waiverAccepted: false,
      now: new Date(NOW.getTime() - 60 * MIN),
    }),
  ).toEqual({ ok: true });
  return offer.id;
}

const at = (minutes: number) => new Date(NOW.getTime() + minutes * MIN);

describe('a queue longer than one sweep', () => {
  it('keeps the place in line: the plan checkpoints, and the next sweep finishes the same run', async () => {
    const family = await plannedFamily();
    const { runner, resumes } = queueing(family.offerId, 1);
    const { deps: d, notices } = deps(runner);

    const first = await runDueSignupPlans(db.database, { now: NOW }, d);
    expect(first.plans.find((p) => p.offerId === family.offerId)).toEqual({
      offerId: family.offerId,
      outcome: 'checkpointed',
      phase: 'signup',
    });
    const held = await offerRow(family.offerId);
    expect(held?.status).toBe('submitting');
    expect(held?.planResume).toEqual({ ...QUEUED, browserId: 'browser-queue' });
    expect(held?.planLeaseUntil).toBeNull();
    expect(notices.some((n) => n.offerId === family.offerId)).toBe(false);
    expect(runner.release).not.toHaveBeenCalled();

    const second = await runDueSignupPlans(db.database, { now: at(11) }, d);
    expect(second.plans.find((p) => p.offerId === family.offerId)).toMatchObject({
      outcome: 'completed',
      notice: 'sent',
    });
    expect(resumes).toEqual([null, { ...QUEUED, browserId: 'browser-queue' }]);
    expect((await offerRow(family.offerId))?.status).toBe('completed');
    expect(notices.filter((n) => n.offerId === family.offerId)).toHaveLength(1);
    expect((await steps(family.offerId)).map((s) => s.step)).toEqual([
      'plan_approved',
      'plan_started',
      'plan_checkpointed',
      'plan_resumed',
      'plan_checkout',
      'plan_spending_cap',
      'plan_payment',
      'plan_finished',
    ]);

    // A finished plan is never picked up again.
    await runDueSignupPlans(db.database, { now: at(22) }, d);
    expect(resumes).toHaveLength(2);
  });

  it('one family, two children: the second waits its turn and nothing is submitted twice', async () => {
    const family = await plannedFamily();
    const later = await secondPlan(family, new Date(OPENS.getTime() + MIN));
    const { runner, resumes } = queueing(family.offerId, 1);
    const ran = (offerId: string) =>
      runner.run.mock.calls.filter(([input]) => input.correlationId === offerId).length;
    const ours = (result: Awaited<ReturnType<typeof runDueSignupPlans>>) =>
      result.plans
        .filter((p) => p.offerId === family.offerId || p.offerId === later)
        .map((p) => [p.offerId === later ? 'second' : 'first', p.outcome]);

    expect(ours(await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps))).toEqual([
      ['first', 'checkpointed'],
    ]);
    expect(ours(await runDueSignupPlans(db.database, { now: at(11) }, deps(runner).deps))).toEqual([
      ['first', 'completed'],
    ]);
    expect(ours(await runDueSignupPlans(db.database, { now: at(22) }, deps(runner).deps))).toEqual([
      ['second', 'completed'],
    ]);
    await runDueSignupPlans(db.database, { now: at(33) }, deps(runner).deps);

    expect(resumes).toHaveLength(2);
    expect(ran(family.offerId)).toBe(2);
    expect(ran(later)).toBe(1);
    const payments = async (offerId: string) =>
      (await steps(offerId)).filter((s) => s.step === 'plan_payment').length;
    expect([await payments(family.offerId), await payments(later)]).toEqual([1, 1]);
  });

  it('a sweep the platform killed lets go of the plan only once its lease has passed', async () => {
    // The earliest open is claimed first, so this one is claimed ahead of any other.
    const family = await plannedFamily({ opensAt: at(1) });
    // Claimed and its run created, then the sweep died before it could checkpoint.
    const claimed = await claimDuePlan(db.database, {
      now: NOW,
      leadMs: PLAN_JOIN_LEAD_MS,
      leaseMs: PLAN_LEASE_MS,
    });
    expect(claimed).toMatchObject({ offerId: family.offerId, resume: null });
    await savePlanResume(db.database, {
      offerId: family.offerId,
      familyId: family.familyId,
      resume: QUEUED,
      letGo: false,
    });
    const { runner, resumes } = queueing(family.offerId, 0);

    await runDueSignupPlans(db.database, { now: at(5) }, deps(runner).deps);
    expect(resumes).toEqual([]);
    expect((await offerRow(family.offerId))?.status).toBe('submitting');

    const late = new Date(NOW.getTime() + PLAN_LEASE_MS + MIN);
    const resumed = await runDueSignupPlans(db.database, { now: late }, deps(runner).deps);
    expect(resumed.plans.find((p) => p.offerId === family.offerId)?.outcome).toBe('completed');
    expect(resumes).toEqual([QUEUED]);
  });

  it('a queue still waiting past the opening window is let go, and the parent hears it', async () => {
    const family = await plannedFamily();
    const { runner } = queueing(family.offerId, 99);
    const { deps: d, notices } = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, d);
    expect((await offerRow(family.offerId))?.status).toBe('submitting');

    const past = new Date(OPENS.getTime() + PLAN_MAX_LATE_MS + MIN);
    const result = await runDueSignupPlans(db.database, { now: past }, d);

    expect(result.plans.find((p) => p.offerId === family.offerId)).toEqual({
      offerId: family.offerId,
      outcome: 'not_open',
      detail: 'open_window_passed',
      notice: 'sent',
    });
    expect(runner.run.mock.calls.filter(([i]) => i.correlationId === family.offerId)).toHaveLength(
      1,
    );
    expect(runner.release).toHaveBeenCalledWith({ ...QUEUED, browserId: 'browser-queue' });
    const row = await offerRow(family.offerId);
    expect(row?.status).toBe('handed_back');
    expect(row?.browserUseCostUsd).toBe('0.120000');
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      outcome: 'not_open',
      detail: 'open_window_passed',
    });
    expect((await steps(family.offerId)).at(-1)).toMatchObject({
      step: 'plan_finished',
      detail: 'open_window_passed',
      notice: 'sent',
    });
  });

  it('a parent who opts out between sweeps: the run is let go and no one is texted', async () => {
    const family = await plannedFamily();
    const { runner } = queueing(family.offerId, 99);
    const { deps: d, notices } = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, d);
    await db.database
      .update(schema.parentChannels)
      .set({ revokedAt: at(5) })
      .where(eq(schema.parentChannels.userId, family.parentUserId));

    const result = await runDueSignupPlans(db.database, { now: at(11) }, d);
    expect(result.plans.find((p) => p.offerId === family.offerId)).toEqual({
      offerId: family.offerId,
      outcome: 'cancelled',
      detail: 'authorization_lapsed',
      notice: 'withheld',
    });
    expect(runner.release).toHaveBeenCalledTimes(1);
    expect(notices.some((n) => n.offerId === family.offerId)).toBe(false);
    expect((await offerRow(family.offerId))?.status).toBe('handed_back');
  });
});

const PAYING: PlanPayingToken = {
  phase: 'paying',
  runId: 'pay-run-1',
  sessionId: 'bu-session-pay',
  browserId: 'browser-pay',
  choiceIndex: 1,
  cartTotalCents: 9800,
  holdExpiresAt: null,
  costUsd: '0.0400',
};

/** An earlier sweep stored `paying` and let go: the payment run may already have charged. */
async function payingFamily(resume: PlanPayingToken = PAYING) {
  const family = await plannedFamily();
  await db.database
    .update(schema.authorizedSignupOffers)
    .set({ status: 'submitting', planResume: resume, planLeaseUntil: null })
    .where(eq(schema.authorizedSignupOffers.id, family.offerId));
  return family;
}

/** Reads the payment run the way the engine does and reports `result`. */
function settling(result: BrowserUsePlanResult) {
  const { runner } = engineLike(PAID);
  const settled: PlanPaymentInput[] = [];
  runner.settlePayment.mockImplementation(async (input: PlanPaymentInput) => {
    settled.push(input);
    await input.onStep({
      step: 'payment',
      outcome: result.outcome,
      detail: result.detail,
      amountChargedCents: result.amountChargedCents,
      confirmed: result.confirmationNumber !== null,
    });
    return result;
  });
  return { runner, settled };
}

const UNCONFIRMED: BrowserUsePlanResult = {
  ...PAID,
  outcome: 'needs_human',
  detail: 'unconfirmed',
  confirmationNumber: null,
  amountChargedCents: null,
  runId: null,
  charged: 'unknown',
};

const revoke = (family: { parentUserId: string }) =>
  db.database
    .update(schema.parentChannels)
    .set({ revokedAt: NOW })
    .where(eq(schema.parentChannels.userId, family.parentUserId));

describe('a payment already under way when a later sweep picks the plan up', () => {
  it('a yes that lapsed while paying: the paid run is read and recorded, never cancelled unread', async () => {
    const family = await payingFamily();
    await revoke(family);
    const { runner, settled } = settling(PAID);
    const { deps: d, notices } = deps(runner);
    const result = await runDueSignupPlans(db.database, { now: at(11) }, d);

    expect(result.plans.find((p) => p.offerId === family.offerId)).toEqual({
      offerId: family.offerId,
      outcome: 'completed',
      detail: 'none',
      notice: 'sent',
    });
    expect(settled.map((s) => s.resume)).toEqual([PAYING]);
    expect(runner.release).not.toHaveBeenCalled();
    expect(runner.run.mock.calls.some(([i]) => i.correlationId === family.offerId)).toBe(false);
    const row = await offerRow(family.offerId);
    expect(row?.status).toBe('completed');
    expect(row?.browserUseCostUsd).toBe(PAID.sessionCostUsd);
    // The notice carries the real charge; whether it may be sent is the notifier's own check.
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      outcome: 'completed',
      amountChargedCents: 9800,
      confirmationNumber: 'R-55120',
    });
    expect((await steps(family.offerId)).map((s) => s.step)).toEqual([
      'plan_approved',
      'plan_resumed',
      'plan_payment',
      'plan_finished',
    ]);
    expect((await steps(family.offerId)).at(-1)).toMatchObject({
      outcome: 'completed',
      amountChargedCents: 9800,
      confirmed: true,
    });
  });

  it('a yes that lapsed while paying, run id never stored: unconfirmed for the parent, not cancelled', async () => {
    const family = await payingFamily({ ...PAYING, runId: null });
    await revoke(family);
    const { runner, settled } = settling(UNCONFIRMED);
    const { deps: d, notices } = deps(runner);
    const result = await runDueSignupPlans(db.database, { now: at(11) }, d);

    expect(result.plans.find((p) => p.offerId === family.offerId)).toEqual({
      offerId: family.offerId,
      outcome: 'needs_human',
      detail: 'unconfirmed',
      notice: 'sent',
    });
    expect(settled).toHaveLength(1);
    expect(runner.release).not.toHaveBeenCalled();
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      outcome: 'needs_human',
      detail: 'unconfirmed',
      cartTotalCents: 9800,
    });
    expect((await offerRow(family.offerId))?.status).toBe('handed_back');
  });

  it('a payment run still going stays checkpointed: nothing released, nothing told yet', async () => {
    const family = await payingFamily();
    const { runner } = settling(PAID);
    runner.settlePayment.mockImplementation(async () => ({
      outcome: 'checkpointed' as const,
      resume: PAYING,
    }));
    const { deps: d, notices } = deps(runner);
    const result = await runDueSignupPlans(db.database, { now: at(11) }, d);

    expect(result.plans.find((p) => p.offerId === family.offerId)).toEqual({
      offerId: family.offerId,
      outcome: 'checkpointed',
      phase: 'paying',
    });
    expect(runner.release).not.toHaveBeenCalled();
    expect(notices.some((n) => n.offerId === family.offerId)).toBe(false);
    expect((await offerRow(family.offerId))?.status).toBe('submitting');
  });
});

describe('what the parent is told was charged', () => {
  const LIVE_VIEW = 'https://live.browser-use.com/s/fixture-live-view-token';
  const threw = (): never => {
    throw new Error('engine fell over');
  };

  it('a paid run carries its cents; a hand-back before the engine carries nothing', async () => {
    const paid = await plannedFamily();
    const { deps: d, notices } = deps(engineLike(PAID).runner);
    await runDueSignupPlans(db.database, { now: NOW }, d);
    expect(notices.find((n) => n.offerId === paid.offerId)).toMatchObject({
      outcome: 'completed',
      charged: { cents: 9800 },
    });

    const noLogin = await plannedFamily({ session: false });
    const after = deps(engineLike(PAID).runner);
    await runDueSignupPlans(db.database, { now: NOW }, after.deps);
    expect(after.notices.find((n) => n.offerId === noLogin.offerId)).toMatchObject({
      detail: 'no_provider_session',
      charged: 'nothing',
    });
  });

  it('an engine that throws before any payment checkpoint charged nothing', async () => {
    const family = await plannedFamily();
    const runner = { ...engineLike(PAID).runner, run: vi.fn(async () => threw()) };
    const { deps: d, notices } = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, d);
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      detail: 'engine_threw',
      charged: 'nothing',
    });
  });

  it('an engine that throws once its paying checkpoint is stored may have charged: unknown', async () => {
    const family = await plannedFamily();
    const runner = {
      ...engineLike(PAID).runner,
      run: vi.fn(async (input: BrowserUsePlanInput) => {
        expect(await input.onCheckpoint({ ...PAYING, runId: null })).toBe(true);
        return threw();
      }),
    };
    const { deps: d, notices } = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, d);
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      detail: 'engine_threw',
      charged: 'unknown',
    });
  });

  it('a payment an earlier sweep started, read by an engine that throws: unknown, and no review page', async () => {
    const posted = stubOpsSlack();
    const family = await payingFamily();
    const { runner } = settling(PAID);
    runner.settlePayment.mockImplementation(async () => threw());
    const { deps: d, notices } = deps(runner);
    await runDueSignupPlans(db.database, { now: at(11) }, d);
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      detail: 'engine_threw',
      charged: 'unknown',
    });
    // A payment run is meant to charge: its unknown is the parent's to check, not a review page.
    expect(posted).toEqual([]);
  });

  it('a review whose answer was never read pages #ops for each run and tells the parent the charge is unknown', async () => {
    const posted = stubOpsSlack();
    const family = await plannedFamily();
    const other = await plannedFamily();
    const runner = {
      ...engineLike(PAID).runner,
      run: vi.fn(async () => ({
        ...PAID,
        outcome: 'needs_human' as const,
        detail: 'run_failed' as const,
        liveViewUrl: LIVE_VIEW,
        confirmationNumber: null,
        amountChargedCents: null,
        sessionCostUsd: null,
        charged: 'unknown' as const,
      })),
    };
    const { deps: d, notices } = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, d);
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      detail: 'run_failed',
      charged: 'unknown',
      liveViewUrl: LIVE_VIEW,
    });
    // Two families in the same hour: each one's possible charge is its own page.
    expect(posted.sort()).toEqual(
      [family, other]
        .map((f) => `Hale: ops page. site registration_review_unread. ref ${f.offerId}.`)
        .sort(),
    );
  });

  it('an engine that throws once the review started may have charged: unknown, and pages #ops', async () => {
    const posted = stubOpsSlack();
    const family = await plannedFamily();
    const runner = {
      ...engineLike(PAID).runner,
      run: vi.fn(async (): Promise<never> => {
        throw new PlanEngineThrew(new TypeError('fetch failed'), {
          runId: 'run-2',
          sessionId: 'bu-session-1',
          browserId: 'browser-1',
          sessionCostUsd: null,
          reviewStarted: true,
        });
      }),
    };
    const { deps: d, notices } = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, d);
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      detail: 'engine_threw',
      charged: 'unknown',
    });
    expect(posted).toEqual([
      `Hale: ops page. site registration_review_unread. ref ${family.offerId}.`,
    ]);
  });
});

describe('a parent takes back a plan that is already running', () => {
  it('a take-back between sweeps is recorded, and the next sweep lets the run go instead of resuming it', async () => {
    vi.stubEnv(REGISTRATION_TAKE_BACK_UNVERIFIED_ENABLED_ENV, '');
    const family = await plannedFamily();
    const { runner } = queueing(family.offerId, 99);
    const { deps: d, notices } = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, d);
    expect((await offerRow(family.offerId))?.status).toBe('submitting');

    expect(
      await cancelSignupPlan(db.database, {
        offerId: family.offerId,
        familyId: family.familyId,
        actor: family.parentUserId,
        now: at(5),
      }),
    ).toBe('cancel_requested');
    expect((await steps(family.offerId)).at(-1)).toMatchObject({
      step: 'plan_cancel_requested',
      phase: 'signup',
    });

    const result = await runDueSignupPlans(db.database, { now: at(11) }, d);
    expect(result.plans.find((p) => p.offerId === family.offerId)).toEqual({
      offerId: family.offerId,
      outcome: 'cancelled',
      detail: 'authorization_lapsed',
      notice: 'withheld',
    });
    expect(runner.run.mock.calls.filter(([i]) => i.correlationId === family.offerId)).toHaveLength(
      1,
    );
    expect(runner.release).toHaveBeenCalledTimes(1);
    expect(notices.some((n) => n.offerId === family.offerId)).toBe(false);
    expect((await offerRow(family.offerId))?.status).toBe('handed_back');
  });

  it('a take-back that reaches a running sweep before payment leaves the card unused', async () => {
    const family = await plannedFamily();
    const { runner: inner } = engineLike(PAID);
    const paying = { ...PAYING, runId: null };
    const runner = {
      ...inner,
      run: vi.fn(async (input: BrowserUsePlanInput) => {
        if (input.correlationId === family.offerId) {
          await input.onCheckpoint(QUEUED);
          expect(
            await cancelSignupPlan(db.database, {
              offerId: family.offerId,
              familyId: family.familyId,
              actor: family.parentUserId,
              now: NOW,
            }),
          ).toBe('cancel_requested');
          // Taken back first: the paying checkpoint is refused, so no payment run is made.
          expect(await input.onCheckpoint(paying)).toBe(false);
        }
        return inner.run(input);
      }),
    };
    const { deps: d, notices } = deps(runner);
    const result = await runDueSignupPlans(db.database, { now: NOW }, d);

    expect(result.plans.find((p) => p.offerId === family.offerId)).toMatchObject({
      outcome: 'cancelled',
      detail: 'authorization_lapsed',
      notice: 'withheld',
    });
    expect((await steps(family.offerId)).map((s) => s.step)).not.toContain('plan_payment');
    expect(notices.some((n) => n.offerId === family.offerId)).toBe(false);
    const row = await offerRow(family.offerId);
    expect(row?.status).toBe('handed_back');
    expect(row?.planResume).toEqual(QUEUED);
  });

  it('a take-back once payment has started says so, and the sweep reports what the payment did', async () => {
    const family = await payingFamily();
    expect(
      await cancelSignupPlan(db.database, {
        offerId: family.offerId,
        familyId: family.familyId,
        actor: family.parentUserId,
        now: at(5),
      }),
    ).toBe('paying');
    expect((await steps(family.offerId)).at(-1)).toMatchObject({
      step: 'plan_cancel_requested',
      phase: 'paying',
    });
    const { runner, settled } = settling(PAID);
    const { deps: d, notices } = deps(runner);
    const result = await runDueSignupPlans(db.database, { now: at(11) }, d);

    expect(result.plans.find((p) => p.offerId === family.offerId)).toMatchObject({
      outcome: 'completed',
      notice: 'sent',
    });
    expect(settled).toHaveLength(1);
    expect(runner.release).not.toHaveBeenCalled();
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      outcome: 'completed',
      amountChargedCents: 9800,
    });
  });
});

describe('what a take-back during a run lets Hale tell the parent', () => {
  const NO_CHARGE = "I cancelled the swim sign-up, so you won't be charged.";
  const noShadow: ClaimShadow = {
    sweep: () => 'off',
    coachTurn: () => 'off',
    dispatch: () => 'off',
  };
  /** The real claim gate on the family's real rows; only the reader's answer is scripted. */
  const claimGate = (familyId: string) =>
    refuseUnbackedSend(
      db.database,
      { familyId, body: NO_CHARGE, now: NOW, lane: 'activity_followup' },
      noShadow,
      createClaimEnforcer({
        enforces: () => true,
        reader: scriptedClaimReader(() => [{ segment: 0, kind: 'cancelled', row: 'x1' }]),
        loadContext: loadClaimShadowContext,
      }),
    );

  /** The parent takes the plan back while this sweep's run is in the town queue, then `ends`. */
  function takenBackMidRun(
    family: { offerId: string; familyId: string; parentUserId: string },
    ends: (input: BrowserUsePlanInput) => Promise<BrowserUsePlanResult>,
  ) {
    return {
      ...engineLike(PAID).runner,
      run: vi.fn(async (input: BrowserUsePlanInput) => {
        await input.onCheckpoint(QUEUED);
        expect(
          await cancelSignupPlan(db.database, {
            offerId: family.offerId,
            familyId: family.familyId,
            actor: family.parentUserId,
            now: NOW,
          }),
        ).toBe('cancel_requested');
        return ends(input);
      }),
    };
  }

  it('a review that placed the order after the take-back backs no "you won\'t be charged"', async () => {
    stubOpsSlack();
    const family = await plannedFamily();
    const runner = takenBackMidRun(family, async () => ({
      ...PAID,
      outcome: 'needs_human' as const,
      detail: 'review_placed_order' as const,
      confirmationNumber: null,
      amountChargedCents: null,
      charged: 'unknown' as const,
    }));
    const { deps: d, notices } = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, d);

    const row = await offerRow(family.offerId);
    expect(row?.status).toBe('handed_back');
    expect(row?.planResume?.phase).toBe('signup');
    expect(notices.find((n) => n.offerId === family.offerId)?.charged).toBe('unknown');
    expect(await claimGate(family.familyId)).toEqual(['no_cancel_record']);
  });

  it('an engine that threw once the review started backs no "you won\'t be charged"', async () => {
    stubOpsSlack();
    const family = await plannedFamily();
    const runner = takenBackMidRun(family, async () => {
      throw new PlanEngineThrew(new TypeError('fetch failed'), {
        runId: 'run-queue',
        sessionId: 'bu-session-queue',
        browserId: null,
        sessionCostUsd: null,
        reviewStarted: true,
      });
    });
    const { deps: d, notices } = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, d);

    expect((await offerRow(family.offerId))?.status).toBe('handed_back');
    expect(notices.find((n) => n.offerId === family.offerId)?.charged).toBe('unknown');
    expect(await claimGate(family.familyId)).toEqual(['no_cancel_record']);
  });

  it('a sweep killed during the review, then a take-back: the next sweep says a charge may exist', async () => {
    const posted = stubOpsSlack();
    const family = await plannedFamily();
    const { runner: finish } = engineLike(PAID);
    let reachedReview: () => void = () => undefined;
    const inReview = new Promise<void>((resolve) => {
      reachedReview = resolve;
    });
    const runner = {
      ...finish,
      // What the engine does up to the review: the run checkpointed, the checks passed and
      // the review's start stored. Then the platform kills the sweep, so this never resolves.
      // A later sweep reads that resume: it does not start the review again.
      run: vi.fn(async (input: BrowserUsePlanInput) => {
        if (input.correlationId !== family.offerId) return finish.run(input);
        if (input.resume?.phase === 'signup' && input.resume.reviewStarted) {
          return {
            ...PAID,
            outcome: 'needs_human' as const,
            detail: 'unconfirmed' as const,
            confirmationNumber: null,
            amountChargedCents: null,
            charged: 'unknown' as const,
          };
        }
        await input.onCheckpoint(QUEUED);
        await input.onStep({ step: 'checkout', choiceIndex: 1, cartTotalCents: 9800 });
        await input.onStep({ step: 'spending_cap', amountCents: 9800, ok: true });
        expect(await input.stillAuthorized()).toBe(true);
        await input.onCheckpoint({ ...QUEUED, reviewStarted: true });
        reachedReview();
        return new Promise<never>(() => undefined);
      }),
    };
    const { deps: d, notices } = deps(runner);
    void runDueSignupPlans(db.database, { now: NOW }, d);
    await inReview;
    expect(
      await cancelSignupPlan(db.database, {
        offerId: family.offerId,
        familyId: family.familyId,
        actor: family.parentUserId,
        now: NOW,
      }),
    ).toBe('cancel_requested');

    const late = new Date(NOW.getTime() + PLAN_LEASE_MS + MIN);
    const result = await runDueSignupPlans(db.database, { now: late }, d);

    expect(result.plans.find((p) => p.offerId === family.offerId)).toMatchObject({
      outcome: 'needs_human',
      detail: 'unconfirmed',
    });
    // The later sweep reads the review resume. It does not start a second review.
    const resumed = runner.run.mock.calls.filter(([i]) => i.correlationId === family.offerId);
    expect(resumed).toHaveLength(2);
    expect(resumed[1]?.[0].resume).toMatchObject({ ...QUEUED, reviewStarted: true });
    expect(runner.release).not.toHaveBeenCalled();
    expect((await offerRow(family.offerId))?.status).toBe('handed_back');
    expect((await steps(family.offerId)).at(-1)).toMatchObject({
      step: 'plan_finished',
      charged: 'unknown',
    });
    expect(notices.find((n) => n.offerId === family.offerId)?.charged).toBe('unknown');
    expect(posted).toContain(
      `Hale: ops page. site registration_review_unread. ref ${family.offerId}.`,
    );
    expect(await claimGate(family.familyId)).toEqual(['no_cancel_record']);
  });

  it('a run that stopped before paying, and recorded nothing charged, backs it', async () => {
    const family = await plannedFamily();
    const runner = takenBackMidRun(family, (input) => engineLike(PAID).runner.run(input));
    const { deps: d } = deps(runner);
    const result = await runDueSignupPlans(db.database, { now: NOW }, d);

    expect(result.plans.find((p) => p.offerId === family.offerId)).toMatchObject({
      outcome: 'cancelled',
      detail: 'authorization_lapsed',
    });
    expect((await steps(family.offerId)).at(-1)).toMatchObject({
      step: 'plan_finished',
      charged: 'nothing',
    });
    expect(await claimGate(family.familyId)).toEqual([]);
  });
});

/** VIL-825. Whatever the last text failed on, nobody told the parent how the run ended. */
describe("a run's last text that was not written or not sent (BROWSER_USE_SIGNUP_HARDENING_ENABLED)", () => {
  const HARDENING = 'BROWSER_USE_SIGNUP_HARDENING_ENABLED';
  const page = (offerId: string, charged: string) =>
    `Hale: ops page. site registration_notice_failed. charged ${charged}. ref ${offerId}.`;
  const NOT_PAID: BrowserUsePlanResult = {
    ...PAID,
    outcome: 'needs_human',
    detail: 'spending_cap',
    confirmationNumber: null,
    amountChargedCents: null,
    charged: 'nothing',
  };

  beforeEach(async () => {
    await db.database.delete(schema.authorizedSignupOffers);
  });

  /** The real notifier: `text` is what the writer answers, `send` what the transport does. */
  function notifier(text: string | null, send?: () => never) {
    const sent: string[] = [];
    const notify = createPlanNotifier(db.database, {
      writer: { write: async () => text },
      transport: {
        send: async (input: { body: string }) => {
          send?.();
          sent.push(input.body);
          return { providerMessageId: `prov-${sent.length}` };
        },
      } as unknown as ChannelTransport,
      now: () => NOW,
    });
    return { notify, sent };
  }

  const ledger = (
    family: Family,
    row: { status: 'queued' | 'failed' | 'sent'; sentAt: Date | null },
  ) =>
    db.database.insert(schema.channelMessages).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'reply',
      templateKey: PLAN_NOTICE_TEMPLATE,
      dedupeKey: `${PLAN_NOTICE_TEMPLATE}:${family.offerId}`,
      ...row,
    });

  type Family = Awaited<ReturnType<typeof plannedFamily>>;

  async function ended(
    flag: string,
    arrange: (family: Family) => Promise<{ notify: PlanRunDeps['notifyParent']; sent: string[] }>,
    result: BrowserUsePlanResult = NOT_PAID,
  ) {
    vi.stubEnv(HARDENING, flag);
    const posted = stubOpsSlack();
    const family = await plannedFamily();
    const { notify, sent } = await arrange(family);
    await runDueSignupPlans(
      db.database,
      { now: NOW },
      { ...deps(engineLike(result).runner).deps, notifyParent: notify },
    );
    return {
      family,
      posted,
      sent,
      finished: (await steps(family.offerId)).at(-1),
    };
  }

  const refuses = (): never => {
    throw new TypeError('fetch failed');
  };

  it.each<
    [string, (family: Family) => Promise<{ notify: PlanRunDeps['notifyParent']; sent: string[] }>]
  >([
    ['the writer answers nothing, with no approval', async () => notifier(null)],
    [
      'the writer answers nothing, on a bound approval',
      async (family) => {
        await bindTerms(family);
        return notifier(null);
      },
    ],
    ['the transport refuses it', async () => notifier('Sunday is in.', refuses)],
    [
      'the notifier throws',
      async () => ({
        notify: async () => {
          throw new Error('the notifier fell over');
        },
        sent: [],
      }),
    ],
  ])('%s: one page, nothing sent, hardening on or off', async (_name, arrange) => {
    for (const flag of ['', 'true']) {
      const result = await ended(flag, arrange);
      expect(result.sent).toEqual([]);
      expect(result.posted).toEqual([page(result.family.offerId, 'nothing')]);
      expect(result.finished).toMatchObject({
        step: 'plan_finished',
        notice: 'failed',
        charged: 'nothing',
      });
    }
  });

  it.each(['queued', 'failed'] as const)(
    'a %s notice Linq never accepted is sent once, then a later sweep sends nothing',
    async (status) => {
      for (const flag of ['', 'true']) {
        vi.stubEnv(HARDENING, flag);
        const posted = stubOpsSlack();
        const family = await plannedFamily();
        await ledger(family, { status, sentAt: null });
        const first = notifier('Sunday is in.');
        await runDueSignupPlans(
          db.database,
          { now: NOW },
          { ...deps(engineLike(NOT_PAID).runner).deps, notifyParent: first.notify },
        );
        expect(first.sent).toEqual([`Sunday is in.\n${AUTO_URL}`]);
        expect(posted).toEqual([]);
        expect((await steps(family.offerId)).at(-1)).toMatchObject({
          step: 'plan_finished',
          notice: 'sent',
        });
        const again = notifier('Sunday is in.');
        await runDueSignupPlans(
          db.database,
          { now: NOW },
          { ...deps(engineLike(NOT_PAID).runner).deps, notifyParent: again.notify },
        );
        expect(again.sent).toEqual([]);
      }
    },
  );

  it('a notice Linq already accepted is not sent again, and an unconfirmed one is not retried', async () => {
    const accepted = await ended('', async (family) => {
      await db.database.insert(schema.channelMessages).values({
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        channel: 'sms',
        direction: 'out',
        category: 'reply',
        templateKey: PLAN_NOTICE_TEMPLATE,
        dedupeKey: `${PLAN_NOTICE_TEMPLATE}:${family.offerId}`,
        status: 'queued',
        sentAt: null,
        providerMessageId: 'prov-landed',
      });
      return notifier('Sunday is in.');
    });
    expect(accepted.sent).toEqual([]);
    expect(accepted.posted).toEqual([]);
    expect(accepted.finished).toMatchObject({ notice: 'sent' });

    const unclear = await ended('', async (family) => {
      await db.database.insert(schema.channelMessages).values({
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        channel: 'sms',
        direction: 'out',
        category: 'reply',
        templateKey: PLAN_NOTICE_TEMPLATE,
        dedupeKey: `${PLAN_NOTICE_TEMPLATE}:${family.offerId}`,
        status: 'failed',
        sentAt: null,
        errorCode: 'unconfirmed:TypeError',
      });
      return notifier('Sunday is in.');
    });
    expect(unclear.sent).toEqual([]);
    expect(unclear.posted).toEqual([page(unclear.family.offerId, 'nothing')]);
    expect(unclear.finished).toMatchObject({ notice: 'failed' });
  });

  it('a killed sweep tells the parent without starting the engine', async () => {
    const family = await plannedFamily();
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({
        status: 'handed_back',
        planPendingNotice: {
          outcome: 'needs_human',
          detail: 'spending_cap',
          charged: 'nothing',
          confirmed: false,
          choiceIndex: null,
          cartTotalCents: null,
          amountChargedCents: null,
          holdExpiresAt: null,
          receiptOwed: false,
          alreadyTold: null,
        },
      })
      .where(eq(schema.authorizedSignupOffers.id, family.offerId));
    const run = vi.fn();
    const { notify, sent } = notifier('Sunday is in.');
    await runDueSignupPlans(
      db.database,
      { now: NOW },
      {
        ...deps({
          run,
          release: async () => null,
          settlePayment: async () => {
            throw new Error('no payment');
          },
        }).deps,
        notifyParent: notify,
      },
    );
    expect(run).not.toHaveBeenCalled();
    expect(sent).toEqual([`Sunday is in.\n${AUTO_URL}`]);
    const [row] = await db.database
      .select({ pending: schema.authorizedSignupOffers.planPendingNotice })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, family.offerId));
    expect(row?.pending).toBeNull();
    expect((await steps(family.offerId)).some((step) => step.step === 'plan_finished')).toBe(true);
    const again = notifier('Sunday is in.');
    await runDueSignupPlans(
      db.database,
      { now: NOW },
      {
        ...deps({
          run,
          release: async () => null,
          settlePayment: async () => {
            throw new Error('no payment');
          },
        }).deps,
        notifyParent: again.notify,
      },
    );
    expect(again.sent).toEqual([]);
  });

  it.each<[string, BrowserUsePlanResult]>([
    ['nothing', NOT_PAID],
    ['unknown', { ...NOT_PAID, detail: 'unconfirmed', charged: 'unknown' }],
    ['charged', PAID],
  ])('the page says what the run did: %s', async (charged, result) => {
    vi.stubEnv(BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV, 'true');
    const on = await ended(
      'true',
      async (family) => {
        await bindTerms(family);
        return notifier(null);
      },
      result,
    );
    expect(on.posted.filter((text) => text.includes('registration_notice_failed'))).toEqual([
      page(on.family.offerId, charged),
    ]);
  });

  it.each([
    ['a text that went', async () => notifier('Sunday is in.'), 'sent'],
    [
      'a text an earlier attempt sent',
      async (family: Family) => {
        // Another text of the same family's that never went.
        await db.database.insert(schema.channelMessages).values({
          familyId: family.familyId,
          parentUserId: family.parentUserId,
          channel: 'sms',
          direction: 'out',
          category: 'reply',
          templateKey: PLAN_NOTICE_TEMPLATE,
          dedupeKey: `${PLAN_NOTICE_TEMPLATE}:another-plan-${family.offerId}`,
          status: 'failed',
          sentAt: null,
        });
        await ledger(family, { status: 'sent', sentAt: NOW });
        return notifier('Sunday is in.');
      },
      'sent',
    ],
    // Accepted by the SMS transport: the ledger's word for it is queued, with the time it went.
    [
      'a text message the transport accepted',
      async (family: Family) => {
        await ledger(family, { status: 'queued', sentAt: NOW });
        return notifier('Sunday is in.');
      },
      'sent',
    ],
    [
      'a text to a parent who opted out since',
      async (family: Family) => {
        await db.database
          .update(schema.parentChannels)
          .set({ revokedAt: NOW })
          .where(eq(schema.parentChannels.userId, family.parentUserId));
        return notifier('Sunday is in.');
      },
      'withheld',
    ],
  ])('%s pages nobody, hardened or not', async (_name, arrange, notice) => {
    for (const flag of ['', 'true']) {
      const result = await ended(flag, arrange);
      expect(result.posted).toEqual([]);
      expect(result.finished).toMatchObject({ step: 'plan_finished', notice });
    }
  });

  it('an unwritten notice tells #ops once with hardening off, and sends nothing', async () => {
    const off = await ended('', async () => notifier(null));
    expect(off.sent).toEqual([]);
    expect(off.posted).toEqual([page(off.family.offerId, 'nothing')]);
    expect(off.finished).toMatchObject({
      step: 'plan_finished',
      notice: 'failed',
      charged: 'nothing',
    });
  });

  it('pages after the last row is written', async () => {
    let lastRowAtPage: unknown = null;
    const on = await ended('true', async (family) => {
      vi.stubGlobal('fetch', async () => {
        lastRowAtPage = (await steps(family.offerId)).at(-1)?.step;
        return new Response('ok', { status: 200 });
      });
      return notifier(null);
    });
    expect(lastRowAtPage).toBe('plan_finished');
    expect(on.finished).toMatchObject({ notice: 'failed' });
  });

  it('pages two families in one hour, each once', async () => {
    const first = await ended('true', async () => notifier(null));
    const second = await ended('true', async () => notifier(null));
    expect(first.posted).toEqual([page(first.family.offerId, 'nothing')]);
    expect(second.posted).toEqual([page(second.family.offerId, 'nothing')]);
    expect(
      await pageOps(db.database, {
        site: 'registration_notice_failed',
        facts: { charged: 'nothing' },
        ref: first.family.offerId,
      }),
    ).toBe('already_paged');
  });
});

describe('cancelling a planned registration', () => {
  it('moves the plan out of planned with one audit row, so the open never runs it', async () => {
    const family = await plannedFamily();
    expect(
      await cancelSignupPlan(db.database, {
        offerId: family.offerId,
        familyId: family.familyId,
        actor: family.parentUserId,
        now: NOW,
      }),
    ).toBe('cancelled');
    expect((await offerRow(family.offerId))?.status).toBe('handed_back');
    const audit = await steps(family.offerId);
    expect(audit.map((s) => s.step)).toEqual(['plan_approved', 'plan_cancelled']);

    const { runner, inputs } = engineLike(PAID);
    const swept = await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
    expect(swept.plans.some((p) => p.offerId === family.offerId)).toBe(false);
    expect(inputs.some((i) => i.correlationId === family.offerId)).toBe(false);

    // A second cancel finds nothing planned and writes nothing.
    expect(
      await cancelSignupPlan(db.database, {
        offerId: family.offerId,
        familyId: family.familyId,
        actor: family.parentUserId,
        now: NOW,
      }),
    ).toBe('not_planned');
    expect(await steps(family.offerId)).toHaveLength(2);
  });

  it("refuses another family's offer", async () => {
    const family = await plannedFamily();
    const other = await seedFamily(db.database);
    expect(
      await cancelSignupPlan(db.database, {
        offerId: family.offerId,
        familyId: other.familyId,
        actor: other.parentUserId,
        now: NOW,
      }),
    ).toBe('not_planned');
    expect((await offerRow(family.offerId))?.status).toBe('planned');
  });
});

describe('one registration per family, held by the database', () => {
  it('rejects a second submitting offer for the same family, whoever writes it', async () => {
    const family = await plannedFamily();
    const childId = await seedChild(db.database, family.familyId, 'Bo', 50, undefined, NOW);
    const second = await recordSignupOffer(db.database, {
      familyId: family.familyId,
      childId,
      parentUserId: family.parentUserId,
      activityKey: 'gym-preschool',
      registrationUrl: AUTO_URL,
      sessions: SESSIONS,
      approvedPriceCents: null,
      now: NOW,
    });
    if (!second.ok) throw new Error(second.reason);
    const toSubmitting = (id: string) =>
      db.database
        .update(schema.authorizedSignupOffers)
        .set({ status: 'submitting' })
        .where(eq(schema.authorizedSignupOffers.id, id));
    await toSubmitting(family.offerId);
    const error = await toSubmitting(second.id).then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).not.toBeNull();
    expect(isOneSubmittingViolation(error)).toBe(true);
    // Positive control: another family's offer is free to submit, and an unrelated error
    // is not read as the one-per-family guard.
    const other = await plannedFamily();
    await expect(toSubmitting(other.offerId)).resolves.toBeDefined();
    expect(isOneSubmittingViolation(new Error('connection reset'))).toBe(false);
  });
});

describe('parked password rejection and mismatched options', () => {
  const CHOICES = [
    {
      id: 'nov-21',
      label: 'Nov 21',
      starts_at: '2026-11-21',
      price_cents: 12000,
      waitlist: false,
      billing_note: 'billed December',
      provider_email: 'rec@example.test',
    },
  ];

  function noticePrep() {
    const facts: PlanPrepFacts[] = [];
    const bodies: string[] = [];
    return {
      facts,
      bodies,
      prep: {
        writer: {
          write: async (input: PlanPrepFacts) => {
            facts.push(input);
            return {
              bubbles: [`bubble for ${input.kind}`, 'second bubble'],
              card: input.loginCard ? { title: 'Nouveau lien', description: 'Natation' } : null,
            };
          },
        },
        deliver: async (input: { parts: readonly PlanNoticePart[] }) => {
          bodies.push(...input.parts.map((part) => (part.type === 'link' ? part.url : part.body)));
          return 'sent' as const;
        },
      },
    };
  }

  function returning(result: BrowserUsePlanResult) {
    const inputs: BrowserUsePlanInput[] = [];
    return {
      inputs,
      runner: {
        run: vi.fn(async (input: BrowserUsePlanInput) => {
          inputs.push(input);
          return result;
        }),
        release: vi.fn(async () => null),
        settlePayment: vi.fn(async () => {
          throw new Error('no payment under way');
        }),
      },
    };
  }

  it('does not claim a parked mismatch or a rejected password', async () => {
    const mismatch = await plannedFamily();
    await parkSignupPlan(db.database, {
      offerId: mismatch.offerId,
      familyId: mismatch.familyId,
      availability: { kind: 'options_mismatch', choices: CHOICES },
      now: NOW,
    });
    const rejected = await plannedFamily();
    await parkSignupPlan(db.database, {
      offerId: rejected.offerId,
      familyId: rejected.familyId,
      availability: { kind: 'password_rejected' },
      now: NOW,
    });
    for (let i = 0; i < 20; i += 1) {
      const next = await claimDuePlan(db.database, {
        now: NOW,
        leadMs: PLAN_JOIN_LEAD_MS,
        leaseMs: PLAN_LEASE_MS,
      });
      if (!next || next === 'contended') break;
      expect(next.offerId).not.toBe(mismatch.offerId);
      expect(next.offerId).not.toBe(rejected.offerId);
    }

    await parkSignupPlan(db.database, {
      offerId: mismatch.offerId,
      familyId: mismatch.familyId,
      availability: { kind: 'join_waitlist', askedStart: 'January' },
      now: NOW,
    });
    let claimed: Awaited<ReturnType<typeof claimDuePlan>> = null;
    for (let i = 0; i < 20; i += 1) {
      const next = await claimDuePlan(db.database, {
        now: NOW,
        leadMs: PLAN_JOIN_LEAD_MS,
        leaseMs: PLAN_LEASE_MS,
      });
      if (!next || next === 'contended') break;
      if (next.offerId === mismatch.offerId) {
        claimed = next;
        break;
      }
    }
    expect(claimed).toMatchObject({
      offerId: mismatch.offerId,
      availability: { kind: 'join_waitlist' },
    });
  });

  it('parks a mismatch, texts the parent, and never picks an option', async () => {
    const family = await plannedFamily();
    const { runner, inputs } = returning({
      ...PAID,
      outcome: 'options_mismatch',
      detail: 'none',
      confirmationNumber: null,
      amountChargedCents: null,
      siteChoices: CHOICES,
    });
    const notices = noticePrep();
    const result = await runDueSignupPlans(
      db.database,
      { now: NOW },
      {
        ...deps(runner).deps,
        prep: notices.prep,
      },
    );
    expect(result.plans.find((p) => p.offerId === family.offerId)).toMatchObject({
      outcome: 'options_mismatch',
      notice: 'sent',
    });
    expect(inputs[0]?.joinWaitlist).toBe(false);
    const row = await offerRow(family.offerId);
    expect(row?.status).toBe('planned');
    expect(row?.planAvailability).toMatchObject({ kind: 'options_mismatch' });
    expect(notices.bodies[0]).toBe('bubble for options_mismatch');
  });

  it('on a rejected password, marks credentials stale, mints a fresh link, and parks', async () => {
    vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, 'true');
    vi.stubEnv(PROVIDER_CREDENTIALS_MASTER_KEY_ENV, Buffer.alloc(32, 9).toString('base64'));
    const family = await plannedFamily();
    expect(
      (
        await saveProviderCredentials(db.database, {
          familyId: family.familyId,
          parentUserId: family.parentUserId,
          providerHost: AUTO_HOST,
          username: 'ada',
          password: 'old-pass',
          now: NOW,
        })
      ).ok,
    ).toBe(true);
    const { runner } = returning({
      ...PAID,
      outcome: 'needs_login',
      detail: 'password_rejected',
      confirmationNumber: null,
      amountChargedCents: null,
      passwordRejectionMessage: 'Password must include a number',
      passwordRule: '8 characters and a number',
    });
    await db.database
      .update(schema.users)
      .set({ timezone: 'America/Toronto' })
      .where(eq(schema.users.id, family.parentUserId));
    const notices = noticePrep();
    await runDueSignupPlans(
      db.database,
      { now: NOW },
      { ...deps(runner).deps, prep: notices.prep },
    );
    const row = await offerRow(family.offerId);
    expect(row?.status).toBe('planned');
    expect(row?.planAvailability).toEqual({ kind: 'password_rejected' });
    expect(notices.bodies[0]).toBe('bubble for password_rejected');
    const fresh = /^https:\/\/app\.villagehale\.com\/l\/([0-9A-Za-z]{10})$/.exec(
      notices.bodies[1] ?? '',
    );
    expect(notices.bodies[2]).toBe('second bubble');
    // The fresh card says what it is for: the first choice. The open is two minutes away and
    // the card lives 30, so it never says "opens 7:00 a.m." after 7:00 a.m.
    const looked = await lookupLoginLink(db.database, fresh?.[1] ?? '', NOW);
    expect(looked).toMatchObject({
      ok: true,
      providerHost: AUTO_HOST,
      purpose: {
        kind: 'password_rejected',
        sessionLabel: 'Preschool Swim Sat 9:00',
        opensAt: null,
        card: { title: 'Nouveau lien', description: 'Natation' },
      },
    });
    // The writer wrote the preview from the card's own facts, so it never names a passed open.
    expect(notices.facts[0]?.loginCard).toEqual({
      sessionLabel: 'Preschool Swim Sat 9:00',
      opensAt: null,
    });
    expect(loginPurposeLine(looked.ok ? looked.purpose : null)).toBe(
      'to finish signing up for Preschool Swim Sat 9:00',
    );
  });

  it('runs with saved credentials when there is no cookie session', async () => {
    vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, 'true');
    vi.stubEnv(PROVIDER_ACCOUNT_CREATE_ENABLED_ENV, 'true');
    vi.stubEnv(PROVIDER_CREDENTIALS_MASTER_KEY_ENV, Buffer.alloc(32, 9).toString('base64'));
    const family = await plannedFamily({ session: false });
    expect(
      (
        await saveProviderCredentials(db.database, {
          familyId: family.familyId,
          parentUserId: family.parentUserId,
          providerHost: AUTO_HOST,
          username: 'ada',
          password: 'city-pass',
          now: NOW,
        })
      ).ok,
    ).toBe(true);
    const { runner, inputs } = returning(PAID);
    const result = await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
    expect(result.plans.find((p) => p.offerId === family.offerId)).toMatchObject({
      outcome: 'completed',
    });
    expect(inputs[0]?.credentials).toEqual({ username: 'ada', password: 'city-pass', totp: null });
    expect(inputs[0]?.accountCreate).toBe(true);
    expect(inputs[0]?.providerSession.storageState).toEqual({ cookies: [], origins: [] });
  });

  /**
   * VIL-825. The portal prints the family's card and the run copies it into its answer. The
   * real engine reads it here, so what is walked is what a sweep stores, says and logs. A
   * test number, read by its digits alone, whatever stands between them.
   */
  describe('a card number in the answer (BROWSER_USE_SIGNUP_HARDENING_ENABLED)', () => {
    const CARD = '4111111111111111';
    const PRINTED = 'Visa 4111 1111 1111 1111';
    const holdsCard = (value: unknown) => JSON.stringify(value).replace(/\D/g, '').includes(CARD);
    const ANSWER = {
      outcome: 'options_mismatch',
      detail: 'none',
      choice_index: 0,
      checkout_url: `${AUTO_URL}?pan=${CARD}`,
      cart_total_cents: 9800,
      cart_currency: 'cad',
      hold_minutes: 5,
      saved_card_on_file: true,
      security_code_required: false,
      payment_details_entered: false,
      password_rejection_message: PRINTED,
      password_rule: PRINTED,
      site_choices: [
        { ...CHOICES[0], label: PRINTED, starts_at: PRINTED, billing_note: PRINTED },
        { ...CHOICES[0], id: 'nov-28', label: 'Nov 28' },
      ],
      seats_open: 1,
      fees: null,
    };

    function realEngine(output: Record<string, unknown>) {
      const bodies: unknown[] = [];
      const answers: Record<string, unknown> = {
        'POST /runs': { id: 'run-1', sessionId: 'bu-session-1' },
        'GET /runs/run-1/status': { status: 'completed' },
        'GET /runs/run-1/events': { events: [], nextAfter: null },
        'GET /runs/run-1': { id: 'run-1', sessionId: 'bu-session-1', output },
        'GET /sessions/bu-session-1/cost': { totalCostUsd: '0.090000' },
      };
      const fetchImpl = async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname.replace('/api/v4', '');
        if (typeof init.body === 'string') bodies.push(JSON.parse(init.body));
        const answer = answers[`${init.method} ${path}`];
        if (!answer) throw new Error(`unexpected ${init.method} ${path}`);
        return Response.json(answer);
      };
      const engineDeps = {
        api: browserUseApi({ apiKey: 'test-key', fetch: fetchImpl }),
        seeder: null,
        loadTask: async (skill: string) => `# skill ${skill}`,
        sleep: async () => undefined,
        now: () => NOW,
      };
      const runner = {
        ...returning(PAID).runner,
        run: (value: BrowserUsePlanInput) =>
          runBrowserUsePlanSignup(
            {
              ...value,
              providerSession: { ...value.providerSession, browserUseProfileId: 'profile-1' },
            },
            engineDeps,
          ),
      };
      return { runner, bodies };
    }

    /** Every place a sweep of this answer writes to, hands to a model, sends or logs. */
    async function sweep(output: Record<string, unknown>) {
      const logged: unknown[] = [];
      for (const level of ['log', 'info', 'warn', 'error'] as const) {
        vi.spyOn(console, level).mockImplementation((...args) => {
          logged.push(args);
        });
      }
      const posted = stubOpsSlack();
      const family = await plannedFamily();
      const { runner, bodies: createdRuns } = realEngine(output);
      const { deps: d, notices: told } = deps(runner);
      const notices = noticePrep();
      const { plans } = await runDueSignupPlans(
        db.database,
        { now: NOW },
        { ...d, prep: notices.prep },
      );
      vi.restoreAllMocks();
      const summary = plans.find((plan) => plan.offerId === family.offerId);
      const offer = await offerRow(family.offerId);
      const audit = await db.database
        .select({ after: schema.auditLog.after, before: schema.auditLog.before })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.familyId, family.familyId));
      const choices = siteChoiceSchema.array().parse(offer?.planAvailability?.choices ?? []);
      const readerRequests = [true, false].map((labelsFromPage) =>
        signupMismatchReadUserMessage({
          text: 'Nov 28 please',
          askedStart: null,
          choices,
          labelsFromPage,
        }),
      );
      const writerRequests = notices.facts.flatMap((facts) =>
        [true, false].map((labelsFromPage) =>
          providerNoticeUserMessage({ ...facts, labelsFromPage }, null),
        ),
      );
      return {
        summary,
        choices,
        notices,
        told,
        places: {
          offer,
          audit,
          readerRequests,
          writerRequests,
          createdRuns,
          told,
          bodies: notices.bodies,
          posted,
          logged,
        },
      };
    }

    const holding = (places: Record<string, unknown>) =>
      Object.keys(places).filter((place) => holdsCard(places[place]));

    it('is in no row, request, text or log line of options that do not match', async () => {
      vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', 'true');
      const on = await sweep(ANSWER);
      expect(on.summary).toMatchObject({ outcome: 'options_mismatch', notice: 'sent' });
      expect(on.choices.map(({ id, label }) => ({ id, label }))).toEqual([
        { id: 'nov-21', label: 'Visa [card number]' },
        { id: 'nov-28', label: 'Nov 28' },
      ]);
      expect(on.notices.facts).toHaveLength(1);
      expect(on.places.createdRuns).toHaveLength(1);
      expect(on.places.audit.length).toBeGreaterThan(2);
      expect(holding(on.places)).toEqual([]);

      vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', '');
      const off = await sweep(ANSWER);
      expect(holding(off.places)).toEqual(['offer', 'readerRequests', 'writerRequests']);
    });

    it('is in no row, request, text or log line of a rejected password', async () => {
      const rejected = { ...ANSWER, outcome: 'needs_login', detail: 'password_rejected' };
      vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', 'true');
      const on = await sweep(rejected);
      expect(on.notices.facts[0]?.passwordRejectionMessage).toBe('Visa [card number]');
      expect(holding(on.places)).toEqual([]);

      vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', '');
      const off = await sweep(rejected);
      expect(holding(off.places)).toEqual(['writerRequests']);
    });

    it('is in no row, request, text or log line of a total', async () => {
      const total = {
        ...ANSWER,
        outcome: 'reached_checkout',
        cart_total_cents: Number(CARD),
        site_choices: [],
      };
      vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', 'true');
      const on = await sweep(total);
      expect(on.summary).toMatchObject({ outcome: 'error', detail: 'unreadable_output' });
      expect(holding(on.places)).toEqual([]);

      vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', '');
      expect(holding((await sweep(total)).places)).toContain('audit');
    });
  });
});

describe('a plan is claimed only once registration is open (VIL-704)', () => {
  it('leaves a plan whose open is two minutes ahead unclaimed when the flag is exactly true', async () => {
    vi.stubEnv(REGISTRATION_PLAN_AT_OPEN_ENABLED_ENV, 'true\n');
    const early = await plannedFamily();
    const { runner: earlyRunner } = engineLike(PAID);
    const stillEarly = await runDueSignupPlans(db.database, { now: NOW }, deps(earlyRunner).deps);
    expect(stillEarly.plans.map((plan) => plan.offerId)).toContain(early.offerId);

    vi.stubEnv(REGISTRATION_PLAN_AT_OPEN_ENABLED_ENV, 'true');
    const waiting = await plannedFamily();
    const { runner } = engineLike(PAID);
    const held = await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
    expect(held.plans.find((plan) => plan.offerId === waiting.offerId)).toBeUndefined();
    expect((await offerRow(waiting.offerId))?.status).toBe('planned');
    expect(runner.run.mock.calls.some(([input]) => input.correlationId === waiting.offerId)).toBe(
      false,
    );
    expect((await steps(waiting.offerId)).map((step) => step.step)).not.toContain('plan_started');

    let claimedAtOpen = false;
    for (let i = 0; i < 30; i += 1) {
      const next = await claimDuePlan(db.database, {
        now: OPENS,
        leadMs: 0,
        leaseMs: PLAN_LEASE_MS,
      });
      if (!next || next === 'contended') break;
      if (next.offerId === waiting.offerId) {
        claimedAtOpen = true;
        break;
      }
    }
    expect(claimedAtOpen).toBe(true);
    expect((await offerRow(waiting.offerId))?.status).toBe('submitting');
  });

  it('returns an unstarted claim to planned and does not start it before the open', async () => {
    vi.stubEnv(REGISTRATION_PLAN_AT_OPEN_ENABLED_ENV, 'true');
    const family = await plannedFamily();
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({
        status: 'submitting',
        planResume: { phase: 'signup', runId: null, sessionId: null, browserId: null },
        planLeaseUntil: new Date(NOW.getTime() - 1_000),
      })
      .where(eq(schema.authorizedSignupOffers.id, family.offerId));
    const { runner } = engineLike(PAID);
    const { deps: d, notices } = deps(runner);
    const result = await runDueSignupPlans(db.database, { now: NOW }, d);
    expect(result.plans.find((plan) => plan.offerId === family.offerId)).toBeUndefined();
    const row = await offerRow(family.offerId);
    expect(row?.status).toBe('planned');
    expect(row?.planResume).toBeNull();
    expect(row?.planLeaseUntil).toBeNull();
    expect(runner.run.mock.calls.some(([input]) => input.correlationId === family.offerId)).toBe(
      false,
    );
    expect(notices.some((notice) => notice.offerId === family.offerId)).toBe(false);
    expect((await steps(family.offerId)).map((step) => step.step)).toContain('plan_before_open');
  });

  it('does not clear a newer sweep that already holds the claim', async () => {
    vi.stubEnv(REGISTRATION_PLAN_AT_OPEN_ENABLED_ENV, 'true');
    const opens = new Date(NOW.getTime() + 60_000);
    const family = await plannedFamily({ opensAt: opens });
    const leaseUntil = new Date(opens.getTime() + PLAN_LEASE_MS);
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({
        status: 'submitting',
        planResume: { phase: 'signup', runId: null, sessionId: null, browserId: null },
        planLeaseUntil: leaseUntil,
      })
      .where(eq(schema.authorizedSignupOffers.id, family.offerId));
    const { runner } = engineLike(PAID);
    await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
    const row = await offerRow(family.offerId);
    expect(row?.status).toBe('submitting');
    expect(row?.planLeaseUntil?.toISOString()).toBe(leaseUntil.toISOString());
    expect(row?.planResume).toMatchObject({ phase: 'signup', runId: null });
    expect(runner.run.mock.calls.some(([input]) => input.correlationId === family.offerId)).toBe(
      false,
    );
  });

  it('lets the sweep that holds a claim put that claim back before the open', async () => {
    const family = await plannedFamily();
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({
        status: 'submitting',
        planResume: { phase: 'signup', runId: null, sessionId: null, browserId: null },
        planLeaseUntil: new Date(NOW.getTime() + PLAN_LEASE_MS),
      })
      .where(eq(schema.authorizedSignupOffers.id, family.offerId));
    const released = await releaseUnstartedPlansBeforeOpen(db.database, {
      now: NOW,
      offerId: family.offerId,
    });
    expect(released.map((row) => row.id)).toEqual([family.offerId]);
    expect((await offerRow(family.offerId))?.status).toBe('planned');
  });
});

describe("a co-parent plan cannot use the other parent's city login (VIL-704)", () => {
  const SECRET = 'other-parent-city-secret';

  async function coParentOf(familyId: string) {
    const [user] = await db.database
      .insert(schema.users)
      .values({ email: `co-${familyId}@example.test`, name: 'Co Parent' })
      .returning({ id: schema.users.id });
    if (!user) throw new Error('no co-parent');
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId, userId: user.id, role: 'co_parent' });
    await enrolParent(familyId, user.id);
    return user.id;
  }

  async function givePlanTo(family: { familyId: string; offerId: string }, parentUserId: string) {
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ parentUserId })
      .where(eq(schema.authorizedSignupOffers.id, family.offerId));
    await db.database
      .update(schema.authorizedSignupConsents)
      .set({ parentUserId })
      .where(eq(schema.authorizedSignupConsents.familyId, family.familyId));
  }

  function armCredentials() {
    vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, 'true');
    vi.stubEnv(PROVIDER_CREDENTIALS_MASTER_KEY_ENV, Buffer.alloc(32, 9).toString('base64'));
  }

  it('refuses the other parent password and session', async () => {
    armCredentials();
    const family = await plannedFamily({ session: true });
    const coParentId = await coParentOf(family.familyId);
    expect(
      (
        await saveProviderCredentials(db.database, {
          familyId: family.familyId,
          parentUserId: family.parentUserId,
          providerHost: AUTO_HOST,
          username: 'ada',
          password: SECRET,
          now: NOW,
        })
      ).ok,
    ).toBe(true);
    await givePlanTo(family, coParentId);
    const { runner, inputs } = engineLike(PAID);
    const { deps: d, notices } = deps(runner);
    const result = await runDueSignupPlans(db.database, { now: OPENS }, d);
    expect(result.plans.find((plan) => plan.offerId === family.offerId)).toMatchObject({
      outcome: 'needs_login',
      detail: 'no_provider_session',
    });
    expect(inputs.some((input) => input.correlationId === family.offerId)).toBe(false);
    const spoken = JSON.stringify({ inputs, notices });
    expect(spoken).not.toContain(SECRET);
    const audit = (await steps(family.offerId)).find(
      (step) => step.step === 'plan_city_login_refused',
    );
    expect(audit).toMatchObject({ reason: 'other_parent', refused: 'both' });
    expect(JSON.stringify(audit)).not.toContain(SECRET);

    const own = await plannedFamily({ session: false });
    expect(
      (
        await saveProviderCredentials(db.database, {
          familyId: own.familyId,
          parentUserId: own.parentUserId,
          providerHost: AUTO_HOST,
          username: 'ada',
          password: 'own-city-pass',
          now: NOW,
        })
      ).ok,
    ).toBe(true);
    const owned = engineLike(PAID);
    const ran = await runDueSignupPlans(db.database, { now: OPENS }, deps(owned.runner).deps);
    expect(ran.plans.find((plan) => plan.offerId === own.offerId)?.outcome).toBe('completed');
    expect(owned.inputs.find((input) => input.correlationId === own.offerId)?.credentials).toEqual({
      username: 'ada',
      password: 'own-city-pass',
      totp: null,
    });
  });

  it('refuses the other parent session when it is all there is, and says which', async () => {
    const family = await plannedFamily({ session: true });
    const coParentId = await coParentOf(family.familyId);
    await givePlanTo(family, coParentId);
    const { runner, inputs } = engineLike(PAID);
    const result = await runDueSignupPlans(db.database, { now: OPENS }, deps(runner).deps);
    expect(result.plans.find((plan) => plan.offerId === family.offerId)).toMatchObject({
      outcome: 'needs_login',
      detail: 'no_provider_session',
    });
    expect(inputs.some((input) => input.correlationId === family.offerId)).toBe(false);
    expect(
      (await steps(family.offerId)).find((step) => step.step === 'plan_city_login_refused'),
    ).toMatchObject({ reason: 'other_parent', refused: 'session' });

    const none = await plannedFamily({ session: false });
    await runDueSignupPlans(db.database, { now: OPENS }, deps(engineLike(PAID).runner).deps);
    const told = (await steps(none.offerId)).map((step) => step.step);
    expect(told).toContain('plan_finished');
    expect(told).not.toContain('plan_city_login_refused');
  });
});

// VIL-825. The first run works in the parent's signed-in account, which may hold a saved card.
// With BROWSER_USE_SIGNUP_HARDENING_ENABLED exactly true, a first run nobody read, or one that
// says it entered payment details, is a charge of unknown amount with its own #ops page. Every
// test runs the unhardened arm too: it is main, nothing charged and no such page.
describe('a first run that may have paid (BROWSER_USE_SIGNUP_HARDENING_ENABLED)', () => {
  const HARDENING = 'BROWSER_USE_SIGNUP_HARDENING_ENABLED';
  const LIVE_VIEW = 'https://live.browser-use.com/s/fixture-live-view-token';
  const PLAN_SKILL = '# skill browser-use-plan-signup';
  const REVIEW_SKILL = '# skill browser-use-checkout-review';
  const PAYMENT_SKILL = '# skill browser-use-saved-card-payment';
  const CDP_URL = 'wss://cdp.browser-use.test/fixture-cdp-token';
  const page = (site: string, offerId: string) => `Hale: ops page. site ${site}. ref ${offerId}.`;
  const runUnread = (offerId: string) => page('registration_run_unread', offerId);

  const CART_READ = {
    provider_course_id: 'c-1',
    session_label: 'Preschool Swim',
    session_date: '2027-01-09',
    session_time: null,
    participant_first_name: 'Ada',
    line_count: 1,
    quantity: 1,
  };
  const AT_CHECKOUT = {
    outcome: 'reached_checkout',
    detail: 'none',
    choice_index: 0,
    checkout_url: `https://${AUTO_HOST}/Checkout`,
    cart_total_cents: 9800,
    cart_currency: 'cad',
    hold_minutes: 5,
    saved_card_on_file: true,
    security_code_required: false,
    payment_details_entered: false,
    cart_read: CART_READ,
  };
  const PAYMENT_ENTERED = {
    ...AT_CHECKOUT,
    outcome: 'needs_human',
    choice_index: null,
    cart_total_cents: null,
    payment_details_entered: true,
  };
  const REVIEWED = {
    outcome: 'ready_to_place',
    detail: 'none',
    total_cents: 9800,
    currency: 'cad',
    tax_cents: 0,
    fees_cents: 0,
    saved_card_selected: true,
    order_placed: false,
    cart_read: CART_READ,
  };
  const PAID_ANSWER = {
    outcome: 'paid',
    detail: 'none',
    confirmation_number: 'R-55120',
    amount_charged_cents: 9800,
  };

  beforeEach(async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    vi.stubEnv(BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV, 'true');
  });

  /**
   * The real plan engine on a fake Browser Use: each run answers as the skill it was created
   * with. No request leaves the process. `created` is every run's skill, in order.
   */
  function realEngine(answers: {
    first: Record<string, unknown>;
    /**
     * The review's run fails; the first run's answer is lost in transit; or its create is, is
     * answered 503, or is refused.
     */
    breaks?:
      | 'review_fails'
      | 'first_read_drops'
      | 'create_drops'
      | 'create_5xx'
      | 'create_refused'
      | 'create_unprocessable'
      | 'solver_off';
    /** Lands while the first run is going. */
    midRun?: () => Promise<unknown>;
    /** The payment run's answer, when not a confirmed payment of the cart total. */
    payment?: Record<string, unknown>;
    /** The tabs code sees when it attaches to the browser. Undefined: the registration page. */
    tabs?: string[];
    /** A later sweep reading a review that already started. */
    confirmation?:
      | { kind: 'confirmed'; number: string }
      | { kind: 'not_on_confirmation_page' }
      | { kind: 'unreadable' };
  }) {
    const created: string[] = [];
    const stopped: string[] = [];
    let landed = false;
    const fetchImpl = async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname.replace('/api/v4', '');
      if (init.method === 'POST' && path === '/runs') {
        created.push(String(JSON.parse(String(init.body)).task).split('\n')[0] ?? '');
        if (answers.breaks === 'create_drops') throw new TypeError('fetch failed');
        if (answers.breaks === 'create_5xx') return new Response('', { status: 503 });
        if (answers.breaks === 'create_refused') return new Response('', { status: 402 });
        if (answers.breaks === 'create_unprocessable') return new Response('', { status: 422 });
        return Response.json({ id: `run-${created.length}`, sessionId: 'bu-session-1' });
      }
      const index = /^\/runs\/run-(\d+)/.exec(path)?.[1];
      const skill = index ? created[Number(index) - 1] : undefined;
      if (skill && path.endsWith('/status')) {
        if (!landed) {
          landed = true;
          await answers.midRun?.();
        }
        const failed = skill === REVIEW_SKILL && answers.breaks === 'review_fails';
        return Response.json({ status: failed ? 'failed' : 'completed' });
      }
      if (skill && path.endsWith('/events')) {
        const data = { live_view_url: LIVE_VIEW, browser_session_id: 'browser-1' };
        return Response.json({ events: [{ id: 1, type: 'browser.ready', data }], nextAfter: null });
      }
      if (skill && path.endsWith('/cancel')) {
        return Response.json({ id: `run-${index}`, status: 'cancelled' });
      }
      if (skill === PLAN_SKILL && answers.breaks === 'first_read_drops') {
        throw new TypeError('fetch failed');
      }
      if (skill) {
        return Response.json({
          id: `run-${index}`,
          status: 'completed',
          sessionId: 'bu-session-1',
          output:
            skill === PLAN_SKILL
              ? answers.first
              : skill === REVIEW_SKILL
                ? REVIEWED
                : (answers.payment ?? PAID_ANSWER),
          error: null,
          totalCostUsd: '0.0400',
        });
      }
      if (path === '/sessions/bu-session-1/cost') {
        return Response.json({ sessionId: 'bu-session-1', totalCostUsd: '0.060000' });
      }
      if (path.startsWith('/browsers/')) {
        if (init.method === 'PATCH') stopped.push(path);
        return Response.json({ solveCaptchas: answers.breaks !== 'solver_off', cdpUrl: CDP_URL });
      }
      if (answers.confirmation && path === '/runs/run-1') {
        return Response.json({
          id: 'run-1',
          status: 'failed',
          sessionId: 'bu-session-1',
          output: null,
          error: 'browser dropped',
          totalCostUsd: '0.0100',
        });
      }
      if (
        answers.confirmation &&
        init.method === 'POST' &&
        path === '/sessions/bu-session-1/queue'
      ) {
        if (answers.confirmation.kind === 'unreadable') return new Response('{}', { status: 404 });
        return Response.json({
          id: 7,
          sessionId: 'bu-session-1',
          runId: 'confirm-1',
          mode: 'queue',
          status: 'consumed',
          text: '(redacted)',
          createdAt: NOW.toISOString(),
        });
      }
      if (answers.confirmation && path === '/sessions/bu-session-1/queue/7') {
        return Response.json({
          id: 7,
          sessionId: 'bu-session-1',
          runId: 'confirm-1',
          mode: 'queue',
          status: 'consumed',
        });
      }
      if (
        answers.confirmation &&
        init.method === 'PATCH' &&
        path === '/sessions/bu-session-1/cost-cap'
      ) {
        return Response.json({ sessionId: 'bu-session-1', maxCostUsd: '0.5' });
      }
      if (answers.confirmation && path === '/runs/confirm-1/status') {
        return Response.json({ status: 'completed' });
      }
      if (answers.confirmation && path.startsWith('/runs/confirm-1/events')) {
        return Response.json({
          events: [
            { id: 9, type: 'browser.reattached', data: { browser_session_id: 'browser-1' } },
          ],
          nextAfter: null,
        });
      }
      if (answers.confirmation && path === '/runs/confirm-1') {
        const output =
          answers.confirmation.kind === 'confirmed'
            ? { on_confirmation_page: true, confirmation_number: answers.confirmation.number }
            : { on_confirmation_page: false, confirmation_number: null };
        return Response.json({
          id: 'confirm-1',
          status: 'completed',
          sessionId: 'bu-session-1',
          output,
          error: null,
          totalCostUsd: '0.0029',
        });
      }
      throw new Error(`unexpected ${init.method} ${path}`);
    };
    const engine: BrowserUseEngineDeps = {
      api: browserUseApi({ apiKey: 'test-key', fetch: fetchImpl as never }),
      seeder: null,
      loadTask: async (skill) => `# skill ${skill}`,
      sleep: async () => undefined,
      now: () => NOW,
      connect: async () =>
        ({
          contexts: () => [
            {
              pages: () => (answers.tabs ?? [AUTO_URL]).map((address) => ({ url: () => address })),
            },
          ],
          close: async () => undefined,
        }) as never,
    };
    const runner: PlanSignupRunner = {
      run: (input) => runBrowserUsePlanSignup(input, engine),
      release: (resume) => releasePlanRun(resume, engine),
      settlePayment: async () => {
        throw new Error('no payment under way');
      },
    };
    return { runner, created, stopped };
  }

  type Family = Awaited<ReturnType<typeof plannedFamily>>;

  /** A due plan bound to the terms Hale read, on a saved login that has its browser profile. */
  async function boundFamily(): Promise<Family> {
    const family = await plannedFamily();
    await bindTerms(family);
    const [session] = await db.database
      .select({
        id: schema.providerSignupSessions.id,
        parentUserId: schema.providerSignupSessions.parentUserId,
        capturedAt: schema.providerSignupSessions.capturedAt,
      })
      .from(schema.providerSignupSessions)
      .where(eq(schema.providerSignupSessions.familyId, family.familyId));
    await recordBrowserUseProfile(db.database, {
      sessionRowId: session?.id as string,
      profileId: 'profile-seeded',
      parentUserId: session?.parentUserId as string,
      capturedAt: session?.capturedAt as Date,
    });
    return family;
  }

  /** The same parent's next yes, on the same class for the same child, bound the same way. */
  async function nextYes(family: Family): Promise<Family> {
    const first = await offerRow(family.offerId);
    const offer = await recordSignupOffer(db.database, {
      familyId: family.familyId,
      childId: first?.childId as string,
      parentUserId: family.parentUserId,
      activityKey: 'swim-preschool',
      registrationUrl: AUTO_URL,
      sessions: SESSIONS,
      approvedPriceCents: null,
      now: NOW,
    });
    if (!offer.ok) throw new Error(offer.reason);
    messageSeq += 1;
    expect(
      await approveSignupPlan(db.database, {
        offerId: offer.id,
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        messageId: `msg-plan-${messageSeq}`,
        choiceIds: ['sat-0900', 'sun-1000'],
        maxPriceCents: 10000,
        opensAt: OPENS,
        waiverAccepted: true,
        now: new Date(NOW.getTime() - 60 * MIN),
      }),
    ).toEqual({ ok: true });
    const next = { ...family, offerId: offer.id };
    await bindTerms(next);
    return next;
  }

  const mayHaveCharged = async (family: Family) => {
    const first = await offerRow(family.offerId);
    return priorChargeUnknown(db.database, {
      familyId: family.familyId,
      childId: first?.childId as string,
      activityKey: 'swim-preschool',
    });
  };
  const finished = async (offerId: string) => (await steps(offerId)).at(-1);
  const summaryOf = (result: Awaited<ReturnType<typeof runDueSignupPlans>>, offerId: string) =>
    result.plans.find((p) => p.offerId === offerId);

  it('a run that says it entered payment details: unknown with a payment row, each family paged once, and the next yes on that class is held unpaid', async () => {
    const arm = async (flag: string) => {
      vi.stubEnv(HARDENING, flag);
      const posted = stubOpsSlack();
      const family = await boundFamily();
      const other = await boundFamily();
      const { deps: d, notices } = deps(realEngine({ first: PAYMENT_ENTERED }).runner);
      const first = await runDueSignupPlans(db.database, { now: NOW }, d);
      const paged = [...posted].sort();
      const next = await nextYes(family);
      const second = realEngine({ first: AT_CHECKOUT });
      const after = await runDueSignupPlans(db.database, { now: NOW }, deps(second.runner).deps);
      return { family, other, notices, first, paged, next, second, after };
    };
    const ENDING = { outcome: 'error', detail: 'payment_boundary' };

    const off = await arm('');
    expect(summaryOf(off.first, off.family.offerId)).toEqual({
      offerId: off.family.offerId,
      ...ENDING,
      notice: 'sent',
    });
    expect(off.notices.find((n) => n.offerId === off.family.offerId)).toMatchObject({
      ...ENDING,
      charged: 'nothing',
    });
    expect(await finished(off.family.offerId)).toMatchObject({ ...ENDING, charged: 'nothing' });
    expect((await steps(off.family.offerId)).map((s) => s.step)).not.toContain('plan_payment');
    expect(off.paged).toEqual([]);
    expect(await mayHaveCharged(off.family)).toBe(false);
    // Nothing holds the next yes, and without the hardening flag no card pays (VIL-871).
    expect(summaryOf(off.after, off.next.offerId)).toMatchObject({
      outcome: 'needs_human',
      detail: 'payment_off',
    });
    expect(off.second.created).toEqual([PLAN_SKILL]);

    const on = await arm('true');
    // Only what was charged and the page differ from main.
    expect(summaryOf(on.first, on.family.offerId)).toEqual({
      offerId: on.family.offerId,
      ...ENDING,
      notice: 'sent',
    });
    expect(on.notices.find((n) => n.offerId === on.family.offerId)).toMatchObject({
      ...ENDING,
      charged: 'unknown',
      amountChargedCents: null,
      liveViewUrl: null,
    });
    expect(await finished(on.family.offerId)).toMatchObject({ ...ENDING, charged: 'unknown' });
    expect((await steps(on.family.offerId)).filter((s) => s.step === 'plan_payment')).toEqual([
      {
        step: 'plan_payment',
        ...ENDING,
        amountChargedCents: null,
        confirmed: false,
        host: AUTO_HOST,
      },
    ]);
    // Two families in the same hour: each one's possible charge is its own page, once.
    expect(on.paged).toEqual([runUnread(on.family.offerId), runUnread(on.other.offerId)].sort());
    expect(
      await pageOps(db.database, {
        site: 'registration_run_unread',
        facts: {},
        ref: on.family.offerId,
      }),
    ).toBe('already_paged');
    expect(await mayHaveCharged(on.family)).toBe(true);
    expect(summaryOf(on.after, on.next.offerId)).toEqual({
      offerId: on.next.offerId,
      outcome: 'needs_human',
      detail: 'prior_charge_unknown',
      notice: 'sent',
    });
    expect(on.second.created).toEqual([PLAN_SKILL]);
    expect((await steps(on.next.offerId)).map((s) => s.step)).not.toContain('plan_payment');
  });

  // A browser that says its solver is off is not let go on. A 422 on create is an API error.
  it.each<['solver_off' | 'create_unprocessable', string, string[], string]>([
    ['solver_off', '', ['registration_captcha_solver'], 'captcha_solver'],
    [
      'solver_off',
      'true',
      ['registration_run_unread', 'registration_captcha_solver'],
      'captcha_solver',
    ],
    ['create_unprocessable', '', [], 'api_error'],
    ['create_unprocessable', 'true', [], 'api_error'],
  ])(
    '%s, hardened %j: one run at most, the parent told, #ops paged',
    async (breaks, flag, sites, detail) => {
      vi.stubEnv(HARDENING, flag);
      const posted = stubOpsSlack();
      const family = await boundFamily();
      const engine = realEngine({ first: AT_CHECKOUT, breaks });
      const { deps: d, notices } = deps(engine.runner);
      const result = await runDueSignupPlans(db.database, { now: NOW }, d);
      expect(summaryOf(result, family.offerId)).toEqual({
        offerId: family.offerId,
        outcome: 'error',
        detail,
        notice: 'sent',
      });
      expect(engine.created).toEqual([PLAN_SKILL]);
      expect(notices.map((n) => n.liveViewUrl)).toEqual([null]);
      expect(posted).toEqual(sites.map((site) => page(site, family.offerId)));
      await runDueSignupPlans(db.database, { now: new Date(NOW.getTime() + 5 * MIN) }, d);
      expect(engine.created).toEqual([PLAN_SKILL]);
    },
  );

  it('a payment with no confirmation: unknown with its cents, paged once, and the next yes on that class pays nothing', async () => {
    const arm = async (flag: string) => {
      vi.stubEnv(HARDENING, flag);
      const posted = stubOpsSlack();
      const family = await boundFamily();
      const unconfirmed = { ...PAID_ANSWER, confirmation_number: null };
      const first = realEngine({ first: AT_CHECKOUT, payment: unconfirmed });
      await runDueSignupPlans(db.database, { now: NOW }, deps(first.runner).deps);
      const paged = [...posted];
      const next = await nextYes(family);
      const second = realEngine({ first: AT_CHECKOUT });
      const after = await runDueSignupPlans(db.database, { now: NOW }, deps(second.runner).deps);
      return { family, paged, next, second, after };
    };
    const ENDING = { outcome: 'needs_human', detail: 'unconfirmed', amountChargedCents: 9800 };

    // Without the hardening flag no card pays (VIL-871), so no payment is left unconfirmed.
    const off = await arm('');
    expect(await finished(off.family.offerId)).toMatchObject({
      outcome: 'needs_human',
      detail: 'payment_off',
    });
    expect(off.paged).toEqual([]);
    expect(await mayHaveCharged(off.family)).toBe(false);
    expect(summaryOf(off.after, off.next.offerId)).toMatchObject({
      outcome: 'needs_human',
      detail: 'payment_off',
    });
    expect(off.second.created).toEqual([PLAN_SKILL]);

    const on = await arm('true');
    expect(await finished(on.family.offerId)).toMatchObject({ ...ENDING, charged: 'unknown' });
    expect(on.paged).toEqual([page('registration_payment_unverified', on.family.offerId)]);
    expect(await mayHaveCharged(on.family)).toBe(true);
    expect(summaryOf(on.after, on.next.offerId)).toEqual({
      offerId: on.next.offerId,
      outcome: 'needs_human',
      detail: 'prior_charge_unknown',
      notice: 'sent',
    });
    expect(on.second.created).toEqual([PLAN_SKILL]);
    expect((await steps(on.next.offerId)).map((s) => s.step)).not.toContain('plan_payment');
  });

  // The offer leaves `submitting` before the parent's text, and `plan_finished` is written
  // after it. A sweep that dies in between leaves a run's id on a handed-back plan and no row
  // saying what that run did.
  const PAYS = [PLAN_SKILL, REVIEW_SKILL, PAYMENT_SKILL];
  const SOLD_OUT_FIRST = {
    ...AT_CHECKOUT,
    outcome: 'sold_out',
    choice_index: null,
    cart_total_cents: null,
  };
  /** A plan ends, its sweep dying before the last row or not, and the next yes is swept. */
  const thenTheNextYes = async (
    flag: string,
    first: Record<string, unknown>,
    dies: boolean,
    reached = true,
    breaks?: 'create_drops' | 'create_5xx' | 'create_refused',
  ) => {
    vi.stubEnv(HARDENING, flag);
    stubOpsSlack();
    const family = await boundFamily();
    const { deps: d } = deps(realEngine({ first, ...(breaks ? { breaks } : {}) }).runner);
    // Past the opening window, a plan no sweep had started ends before any run is created.
    const sweepAt = reached ? NOW : new Date(OPENS.getTime() + PLAN_MAX_LATE_MS + MIN);
    const died = (): never => {
      throw new Error('the sweep died');
    };
    const sweep = runDueSignupPlans(
      db.database,
      { now: sweepAt },
      dies ? { ...d, notifyParent: died } : d,
    );
    if (dies) await expect(sweep).rejects.toThrow('the sweep died');
    else await sweep;
    const left = await offerRow(family.offerId);
    expect(left).toMatchObject({
      status: 'handed_back',
      planResume: { runId: reached && !breaks ? 'run-1' : null },
    });
    const rows = (await steps(family.offerId)).map((s) => s.step);
    expect(rows.includes('plan_finished')).toBe(!dies);
    const next = await nextYes(family);
    const second = realEngine({ first: AT_CHECKOUT });
    const after = await runDueSignupPlans(db.database, { now: NOW }, deps(second.runner).deps);
    return { summary: summaryOf(after, next.offerId), created: second.created };
  };

  it('a sweep that dies after handing the plan back, before its last row: the next yes on that class is held unpaid; off, it pays', async () => {
    // Off, nothing holds the next yes, and without the hardening flag no card pays (VIL-871).
    const off = await thenTheNextYes('', PAYMENT_ENTERED, true);
    expect(off.summary).toMatchObject({ outcome: 'needs_human', detail: 'payment_off' });
    expect(off.created).toEqual([PLAN_SKILL]);

    const on = await thenTheNextYes('true', PAYMENT_ENTERED, true);
    expect(on.summary).toMatchObject({ outcome: 'needs_human', detail: 'prior_charge_unknown' });
    expect(on.created).toEqual([PLAN_SKILL]);

    // A run that was read, ended with its row and charged nothing holds no one.
    const read = await thenTheNextYes('true', SOLD_OUT_FIRST, false);
    expect(read.summary).toMatchObject({ outcome: 'completed' });
    expect(read.created).toEqual(PAYS);

    // Nor does a plan whose sweep died before any run was created: it holds no run's id.
    const unstarted = await thenTheNextYes('true', PAYMENT_ENTERED, true, false);
    expect(unstarted.summary).toMatchObject({ outcome: 'completed' });
    expect(unstarted.created).toEqual(PAYS);
  });

  it('a run that was read and ended before anyone wrote it down holds the next yes too', async () => {
    const next = await thenTheNextYes('true', SOLD_OUT_FIRST, true);
    expect(next.created).toEqual([PLAN_SKILL]);
    expect(next.summary).toMatchObject({ detail: 'prior_charge_unknown' });
  });

  it("another plan's last row does not finish this one", async () => {
    vi.stubEnv(HARDENING, 'true');
    stubOpsSlack();
    const family = await boundFamily();
    const ended = realEngine({ first: SOLD_OUT_FIRST });
    await runDueSignupPlans(db.database, { now: NOW }, deps(ended.runner).deps);
    const second = await nextYes(family);
    const died = (): never => {
      throw new Error('the sweep died');
    };
    const { deps: d } = deps(realEngine({ first: PAYMENT_ENTERED }).runner);
    await expect(
      runDueSignupPlans(db.database, { now: NOW }, { ...d, notifyParent: died }),
    ).rejects.toThrow('the sweep died');
    expect((await steps(second.offerId)).map((s) => s.step)).not.toContain('plan_finished');
    const third = await nextYes(family);
    const engine = realEngine({ first: AT_CHECKOUT });
    const after = await runDueSignupPlans(db.database, { now: NOW }, deps(engine.runner).deps);
    expect(summaryOf(after, third.offerId)).toMatchObject({ detail: 'prior_charge_unknown' });
    expect(engine.created).toEqual([PLAN_SKILL]);
  });

  // A create that got no answer may have made a run whose id never came back. One that Browser
  // Use refused made none.
  it.each<['create_drops' | 'create_5xx' | 'create_refused', string, boolean]>([
    ['create_drops', 'true', true],
    ['create_5xx', 'true', true],
    ['create_refused', 'true', false],
    ['create_drops', '', false],
    ['create_5xx', '', false],
  ])('the same death after %s, hardened %j: held %s', async (breaks, flag, heldUnpaid) => {
    const next = await thenTheNextYes(flag, PAYMENT_ENTERED, true, true, breaks);
    // Off, the next yes is not held, and no card pays without the hardening flag (VIL-871).
    const paysAt = flag === 'true' ? PAYS : [PLAN_SKILL];
    expect(next.created).toEqual(heldUnpaid ? [PLAN_SKILL] : paysAt);
    expect(next.summary).toMatchObject({
      detail: heldUnpaid ? 'prior_charge_unknown' : flag === 'true' ? 'none' : 'payment_off',
    });
  });

  it('a review nobody read keeps the review page: a review ran', async () => {
    vi.stubEnv(HARDENING, 'true');
    const posted = stubOpsSlack();
    const family = await boundFamily();
    const engine = realEngine({ first: AT_CHECKOUT, breaks: 'review_fails' });
    const { deps: d, notices } = deps(engine.runner);
    await runDueSignupPlans(db.database, { now: NOW }, d);
    expect(engine.created).toEqual([PLAN_SKILL, REVIEW_SKILL]);
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      detail: 'run_failed',
      charged: 'unknown',
    });
    expect(posted).toEqual([page('registration_review_unread', family.offerId)]);
  });

  // The engine rethrows what is not a Browser Use answer. The sweep is where a throw is
  // recorded, so this is the real engine behind the real sweep.
  it.each<[string, 'first_read_drops' | 'create_drops', string[]]>([
    ['reading the first run fails in transit', 'first_read_drops', [PLAN_SKILL]],
    ['the create is lost in transit, so a run may exist with no id', 'create_drops', [PLAN_SKILL]],
  ])(
    'the real engine throws because %s: unknown and paged; off, nothing',
    async (_name, breaks, posts) => {
      const arm = async (flag: string) => {
        vi.stubEnv(HARDENING, flag);
        const posted = stubOpsSlack();
        const family = await boundFamily();
        const engine = realEngine({ first: AT_CHECKOUT, breaks });
        const { deps: d, notices } = deps(engine.runner);
        await runDueSignupPlans(db.database, { now: NOW }, d);
        expect(engine.created).toEqual(posts);
        return { family, posted, told: notices.find((n) => n.offerId === family.offerId) };
      };

      const payments = async (family: Family) =>
        (await steps(family.offerId)).filter((s) => s.step === 'plan_payment');

      const off = await arm('');
      expect(off.told).toMatchObject({ detail: 'engine_threw', charged: 'nothing' });
      expect(await finished(off.family.offerId)).toMatchObject({ charged: 'nothing' });
      expect(await payments(off.family)).toEqual([]);
      expect(off.posted).toEqual([]);
      expect(await mayHaveCharged(off.family)).toBe(false);

      const on = await arm('true');
      expect(on.told).toMatchObject({ detail: 'engine_threw', charged: 'unknown' });
      expect(await finished(on.family.offerId)).toMatchObject({ charged: 'unknown' });
      // The engine cannot write the row for its own throw: the sweep that records it does.
      expect(await payments(on.family)).toEqual([
        {
          step: 'plan_payment',
          outcome: 'error',
          detail: 'engine_threw',
          amountChargedCents: null,
          confirmed: false,
          host: AUTO_HOST,
        },
      ]);
      expect(on.posted).toEqual([runUnread(on.family.offerId)]);
      expect(await mayHaveCharged(on.family)).toBe(true);
    },
  );

  const consentGone = (family: Family) =>
    db.database
      .delete(schema.authorizedSignupConsents)
      .where(eq(schema.authorizedSignupConsents.familyId, family.familyId));
  const optedOut = (family: Family) =>
    db.database
      .update(schema.parentChannels)
      .set({ revokedAt: at(5) })
      .where(eq(schema.parentChannels.userId, family.parentUserId));

  // An earlier sweep left the run going; this one ends the plan before the engine, so the run
  // is cancelled with its answer unread.
  it.each<
    [string, (family: Family) => Promise<unknown>, Date, Record<string, string>, string[], string]
  >([
    [
      'the opening window passed',
      async () => undefined,
      new Date(OPENS.getTime() + PLAN_MAX_LATE_MS + MIN),
      { outcome: 'not_open', detail: 'open_window_passed', notice: 'sent' },
      [],
      'open_window_passed',
    ],
    [
      'no approval can be read',
      async () => vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true'),
      at(11),
      { outcome: 'needs_human', detail: 'terms_unreadable', notice: 'sent' },
      ['registration_terms_unreadable'],
      // The words for terms_unreadable say that nothing was charged.
      'unconfirmed',
    ],
    [
      'the consent is gone',
      consentGone,
      at(11),
      { outcome: 'needs_human', detail: 'consent_missing', notice: 'sent' },
      [],
      'consent_missing',
    ],
    [
      'the parent opted out',
      optedOut,
      at(11),
      { outcome: 'cancelled', detail: 'authorization_lapsed', notice: 'withheld' },
      [],
      'authorization_lapsed',
    ],
  ])(
    'a queued run let go unread because %s: unknown and paged; off, nothing',
    async (_name, between, sweepAt, ending, mainPages, hardenedDetail) => {
      const arm = async (flag: string) => {
        vi.stubEnv(HARDENING, flag);
        vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
        const posted = stubOpsSlack();
        const family = await plannedFamily();
        const { runner } = queueing(family.offerId, 99);
        const { deps: d, notices } = deps(runner);
        await runDueSignupPlans(db.database, { now: NOW }, d);
        expect((await offerRow(family.offerId))?.status).toBe('submitting');
        await between(family);
        const result = await runDueSignupPlans(db.database, { now: sweepAt }, d);
        const told = notices.filter((n) => n.offerId === family.offerId);
        return { family, posted, told, runner, summary: summaryOf(result, family.offerId) };
      };
      const texts = ending.notice === 'sent' ? 1 : 0;

      const off = await arm('');
      expect(off.summary).toEqual({ offerId: off.family.offerId, ...ending });
      expect(off.runner.release).toHaveBeenCalledWith({ ...QUEUED, browserId: 'browser-queue' });
      expect(await finished(off.family.offerId)).toMatchObject({
        step: 'plan_finished',
        detail: ending.detail,
        charged: 'nothing',
      });
      expect(off.told.map((n) => n.charged)).toEqual(Array(texts).fill('nothing'));
      expect(off.posted).toEqual(mainPages.map((site) => page(site, off.family.offerId)));
      expect(await mayHaveCharged(off.family)).toBe(false);

      const on = await arm('true');
      // Who is texted is main's. What was charged and the page differ, and a detail whose words
      // say that nothing was charged.
      const hardened = { ...ending, detail: hardenedDetail };
      expect(on.summary).toEqual({ offerId: on.family.offerId, ...hardened });
      expect(on.runner.release).toHaveBeenCalledWith({ ...QUEUED, browserId: 'browser-queue' });
      expect(await finished(on.family.offerId)).toMatchObject({
        step: 'plan_finished',
        detail: hardenedDetail,
        charged: 'unknown',
      });
      expect(on.told.map((n) => [n.detail, n.charged])).toEqual(
        Array(texts).fill([hardenedDetail, 'unknown']),
      );
      expect(on.posted).toEqual([
        ...mainPages.map((site) => page(site, on.family.offerId)),
        runUnread(on.family.offerId),
      ]);
      expect(await mayHaveCharged(on.family)).toBe(true);
    },
  );

  const takeBack = (family: Family) =>
    cancelSignupPlan(db.database, {
      offerId: family.offerId,
      familyId: family.familyId,
      actor: family.parentUserId,
      now: NOW,
    });
  const opsStop = () => requestStopForRunningPlans(db.database, { now: NOW });
  const takeBackPage = (offerId: string) =>
    `Hale: ops page. site registration_takeback_unverified. notice sent. ref ${offerId}.`;

  // A take-back (VIL-756) and an ops stop each have their own page for a run they cannot vouch
  // for. Lit together with this flag, a plan is still paged once: the run's own page when the
  // engine says the charge is unknown, theirs when they are the ones that let the run go.
  describe('with a take-back or an ops stop on the same plan, one page', () => {
    beforeEach(() => {
      vi.stubEnv(HARDENING, 'true');
      vi.stubEnv(REGISTRATION_TAKE_BACK_UNVERIFIED_ENABLED_ENV, 'true');
    });

    it.each<[string, (family: Family) => Promise<unknown>]>([
      ['a take-back', takeBack],
      ['an ops stop', opsStop],
    ])('%s while the run that entered payment details is going', async (_name, lands) => {
      const posted = stubOpsSlack();
      const family = await boundFamily();
      const engine = realEngine({ first: PAYMENT_ENTERED, midRun: () => lands(family) });
      const { deps: d, notices } = deps(engine.runner);
      const result = await runDueSignupPlans(db.database, { now: NOW }, d);
      expect(summaryOf(result, family.offerId)).toEqual({
        offerId: family.offerId,
        outcome: 'error',
        detail: 'payment_boundary',
        notice: 'sent',
      });
      expect(notices.map((n) => [n.offerId, n.charged])).toEqual([[family.offerId, 'unknown']]);
      expect(await finished(family.offerId)).toMatchObject({ charged: 'unknown' });
      expect(posted).toEqual([runUnread(family.offerId)]);
    });

    it.each<[string, (family: Family) => Promise<unknown>, (offerId: string) => string]>([
      ['a take-back', takeBack, takeBackPage],
      ['an ops stop', opsStop, (offerId) => page('registration_stop_unverified', offerId)],
    ])('%s between sweeps, on a queued run', async (_name, lands, theirPage) => {
      const posted = stubOpsSlack();
      const family = await plannedFamily();
      const { runner } = queueing(family.offerId, 99);
      const { deps: d, notices } = deps(runner);
      await runDueSignupPlans(db.database, { now: NOW }, d);
      await lands(family);
      const result = await runDueSignupPlans(db.database, { now: at(11) }, d);
      expect(summaryOf(result, family.offerId)).toEqual({
        offerId: family.offerId,
        outcome: 'needs_human',
        detail: 'unconfirmed',
        notice: 'sent',
      });
      expect(notices.map((n) => [n.offerId, n.charged])).toEqual([[family.offerId, 'unknown']]);
      expect(posted).toEqual([theirPage(family.offerId)]);
    });
  });

  // A sweep that died after its claim may have created a run whose id it never stored. Nobody
  // can read or cancel that run, so a plan ended before the engine cannot vouch for it.
  const claimedWithNoRunId = (family: Family) =>
    db.database
      .update(schema.authorizedSignupOffers)
      .set({
        status: 'submitting',
        planResume: { phase: 'signup', runId: null, sessionId: null, browserId: null },
        planLeaseUntil: null,
      })
      .where(eq(schema.authorizedSignupOffers.id, family.offerId));

  it('a claim whose run id was never stored, ended before the engine: unknown and paged; off, nothing', async () => {
    const arm = async (flag: string, claimed: boolean) => {
      vi.stubEnv(HARDENING, flag);
      const posted = stubOpsSlack();
      const family = await plannedFamily();
      if (claimed) await claimedWithNoRunId(family);
      await consentGone(family);
      const { runner } = engineLike(PAID);
      const { deps: d, notices } = deps(runner);
      const result = await runDueSignupPlans(db.database, { now: NOW }, d);
      expect(summaryOf(result, family.offerId)).toMatchObject({ detail: 'consent_missing' });
      expect(runner.run).not.toHaveBeenCalled();
      expect(runner.release).not.toHaveBeenCalled();
      return { family, posted, told: notices.find((n) => n.offerId === family.offerId) };
    };

    const off = await arm('', true);
    expect(off.told).toMatchObject({ detail: 'consent_missing', charged: 'nothing' });
    expect(off.posted).toEqual([]);

    const on = await arm('true', true);
    expect(on.told).toMatchObject({ detail: 'consent_missing', charged: 'unknown' });
    expect(on.posted).toEqual([runUnread(on.family.offerId)]);
    expect(await mayHaveCharged(on.family)).toBe(true);

    // A plan no sweep had claimed has no run: the same ending charged nothing.
    const fresh = await arm('true', false);
    expect(fresh.told).toMatchObject({ detail: 'consent_missing', charged: 'nothing' });
    expect(fresh.posted).toEqual([]);
    expect(await mayHaveCharged(fresh.family)).toBe(false);
  });

  // An ops stop ends silently a plan that proves it left nothing at the provider. A claim
  // whose run id was never stored proves nothing, so hardened it is on the stop's own page.
  it('an ops stop on a claim whose run id was never stored: unknown on the stop page, and the parent is told; off, silent', async () => {
    const arm = async (flag: string) => {
      vi.stubEnv(HARDENING, flag);
      const posted = stubOpsSlack();
      const family = await plannedFamily();
      await claimedWithNoRunId(family);
      await opsStop();
      const { runner } = engineLike(PAID);
      const { deps: d, notices } = deps(runner);
      const result = await runDueSignupPlans(db.database, { now: NOW }, d);
      expect(runner.run).not.toHaveBeenCalled();
      return {
        family,
        posted,
        told: notices.map((n) => [n.detail, n.charged]),
        summary: summaryOf(result, family.offerId),
      };
    };

    const off = await arm('');
    expect(off.summary).toEqual({
      offerId: off.family.offerId,
      outcome: 'cancelled',
      detail: 'authorization_lapsed',
      notice: 'withheld',
    });
    expect(off.told).toEqual([]);
    expect(await finished(off.family.offerId)).toMatchObject({ charged: 'nothing' });
    expect(off.posted).toEqual([]);
    expect(await mayHaveCharged(off.family)).toBe(false);

    const on = await arm('true');
    expect(on.summary).toEqual({
      offerId: on.family.offerId,
      outcome: 'needs_human',
      detail: 'unconfirmed',
      notice: 'sent',
    });
    expect(on.told).toEqual([['unconfirmed', 'unknown']]);
    expect(await finished(on.family.offerId)).toMatchObject({ charged: 'unknown' });
    expect(on.posted).toEqual([page('registration_stop_unverified', on.family.offerId)]);
    expect(await mayHaveCharged(on.family)).toBe(true);
  });

  const threw =
    (ids: { runId: string | null; reviewStarted: boolean; runAttempted?: boolean }) =>
    (): never => {
      throw new PlanEngineThrew(new TypeError('fetch failed'), {
        runId: ids.runId,
        sessionId: ids.runId ? 'bu-session-1' : null,
        browserId: null,
        sessionCostUsd: null,
        reviewStarted: ids.reviewStarted,
        ...(ids.runAttempted === undefined ? {} : { runAttempted: ids.runAttempted }),
      });
    };
  const fellOver = (): never => {
    throw new Error('engine fell over');
  };

  it.each<[string, () => never, string, string | null, string, string | null]>([
    [
      'once the first run exists',
      threw({ runId: 'run-1', reviewStarted: false }),
      'nothing',
      null,
      'unknown',
      'registration_run_unread',
    ],
    // The same rule as the allowance: a throw that names no run may still have started one.
    ['that names no run at all', fellOver, 'nothing', null, 'unknown', 'registration_run_unread'],
    [
      'once the create had left the process, with no id back',
      threw({ runId: null, reviewStarted: false, runAttempted: true }),
      'nothing',
      null,
      'unknown',
      'registration_run_unread',
    ],
    [
      'before any run exists',
      threw({ runId: null, reviewStarted: false }),
      'nothing',
      null,
      'nothing',
      null,
    ],
    [
      'once the review started',
      threw({ runId: 'run-1', reviewStarted: true }),
      'unknown',
      'registration_review_unread',
      'unknown',
      'registration_review_unread',
    ],
  ])(
    'an engine that throws %s',
    async (_name, thrown, mainCharged, mainSite, hardenedCharged, hardenedSite) => {
      const arm = async (flag: string) => {
        vi.stubEnv(HARDENING, flag);
        const posted = stubOpsSlack();
        const family = await plannedFamily();
        const runner = { ...engineLike(PAID).runner, run: vi.fn(async () => thrown()) };
        const { deps: d, notices } = deps(runner);
        await runDueSignupPlans(db.database, { now: NOW }, d);
        const told = notices.find((n) => n.offerId === family.offerId);
        return { family, posted, told };
      };

      const off = await arm('');
      expect(off.told).toMatchObject({ detail: 'engine_threw', charged: mainCharged });
      expect(off.posted).toEqual(mainSite ? [page(mainSite, off.family.offerId)] : []);

      const on = await arm('true');
      expect(on.told).toMatchObject({ detail: 'engine_threw', charged: hardenedCharged });
      expect(on.posted).toEqual(hardenedSite ? [page(hardenedSite, on.family.offerId)] : []);
    },
  );

  // An earlier sweep died during the checkout review. Hardened, that is still the review's
  // page: a review ran, so it is not a first run nobody read.
  it('a sweep that died during the review keeps the review page, and only that one', async () => {
    vi.stubEnv(HARDENING, 'true');
    const posted = stubOpsSlack();
    const family = await plannedFamily();
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({
        status: 'submitting',
        planResume: {
          phase: 'signup',
          runId: 'run-1',
          sessionId: 'bu-session-1',
          browserId: 'browser-1',
          reviewStarted: true,
        },
        planLeaseUntil: null,
      })
      .where(eq(schema.authorizedSignupOffers.id, family.offerId));
    const engine = realEngine({
      first: AT_CHECKOUT,
      confirmation: { kind: 'unreadable' },
    });
    const { deps: d, notices } = deps(engine.runner);
    await runDueSignupPlans(db.database, { now: NOW }, d);
    expect(engine.created).toEqual([]);
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      outcome: 'needs_human',
      detail: 'unconfirmed',
      charged: 'unknown',
    });
    expect(posted).toEqual([page('registration_review_unread', family.offerId)]);
  });

  it('a review that already started reports the confirmation when the order went through', async () => {
    stubOpsSlack();
    const family = await plannedFamily();
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({
        status: 'submitting',
        planResume: {
          phase: 'signup',
          runId: 'run-1',
          sessionId: 'bu-session-1',
          browserId: 'browser-1',
          reviewStarted: true,
        },
        planLeaseUntil: null,
      })
      .where(eq(schema.authorizedSignupOffers.id, family.offerId));
    const engine = realEngine({
      first: AT_CHECKOUT,
      confirmation: { kind: 'confirmed', number: 'R-55120' },
    });
    const { deps: d, notices } = deps(engine.runner);
    const result = await runDueSignupPlans(db.database, { now: NOW }, d);
    expect(engine.created).toEqual([]);
    expect(result.plans.find((p) => p.offerId === family.offerId)).toMatchObject({
      outcome: 'completed',
    });
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      outcome: 'completed',
      confirmationNumber: 'R-55120',
    });
  });

  it('a review that already started stays unconfirmed when the order cannot be read, and does not retry', async () => {
    stubOpsSlack();
    const family = await plannedFamily();
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({
        status: 'submitting',
        planResume: {
          phase: 'signup',
          runId: 'run-1',
          sessionId: 'bu-session-1',
          browserId: 'browser-1',
          reviewStarted: true,
        },
        planLeaseUntil: null,
      })
      .where(eq(schema.authorizedSignupOffers.id, family.offerId));
    const engine = realEngine({
      first: AT_CHECKOUT,
      confirmation: { kind: 'unreadable' },
    });
    const { deps: d, notices } = deps(engine.runner);
    const result = await runDueSignupPlans(db.database, { now: NOW }, d);
    expect(engine.created).toEqual([]);
    expect(result.plans.find((p) => p.offerId === family.offerId)).toMatchObject({
      outcome: 'needs_human',
      detail: 'unconfirmed',
    });
    expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
      detail: 'unconfirmed',
      confirmationNumber: null,
      charged: 'unknown',
    });
  });

  // The allowance and the season sign-up a yes took go back only when no run reached the
  // provider. A run that may exist is recorded as a charge of unknown amount, so it keeps both.
  const SEASON = 'winter-2027';
  const HELD = PLAN_RUN_ALLOWANCE_USD.toFixed(6);
  const withSeasonSlot = async (family: Family) => {
    vi.stubEnv(SIGNUP_HELP_SLOT_RELEASE_ENABLED_ENV, 'true');
    const terms = schema.authorizedSignupTerms;
    const [row] = await db.database
      .select({ approved: terms.approved })
      .from(terms)
      .where(eq(terms.offerId, family.offerId));
    if (!row?.approved) throw new Error('the plan has no approval');
    await db.database
      .update(terms)
      .set({ approved: { ...row.approved, seasonKey: SEASON } })
      .where(eq(terms.offerId, family.offerId));
    expect(
      await claimSignupHelpAttempt(db.database, {
        familyId: family.familyId,
        seasonKey: SEASON,
        cap: 3,
        now: NOW,
      }),
    ).toEqual({ ok: true, attempted: 1 });
  };
  const kept = async (family: Family) => ({
    allowance: (await offerRow(family.offerId))?.browserUseCostUsd,
    seasonUsed: await signupHelpAttempted(db.database, {
      familyId: family.familyId,
      seasonKey: SEASON,
    }),
  });

  it.each<[string, 'create_drops' | 'create_5xx', string]>([
    ['is lost in transit', 'create_drops', 'engine_threw'],
    ['is answered 503', 'create_5xx', 'api_error'],
  ])(
    'a first run whose create %s keeps its allowance and its season sign-up; off, both go back',
    async (_name, breaks, detail) => {
      const arm = async (flag: string, how: typeof breaks | 'create_refused') => {
        vi.stubEnv(HARDENING, flag);
        stubOpsSlack();
        const family = await boundFamily();
        await withSeasonSlot(family);
        const engine = realEngine({ first: AT_CHECKOUT, breaks: how });
        await runDueSignupPlans(db.database, { now: NOW }, deps(engine.runner).deps);
        expect(engine.created).toEqual([PLAN_SKILL]);
        return { family, last: await finished(family.offerId) };
      };

      const off = await arm('', breaks);
      expect(off.last).toMatchObject({ detail, charged: 'nothing' });
      expect(await kept(off.family)).toEqual({ allowance: '0.000000', seasonUsed: 0 });

      const on = await arm('true', breaks);
      expect(on.last).toMatchObject({ detail, charged: 'unknown' });
      expect(await kept(on.family)).toEqual({ allowance: HELD, seasonUsed: 1 });

      // A create the provider refused made no run: both go back, hardened too.
      const refused = await arm('true', 'create_refused');
      expect(refused.last).toMatchObject({ detail: 'api_error', charged: 'nothing' });
      expect(await kept(refused.family)).toEqual({ allowance: '0.000000', seasonUsed: 0 });
    },
  );

  // Off, the sweep takes the engine's ids alone, as main does, whatever the charge says.
  it('an unknown charge from an engine that names no run keeps both only when hardened', async () => {
    const NO_IDS: BrowserUsePlanResult = {
      ...PAID,
      outcome: 'needs_human',
      detail: 'unconfirmed',
      confirmationNumber: null,
      amountChargedCents: null,
      charged: 'unknown',
      runId: null,
      sessionId: null,
      browserId: null,
      sessionCostUsd: null,
    };
    const arm = async (flag: string) => {
      vi.stubEnv(HARDENING, flag);
      stubOpsSlack();
      const family = await boundFamily();
      await withSeasonSlot(family);
      await runDueSignupPlans(db.database, { now: NOW }, deps(engineLike(NO_IDS).runner).deps);
      expect(await finished(family.offerId)).toMatchObject({ charged: 'unknown' });
      return kept(family);
    };

    expect(await arm('')).toEqual({ allowance: '0.000000', seasonUsed: 0 });
    expect(await arm('true')).toEqual({ allowance: HELD, seasonUsed: 1 });
  });

  it('a claim whose run id was never stored keeps its season sign-up; off, it goes back', async () => {
    const arm = async (flag: string, claimed: boolean) => {
      vi.stubEnv(HARDENING, flag);
      stubOpsSlack();
      const family = await plannedFamily();
      await bindTerms(family);
      await withSeasonSlot(family);
      if (claimed) await claimedWithNoRunId(family);
      await consentGone(family);
      const { runner } = engineLike(PAID);
      await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
      expect(runner.run).not.toHaveBeenCalled();
      return {
        charged: (await finished(family.offerId))?.charged,
        seasonUsed: (await kept(family)).seasonUsed,
      };
    };

    expect(await arm('', true)).toEqual({ charged: 'nothing', seasonUsed: 0 });
    expect(await arm('true', true)).toEqual({ charged: 'unknown', seasonUsed: 1 });
    // A plan no sweep had claimed has no run: its sign-up goes back.
    expect(await arm('true', false)).toEqual({ charged: 'nothing', seasonUsed: 0 });
  });

  it('a claim whose run id was never stored is not run again, and the next yes is held unpaid', async () => {
    const arm = async (flag: string, claimed: boolean) => {
      vi.stubEnv(HARDENING, flag);
      // An arm whose cart went to the parent keeps its allowance: each arm starts with the reserve free.
      await db.database.update(schema.authorizedSignupOffers).set({ browserUseCostUsd: null });
      const posted = stubOpsSlack();
      const family = await boundFamily();
      await withSeasonSlot(family);
      if (claimed) await claimedWithNoRunId(family);
      await db.database
        .update(schema.authorizedSignupOffers)
        .set({ browserUseCostUsd: claimed ? HELD : null })
        .where(eq(schema.authorizedSignupOffers.id, family.offerId));
      const engine = realEngine({ first: AT_CHECKOUT });
      const { deps: d, notices } = deps(engine.runner);
      const ran = await runDueSignupPlans(db.database, { now: NOW }, d);
      const stays = await kept(family);
      const next = await nextYes(family);
      const second = realEngine({ first: AT_CHECKOUT });
      const after = await runDueSignupPlans(db.database, { now: NOW }, deps(second.runner).deps);
      return {
        ended: summaryOf(ran, family.offerId),
        told: notices.map((n) => n.charged),
        created: engine.created,
        paged: posted.length > 0 && posted.every((text) => text === runUnread(family.offerId)),
        stays,
        nextEnded: summaryOf(after, next.offerId),
        nextCreated: second.created,
      };
    };

    // No run or session id: the order cannot be read, so the claim is not retried.
    const unread = {
      ended: { outcome: 'needs_human', detail: 'unconfirmed', notice: 'sent' },
      told: ['unknown'],
      created: [],
      nextEnded: { detail: 'prior_charge_unknown' },
    };
    expect(await arm('', true)).toMatchObject({ ...unread, paged: false });
    expect(await arm('true', true)).toMatchObject({
      ...unread,
      paged: true,
      stays: { allowance: HELD, seasonUsed: 1 },
      nextCreated: [PLAN_SKILL],
    });
    // A plan no sweep had claimed has no earlier run.
    expect(await arm('true', false)).toMatchObject({ created: PAYS, paged: false });
  });

  it.each(['', 'true'])('a run whose id is stored is taken up again, hardened %j', async (flag) => {
    vi.stubEnv(HARDENING, flag);
    stubOpsSlack();
    const family = await boundFamily();
    const resume = {
      phase: 'signup' as const,
      runId: 'run-1',
      sessionId: 'bu-session-1',
      browserId: 'browser-1',
    };
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ status: 'submitting', planResume: resume, planLeaseUntil: null })
      .where(eq(schema.authorizedSignupOffers.id, family.offerId));
    const { runner, inputs } = engineLike(PAID);
    const result = await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
    expect(inputs.map((input) => input.resume)).toEqual([resume]);
    expect(summaryOf(result, family.offerId)).toMatchObject({ outcome: 'completed' });
  });

  it('a sweep that hands back such a claim and dies before its last row: the next yes is held unpaid; off, it pays', async () => {
    const arm = async (flag: string) => {
      vi.stubEnv(HARDENING, flag);
      stubOpsSlack();
      const family = await boundFamily();
      await claimedWithNoRunId(family);
      await consentGone(family);
      const { deps: d } = deps(engineLike(PAID).runner);
      const died = (): never => {
        throw new Error('the sweep died');
      };
      await expect(
        runDueSignupPlans(db.database, { now: NOW }, { ...d, notifyParent: died }),
      ).rejects.toThrow('the sweep died');
      expect(await offerRow(family.offerId)).toMatchObject({
        status: 'handed_back',
        planResume: { runId: null },
      });
      expect((await steps(family.offerId)).map((s) => s.step)).toEqual([
        'plan_approved',
        'plan_resumed',
      ]);
      const next = await nextYes(family);
      const second = realEngine({ first: AT_CHECKOUT });
      const after = await runDueSignupPlans(db.database, { now: NOW }, deps(second.runner).deps);
      return { ended: summaryOf(after, next.offerId), created: second.created };
    };

    // Off, the next yes is not held, and no card pays without the hardening flag (VIL-871).
    expect(await arm('')).toMatchObject({
      ended: { detail: 'payment_off' },
      created: [PLAN_SKILL],
    });
    expect(await arm('true')).toMatchObject({
      ended: { detail: 'prior_charge_unknown' },
      created: [PLAN_SKILL],
    });
  });

  it('a run nobody finished counts for its own child and class only', async () => {
    vi.stubEnv(HARDENING, 'true');
    stubOpsSlack();
    const family = await boundFamily();
    const { deps: d } = deps(realEngine({ first: PAYMENT_ENTERED }).runner);
    const died = (): never => {
      throw new Error('the sweep died');
    };
    await expect(
      runDueSignupPlans(db.database, { now: NOW }, { ...d, notifyParent: died }),
    ).rejects.toThrow('the sweep died');
    const own = {
      familyId: family.familyId,
      childId: (await offerRow(family.offerId))?.childId as string,
      activityKey: 'swim-preschool',
    };
    const sibling = await seedChild(db.database, family.familyId, 'Bo', 60, undefined, NOW);
    const counts = (over: Partial<typeof own>) =>
      priorChargeMayExist(db.database, { ...own, ...over });
    expect(await counts({})).toBe(true);
    expect(await counts({ childId: sibling })).toBe(false);
    expect(await counts({ activityKey: 'gym-preschool' })).toBe(false);
    expect(await counts({ familyId: (await boundFamily()).familyId })).toBe(false);
  });

  it('a held run let go after the window may have charged, so its season sign-up stays; off, it goes back', async () => {
    const arm = async (flag: string) => {
      vi.stubEnv(HARDENING, flag);
      stubOpsSlack();
      const family = await plannedFamily();
      await bindTerms(family);
      await withSeasonSlot(family);
      await db.database
        .update(schema.authorizedSignupOffers)
        .set({
          status: 'submitting',
          planResume: { phase: 'signup', runId: 'run-1', sessionId: null, browserId: null },
          planLeaseUntil: null,
        })
        .where(eq(schema.authorizedSignupOffers.id, family.offerId));
      const { runner } = engineLike(PAID);
      const late = new Date(OPENS.getTime() + PLAN_MAX_LATE_MS + MIN);
      const result = await runDueSignupPlans(db.database, { now: late }, deps(runner).deps);
      expect(summaryOf(result, family.offerId)).toMatchObject({
        outcome: 'not_open',
        detail: 'open_window_passed',
      });
      return {
        charged: (await finished(family.offerId))?.charged,
        seasonUsed: (await kept(family)).seasonUsed,
      };
    };

    expect(await arm('')).toEqual({ charged: 'nothing', seasonUsed: 0 });
    expect(await arm('true')).toEqual({ charged: 'unknown', seasonUsed: 1 });
  });

  // A waitlist join finishes inside the first run, before the cart check that reads the hold.
  it('after a run nobody finished, the next yes joins no waitlist; off, it joins', async () => {
    const SOLD_OUT = {
      ...AT_CHECKOUT,
      outcome: 'sold_out',
      choice_index: null,
      cart_total_cents: null,
    };
    const arm = async (
      flag: string,
      first: Record<string, unknown>,
      how: 'sweep_dies' | 'review_fails' | 'ends',
    ) => {
      vi.stubEnv(HARDENING, flag);
      stubOpsSlack();
      const family = await boundFamily();
      const engine = realEngine({
        first,
        ...(how === 'review_fails' ? { breaks: how } : {}),
      });
      const { deps: d } = deps(engine.runner);
      const died = (): never => {
        throw new Error('the sweep died');
      };
      const sweep = runDueSignupPlans(
        db.database,
        { now: NOW },
        how === 'sweep_dies' ? { ...d, notifyParent: died } : d,
      );
      if (how === 'sweep_dies') await expect(sweep).rejects.toThrow('the sweep died');
      else await sweep;
      // What the unhardened check (VIL-715) sees of the first plan, before the next yes.
      const seenUnhardened = await mayHaveCharged(family);
      const next = await nextYes(family);
      await db.database
        .update(schema.authorizedSignupOffers)
        .set({ planAvailability: { kind: 'join_waitlist' } })
        .where(eq(schema.authorizedSignupOffers.id, next.offerId));
      const second = engineLike(PAID);
      await runDueSignupPlans(db.database, { now: NOW }, deps(second.runner).deps);
      return { seenUnhardened, joins: second.inputs.map((input) => input.joinWaitlist) };
    };

    expect(await arm('', PAYMENT_ENTERED, 'sweep_dies')).toEqual({
      seenUnhardened: false,
      joins: [true],
    });
    expect(await arm('true', PAYMENT_ENTERED, 'sweep_dies')).toEqual({
      seenUnhardened: false,
      joins: [false],
    });
    // A review nobody read is a possible charge on main too. Off, no review runs, because no card
    // pays without the hardening flag (VIL-871), and the waitlist is joined.
    expect(await arm('', AT_CHECKOUT, 'review_fails')).toEqual({
      seenUnhardened: false,
      joins: [true],
    });
    expect(await arm('true', AT_CHECKOUT, 'review_fails')).toEqual({
      seenUnhardened: true,
      joins: [false],
    });
    // A run that was read, ended with its row and charged nothing holds no one.
    expect(await arm('true', SOLD_OUT, 'ends')).toEqual({ seenUnhardened: false, joins: [true] });
  });

  // VIL-825. Off the payee, the run stops unpaid and hands out no browser, so the parent's text
  // carries the stored registration link. A text the writer cannot write is not sent.
  it('a browser off the payee: stopped unpaid and no browser handed out; the text carries the stored link, and one the writer cannot write is not sent and pages #ops', async () => {
    vi.stubEnv(HARDENING, 'true');
    const posted = stubOpsSlack();
    const sweep = async (text: string | null) => {
      const family = await boundFamily();
      const engine = realEngine({ first: AT_CHECKOUT, tabs: ['https://pay.elsewhere.test/Pay'] });
      const written: PlanReplyFacts[] = [];
      const sent: string[] = [];
      const notifyParent = createPlanNotifier(db.database, {
        writer: {
          write: async (facts) => {
            written.push(facts);
            return text;
          },
        },
        transport: {
          send: vi.fn(async (message: { to: string; body: string }) => {
            sent.push(message.body);
            return { providerMessageId: `prov-${sent.length}` };
          }),
        } as unknown as ChannelTransport,
        now: () => NOW,
      });
      const result = await runDueSignupPlans(
        db.database,
        { now: NOW },
        { runner: engine.runner, autoHosts: [AUTO_HOST], notifyParent },
      );
      const summary = summaryOf(result, family.offerId);
      return { family, engine, written, sent, summary, rows: await steps(family.offerId) };
    };
    const ENDING = { outcome: 'needs_human', detail: 'payee_mismatch' };

    const unwritten = await sweep(null);
    const offerId = unwritten.family.offerId;
    expect(unwritten.engine.created).toEqual([PLAN_SKILL]);
    expect(unwritten.engine.stopped).toEqual(['/browsers/browser-1']);
    expect(unwritten.summary).toEqual({ offerId, ...ENDING, notice: 'failed' });
    expect(unwritten.rows.at(-1)).toMatchObject({
      step: 'plan_finished',
      ...ENDING,
      charged: 'nothing',
      notice: 'failed',
    });
    expect(unwritten.rows.map((row) => row.step)).not.toContain('plan_payment');
    expect(unwritten.written[0]?.run).toMatchObject({
      ...ENDING,
      charged: 'nothing',
      liveBrowser: false,
    });
    expect(unwritten.sent).toEqual([]);

    // Control: a text the writer wrote goes, with the stored registration link and no browser.
    const sentOne = await sweep('Hale stopped before the checkout. You can register at the link.');
    expect(sentOne.summary).toMatchObject({ ...ENDING, notice: 'sent' });
    expect(sentOne.sent).toEqual([
      `Hale stopped before the checkout. You can register at the link.\n${AUTO_URL}`,
    ]);

    // Paged once, for the text that was not written (hardened, the run's page: PR 8).
    expect(posted).toEqual([
      `Hale: ops page. site registration_notice_failed. charged nothing. ref ${offerId}.`,
    ]);
    const handedOut = JSON.stringify([unwritten, sentOne.rows, sentOne.written, posted]);
    expect(handedOut).not.toContain('pay.elsewhere.test');
    expect(handedOut).not.toContain('fixture-cdp-token');
    expect(handedOut).not.toContain('fixture-live-view-token');
  });
});

describe('the month cap on registrations (VIL-870)', () => {
  const spend = schema.browserUseSpend;
  beforeEach(async () => {
    vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, 'true');
    await db.database.delete(schema.rateLimits);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  /** What the month's other runs cost or hold, as a probe's row in the month ledger. */
  const spentThisMonth = (usd: string) =>
    db.exec(
      `insert into browser_use_spend (kind, cost_usd, reserved_at) values ('probe', ${usd}, '${NOW.toISOString()}')`,
    );
  const ledgerOf = (offerId: string) =>
    db.database
      .select({
        costUsd: spend.costUsd,
        sessionId: spend.sessionId,
        settled: sql<boolean>`${spend.settledAt} is not null`,
      })
      .from(spend)
      .where(eq(spend.offerId, offerId))
      .orderBy(asc(spend.id));
  const ranFor = (runner: { run: { mock: { calls: [BrowserUsePlanInput][] } } }, offerId: string) =>
    runner.run.mock.calls.filter(([input]) => input.correlationId === offerId).length;

  it("a plan the month has no room for is handed back unrun, its parent is told in the model's words, and #ops hears once", async () => {
    const posted = stubOpsSlack();
    await spentThisMonth('95');
    const families = [await plannedFamily(), await plannedFamily()];
    const { runner } = engineLike(PAID);
    const { deps: d, notices } = deps(runner);
    const result = await runDueSignupPlans(db.database, { now: NOW }, d);
    for (const family of families) {
      expect(result.plans.find((p) => p.offerId === family.offerId)).toEqual({
        offerId: family.offerId,
        outcome: 'error',
        detail: 'spend_reserve_reached',
        notice: 'sent',
      });
      expect(notices.find((n) => n.offerId === family.offerId)).toMatchObject({
        outcome: 'error',
        detail: 'spend_reserve_reached',
        charged: 'nothing',
      });
      expect(ranFor(runner, family.offerId)).toBe(0);
      expect(await ledgerOf(family.offerId)).toEqual([]);
    }
    expect(posted).toEqual(['Hale: ops page. site registration_spend_month_full. count 95.']);
  });

  it('a run already holding its allowance is never cut, however full the month gets', async () => {
    stubOpsSlack();
    const family = await plannedFamily();
    const { runner, resumes } = queueing(family.offerId, 1);
    await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
    expect(await ledgerOf(family.offerId)).toEqual([
      { costUsd: PLAN_RUN_ALLOWANCE_USD.toFixed(6), sessionId: null, settled: false },
    ]);
    // The month is now full: the queued run's 6 and every other run's 94.
    await spentThisMonth('94');
    const newcomer = await plannedFamily({ opensAt: at(10) });
    const result = await runDueSignupPlans(db.database, { now: at(11) }, deps(runner).deps);
    expect(result.plans.find((p) => p.offerId === family.offerId)).toMatchObject({
      outcome: 'completed',
    });
    expect(resumes).toEqual([null, { ...QUEUED, browserId: 'browser-queue' }]);
    expect(await ledgerOf(family.offerId)).toEqual([
      { costUsd: PAID.sessionCostUsd, sessionId: null, settled: true },
    ]);
    expect(result.plans.find((p) => p.offerId === newcomer.offerId)).toMatchObject({
      outcome: 'error',
      detail: 'spend_reserve_reached',
    });
  });

  it('a live view handed to the parent holds its allowance until its session cost is final', async () => {
    stubOpsSlack();
    const family = await plannedFamily();
    const handoff: BrowserUsePlanResult = {
      ...PAID,
      outcome: 'needs_human',
      detail: 'payment_off',
      confirmationNumber: null,
      amountChargedCents: null,
      charged: 'nothing',
      liveViewUrl: 'https://live.browser-use.com/s/fixture-live-view-token',
      holdExpiresAt: at(15),
      sessionCostUsd: null,
    };
    const runner = {
      run: vi.fn(async (input: BrowserUsePlanInput) =>
        input.correlationId === family.offerId ? handoff : PAID,
      ),
      release: vi.fn(async (_resume: PlanResumeToken) => null),
      settlePayment: vi.fn(async () => PAID),
    };
    await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
    expect(await ledgerOf(family.offerId)).toEqual([
      { costUsd: PLAN_RUN_ALLOWANCE_USD.toFixed(6), sessionId: handoff.sessionId, settled: false },
    ]);
    const asked: string[] = [];
    const api = browserUseApi({
      apiKey: 'test-key',
      fetch: async (url) => {
        asked.push(new URL(url).pathname);
        return Response.json({ sessionId: handoff.sessionId, totalCostUsd: '0.310000' });
      },
    });
    const final = new Date(NOW.getTime() + BROWSER_USE_COST_FINAL_AFTER_MS);
    expect(await reconcileBrowserUseSpend(db.database, { api, now: final })).toMatchObject({
      settled: 1,
    });
    expect(asked).toEqual([`/api/v4/sessions/${handoff.sessionId}/cost`]);
    expect(await ledgerOf(family.offerId)).toEqual([
      { costUsd: '0.310000', sessionId: null, settled: true },
    ]);
  });

  it.each<[string, (family: Awaited<ReturnType<typeof plannedFamily>>) => Promise<string>]>([
    [
      'an engine that threw once its session existed',
      async (family) => {
        const runner = {
          run: vi.fn(async (input: BrowserUsePlanInput) => {
            if (input.correlationId !== family.offerId) return PAID;
            throw new PlanEngineThrew(new Error('worker killed'), {
              runId: 'run-1',
              sessionId: 'bu-session-thrown',
              browserId: null,
              sessionCostUsd: null,
              reviewStarted: false,
            });
          }),
          release: vi.fn(async (_resume: PlanResumeToken) => null),
          settlePayment: vi.fn(async () => PAID),
        };
        await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
        return 'bu-session-thrown';
      },
    ],
    [
      'a queued run let go past the opening window, its cost not read',
      async (family) => {
        const { runner } = queueing(family.offerId, 99);
        runner.release.mockResolvedValue(null as never);
        await runDueSignupPlans(db.database, { now: NOW }, deps(runner).deps);
        const past = new Date(OPENS.getTime() + PLAN_MAX_LATE_MS + MIN);
        await runDueSignupPlans(db.database, { now: past }, deps(runner).deps);
        return QUEUED.sessionId as string;
      },
    ],
    [
      'a mismatch parked for the parent',
      async (family) => {
        const runner = {
          run: vi.fn(async (input: BrowserUsePlanInput) =>
            input.correlationId === family.offerId
              ? {
                  ...PAID,
                  outcome: 'options_mismatch' as const,
                  detail: 'none' as const,
                  confirmationNumber: null,
                  amountChargedCents: null,
                  charged: 'nothing' as const,
                  sessionCostUsd: null,
                  siteChoices: [],
                }
              : PAID,
          ),
          release: vi.fn(async (_resume: PlanResumeToken) => null),
          settlePayment: vi.fn(async () => PAID),
        };
        await runDueSignupPlans(
          db.database,
          { now: NOW },
          {
            ...deps(runner).deps,
            prep: {
              writer: { write: async () => ({ bubbles: ['They have other starts.'], card: null }) },
              deliver: async () => 'sent' as const,
            },
          },
        );
        expect((await offerRow(family.offerId))?.status).toBe('planned');
        return PAID.sessionId as string;
      },
    ],
  ])('%s keeps its allowance with its session, for the cost read later', async (_name, end) => {
    stubOpsSlack();
    const family = await plannedFamily();
    const sessionId = await end(family);
    expect(await ledgerOf(family.offerId)).toEqual([
      { costUsd: PLAN_RUN_ALLOWANCE_USD.toFixed(6), sessionId, settled: false },
    ]);
  });

  it.each([
    ['off', '', 1],
    ['hardened', 'true', 1],
  ])(
    'a plan whose sweep died after it reserved keeps that reservation when it is picked up; %s',
    async (_name, hardening, reservations) => {
      vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', hardening);
      stubOpsSlack();
      const family = await plannedFamily();
      let started: () => void = () => undefined;
      const inRun = new Promise<void>((resolve) => {
        started = resolve;
      });
      const { runner: finish } = engineLike(PAID);
      const dies = {
        ...finish,
        run: vi.fn(async (input: BrowserUsePlanInput) => {
          if (input.correlationId !== family.offerId) return finish.run(input);
          started();
          return new Promise<never>(() => undefined);
        }),
      };
      void runDueSignupPlans(db.database, { now: NOW }, deps(dies).deps);
      await inRun;
      const late = new Date(NOW.getTime() + PLAN_LEASE_MS + MIN);
      await runDueSignupPlans(db.database, { now: late }, deps(finish).deps);
      const rows = await ledgerOf(family.offerId);
      expect(rows).toHaveLength(reservations);
      expect(rows[0]).toEqual({
        costUsd: PLAN_RUN_ALLOWANCE_USD.toFixed(6),
        sessionId: null,
        settled: false,
      });
    },
  );
});

describe('an already-open class with no saved login', () => {
  const ALREADY_OPEN = new Date(NOW.getTime() - 60 * 60_000);
  const OTHER_FAMILY = 'aaaaaaaa-1111-4111-8111-111111111111';

  function armSavedLoginAsk() {
    vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, 'true');
    vi.stubEnv(PROVIDER_CREDENTIALS_MASTER_KEY_ENV, Buffer.alloc(32, 9).toString('base64'));
    vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
    vi.stubEnv(PAYMENT_HANDOFF_ENABLED_ENV, 'true');
    vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  }

  function noticePrep() {
    const sent: { offerId: string; facts: PlanPrepFacts; bodies: string[] }[] = [];
    return {
      forOffer(offerId: string) {
        return sent.filter((row) => row.offerId === offerId);
      },
      prep: {
        writer: {
          write: async (input: PlanPrepFacts) => ({
            // The sweep runs claimed plans together, so the facts travel in the bubble
            // the deliver reads back, instead of a slot two plans would share.
            bubbles: [JSON.stringify(input)],
            card: input.loginCard ? { title: 'Nouveau lien', description: 'Natation' } : null,
          }),
        },
        deliver: async (input: { offerId: string; parts: readonly PlanNoticePart[] }) => {
          const text = input.parts.find((part) => part.type === 'text');
          const facts = text?.type === 'text' ? (JSON.parse(text.body) as PlanPrepFacts) : null;
          if (facts) {
            sent.push({
              offerId: input.offerId,
              facts,
              bodies: input.parts.map((part) => (part.type === 'link' ? part.url : part.body)),
            });
          }
          return 'sent' as const;
        },
      },
    };
  }

  function quietRunner(result: BrowserUsePlanResult) {
    const inputs: BrowserUsePlanInput[] = [];
    return {
      inputs,
      runner: {
        run: vi.fn(async (input: BrowserUsePlanInput) => {
          inputs.push(input);
          return result;
        }),
        release: vi.fn(async () => null),
        settlePayment: vi.fn(async () => {
          throw new Error('no payment under way');
        }),
      },
    };
  }

  async function openFamily(session = false) {
    return plannedFamily({ session, alreadyOpen: true, opensAt: ALREADY_OPEN });
  }

  async function loginAskCount(offerId: string) {
    const rows = await db.database
      .select({ kind: schema.providerLoginNotices.kind })
      .from(schema.providerLoginNotices)
      .where(eq(schema.providerLoginNotices.offerId, offerId));
    return rows.filter((row) => row.kind === 'login_ask').length;
  }

  it('sends one login_ask link and waits, instead of ending with no way in', async () => {
    armSavedLoginAsk();
    const family = await openFamily();
    const notices = noticePrep();
    const prep = await runDueSignupPlanPrep(db.database, { now: NOW }, notices.prep);
    expect(prep.notices.filter((notice) => notice.offerId === family.offerId)).toEqual([]);
    const { runner, inputs } = engineLike(PAID);
    const wired = deps(runner);
    const result = await runDueSignupPlans(
      db.database,
      { now: NOW },
      { ...wired.deps, prep: notices.prep },
    );
    expect(result.plans.find((plan) => plan.offerId === family.offerId)).toMatchObject({
      outcome: 'needs_login',
      detail: 'no_provider_session',
      notice: 'sent',
    });
    expect(inputs.find((input) => input.correlationId === family.offerId)).toBeUndefined();
    expect(wired.notices.filter((notice) => notice.offerId === family.offerId)).toEqual([]);
    const asked = notices.forOffer(family.offerId);
    expect(asked.map((row) => row.facts.kind)).toEqual(['login_ask']);
    // A stored UTC default is not told to the parent. 10:58Z is 5:58 AM in Toronto.
    expect(asked[0]?.facts.opensAt).toEqual({
      local: 'Tue Dec 1 at 5:58 AM',
      timeZone: 'America/Toronto',
    });
    expect(asked[0]?.facts.loginCard).toMatchObject({
      sessionLabel: 'Preschool Swim Sat 9:00',
      opensAt: null,
    });
    const link = asked[0]?.bodies.find((body) => body.includes('/l/'));
    expect(link?.startsWith('https://app.villagehale.com/l/')).toBe(true);
    const code = link?.slice('https://app.villagehale.com/l/'.length);
    expect(code).toHaveLength(10);
    expect(await lookupLoginLink(db.database, code ?? '', NOW)).toMatchObject({
      ok: true,
      purpose: { kind: 'login_ask', opensAt: null, sessionLabel: 'Preschool Swim Sat 9:00' },
    });
    const row = await offerRow(family.offerId);
    expect(row?.status).toBe('planned');
    expect(row?.planAvailability).toMatchObject({ kind: 'needs_login' });
    expect(await loginAskCount(family.offerId)).toBe(1);
  });

  it('stays a hand-back with no link when provider credentials are off', async () => {
    vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, '');
    vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
    vi.stubEnv(PAYMENT_HANDOFF_ENABLED_ENV, 'true');
    const family = await openFamily();
    const { runner, inputs } = engineLike(PAID);
    const wired = deps(runner);
    const notices = noticePrep();
    const result = await runDueSignupPlans(
      db.database,
      { now: NOW },
      { ...wired.deps, prep: notices.prep },
    );
    expect(result.plans.find((plan) => plan.offerId === family.offerId)).toMatchObject({
      outcome: 'needs_login',
      detail: 'no_provider_session',
    });
    expect(inputs.find((input) => input.correlationId === family.offerId)).toBeUndefined();
    expect(notices.forOffer(family.offerId)).toEqual([]);
    expect(wired.notices.find((notice) => notice.offerId === family.offerId)).toMatchObject({
      outcome: 'needs_login',
      detail: 'no_provider_session',
    });
    expect((await offerRow(family.offerId))?.status).toBe('handed_back');
    expect(await loginAskCount(family.offerId)).toBe(0);
  });

  it.each([
    ['the authorized-signup list leaves the family out', 'AUTHORIZED_SIGNUP_FAMILIES'],
    ['the payment-handoff list leaves the family out', PAYMENT_HANDOFF_FAMILIES_ENV],
  ])('stays a hand-back with no link when %s', async (_name, list) => {
    armSavedLoginAsk();
    vi.stubEnv(list, OTHER_FAMILY);
    const family = await openFamily();
    const { runner } = engineLike(PAID);
    const wired = deps(runner);
    const notices = noticePrep();
    await runDueSignupPlans(db.database, { now: NOW }, { ...wired.deps, prep: notices.prep });
    expect(notices.forOffer(family.offerId)).toEqual([]);
    expect((await offerRow(family.offerId))?.status).toBe('handed_back');
    expect(await loginAskCount(family.offerId)).toBe(0);
  });

  it.each([
    ['payment handoff', PAYMENT_HANDOFF_ENABLED_ENV],
    ['authorized signup', AUTHORIZED_SIGNUP_ENABLED_ENV],
  ])('stays a hand-back with no link when %s is off', async (_name, flag) => {
    armSavedLoginAsk();
    vi.stubEnv(flag, '');
    const family = await openFamily();
    const wired = deps(engineLike(PAID).runner);
    const notices = noticePrep();
    await runDueSignupPlans(db.database, { now: NOW }, { ...wired.deps, prep: notices.prep });
    expect(notices.forOffer(family.offerId)).toEqual([]);
    expect((await offerRow(family.offerId))?.status).toBe('handed_back');
    expect(await loginAskCount(family.offerId)).toBe(0);
  });

  it('sends no link when the plan-run list leaves the family out', async () => {
    armSavedLoginAsk();
    vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', OTHER_FAMILY);
    const family = await openFamily();
    const notices = noticePrep();
    const result = await runDueSignupPlans(
      db.database,
      { now: NOW },
      { ...deps(engineLike(PAID).runner).deps, prep: notices.prep },
    );
    expect(result.plans.find((plan) => plan.offerId === family.offerId)).toBeUndefined();
    expect(notices.forOffer(family.offerId)).toEqual([]);
    expect((await offerRow(family.offerId))?.status).toBe('planned');
    expect((await offerRow(family.offerId))?.planAvailability).toBeNull();
  });

  it('sends the ask once, and a later sweep does not send another', async () => {
    armSavedLoginAsk();
    const family = await openFamily();
    const notices = noticePrep();
    const wired = deps(engineLike(PAID).runner);
    await runDueSignupPlans(db.database, { now: NOW }, { ...wired.deps, prep: notices.prep });
    expect(notices.forOffer(family.offerId)).toHaveLength(1);
    await runDueSignupPlans(db.database, { now: NOW }, { ...wired.deps, prep: notices.prep });
    expect(notices.forOffer(family.offerId)).toHaveLength(1);
    expect((await offerRow(family.offerId))?.planAvailability).toMatchObject({
      kind: 'needs_login',
    });
    expect(
      await clearLoginWait(db.database, {
        offerId: family.offerId,
        familyId: family.familyId,
        now: NOW,
      }),
    ).toBe(true);
    await runDueSignupPlans(db.database, { now: NOW }, { ...wired.deps, prep: notices.prep });
    expect(notices.forOffer(family.offerId)).toHaveLength(1);
    expect(await loginAskCount(family.offerId)).toBe(1);
    expect((await offerRow(family.offerId))?.status).toBe('planned');
    expect((await offerRow(family.offerId))?.planAvailability).toMatchObject({
      kind: 'needs_login',
    });
  });

  it('runs again once the parent has saved the city login', async () => {
    armSavedLoginAsk();
    const family = await openFamily();
    const notices = noticePrep();
    const first = quietRunner(PAID);
    await runDueSignupPlans(
      db.database,
      { now: NOW },
      { ...deps(first.runner).deps, prep: notices.prep },
    );
    expect(first.inputs.find((input) => input.correlationId === family.offerId)).toBeUndefined();
    expect(
      (
        await saveProviderCredentials(db.database, {
          familyId: family.familyId,
          parentUserId: family.parentUserId,
          providerHost: AUTO_HOST,
          username: 'ada',
          password: 'city-pass',
          now: NOW,
        })
      ).ok,
    ).toBe(true);
    expect(
      await clearLoginWait(db.database, {
        offerId: family.offerId,
        familyId: family.familyId,
        now: NOW,
      }),
    ).toBe(true);
    const second = quietRunner(PAID);
    const result = await runDueSignupPlans(
      db.database,
      { now: NOW },
      { ...deps(second.runner).deps, prep: notices.prep },
    );
    const ran = second.inputs.find((input) => input.correlationId === family.offerId);
    expect(ran?.credentials).toMatchObject({ username: 'ada' });
    expect(typeof ran?.credentials?.password).toBe('string');
    expect(result.plans.find((plan) => plan.offerId === family.offerId)).toMatchObject({
      outcome: 'completed',
    });
    expect((await offerRow(family.offerId))?.status).toBe('completed');
    expect(notices.forOffer(family.offerId)).toHaveLength(1);
  });

  it('sends the same ask when a saved session holds nothing and the run never starts', async () => {
    armSavedLoginAsk();
    const family = await openFamily(true);
    const notices = noticePrep();
    const empty: BrowserUsePlanResult = {
      ...PAID,
      outcome: 'needs_login',
      detail: 'no_provider_session',
      confirmationNumber: null,
      amountChargedCents: null,
      liveViewUrl: null,
      holdExpiresAt: null,
      runId: null,
      sessionId: null,
      browserId: null,
      sessionCostUsd: null,
      charged: 'nothing',
    };
    const { runner, inputs } = quietRunner(empty);
    const wired = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, { ...wired.deps, prep: notices.prep });
    expect(inputs.find((input) => input.correlationId === family.offerId)).toBeDefined();
    expect(notices.forOffer(family.offerId).map((row) => row.facts.kind)).toEqual(['login_ask']);
    expect(wired.notices.filter((notice) => notice.offerId === family.offerId)).toEqual([]);
    const row = await offerRow(family.offerId);
    expect(row?.status).toBe('planned');
    expect(row?.planAvailability).toMatchObject({ kind: 'needs_login' });
    expect(row?.browserUseCostUsd).not.toBeNull();
    expect(Number(row?.browserUseCostUsd)).toBe(0);
  });
});
