import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadClaimShadowContext } from '~/lib/channel/reconcile/candidate-rows';
import { createClaimEnforcer } from '~/lib/channel/reconcile/claim-enforce';
import type { ClaimShadow } from '~/lib/channel/reconcile/claim-shadow';
import { refuseUnbackedSend } from '~/lib/channel/reconcile/gate';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { scriptedClaimReader } from '~/lib/testing/claim-reader';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { browserUseApi } from '../browser-use/client';
import { BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV } from '../browser-use/flag';
import {
  type BrowserUsePlanCheckpoint,
  type BrowserUsePlanInput,
  type BrowserUsePlanResult,
  PlanEngineThrew,
  type PlanPayingToken,
  type PlanPaymentInput,
  type PlanResumeToken,
  runBrowserUsePlanSignup,
} from '../browser-use/plan-engine';
import { storeProviderSession } from '../browser-use/vault';
import {
  PROVIDER_ACCOUNT_CREATE_ENABLED_ENV,
  PROVIDER_CREDENTIALS_ENABLED_ENV,
} from '../credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from '../credentials/kms';
import { saveProviderCredentials } from '../credentials/store';
import { loginPurposeLine } from '../login-link/page-copy';
import { lookupLoginLink } from '../login-link/store';
import { siteChoiceSchema } from '../site-choices';
import { isOneSubmittingViolation, recordSignupOffer } from '../store';
import type { PlanNoticePart } from './bubbles';
import {
  REGISTRATION_ASSISTED_RUN_ENABLED_ENV,
  REGISTRATION_PLAN_AT_OPEN_ENABLED_ENV,
  REGISTRATION_PLAN_RUN_ENABLED_ENV,
  REGISTRATION_TAKE_BACK_UNVERIFIED_ENABLED_ENV,
} from './flag';
import { signupMismatchReadUserMessage } from './mismatch-reader';
import { providerNoticeUserMessage } from './notice-writer';
import type { PlanPrepFacts } from './prep';
import {
  PLAN_JOIN_LEAD_MS,
  PLAN_LEASE_MS,
  PLAN_MAX_LATE_MS,
  type PlanOutcomeNotice,
  type PlanRunDeps,
  runDueSignupPlans,
} from './run';
import {
  approveSignupPlan,
  cancelSignupPlan,
  claimDuePlan,
  parkSignupPlan,
  releaseUnstartedPlansBeforeOpen,
  savePlanResume,
} from './store';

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
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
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
  vi.stubEnv('OPS_SLACK_WEBHOOK_URL', OPS_WEBHOOK);
  vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
    if (url === OPS_WEBHOOK) posted.push(JSON.parse(init?.body ?? '{}').text);
    return new Response('ok', { status: 200 });
  });
  return posted;
}

async function plannedFamily(
  options: { url?: string; maxPriceCents?: number; opensAt?: Date; session?: boolean } = {},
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
    ['exactly `true`', 'true', true],
    ['`true` with a trailing newline', 'true\n', false],
    ['unset', '', false],
  ])(
    'a bound plan: the pay step obeys the env-only payment kill switch: %s',
    async (_name, value, expected) => {
      vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
      vi.stubEnv(BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV, value);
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
      'a text the parent sent may be a stop nobody has read yet',
      async (family) => {
        await db.database.insert(schema.optOutHeldMessages).values({
          providerMessageId: `held-${family.offerId}`,
          phoneHash: phoneBlindIndex(family.phone),
          heldAt: NOW,
          nextReadAt: NOW,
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
      run: vi.fn(async (input: BrowserUsePlanInput) => {
        if (input.correlationId !== family.offerId) return finish.run(input);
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
      detail: 'total_unread',
    });
    // No second review on a cart the first one may already have paid for.
    expect(runner.run.mock.calls.filter(([i]) => i.correlationId === family.offerId)).toHaveLength(
      1,
    );
    expect(runner.release).toHaveBeenCalledWith({ ...QUEUED, reviewStarted: true });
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
