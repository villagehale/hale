import { schema } from '@hale/db';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { capabilityLit } from '~/lib/channel/capabilities/registry';
import { productionChannelCoachPorts } from '~/lib/channel/coach/runtime';
import { createTurnOfferLedger } from '~/lib/channel/coach/tools';
import type { HandlerContext } from '~/lib/channel/router/route';
import { loadCronSkill } from '~/lib/cron/skill';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { sentSignupText } from '~/lib/signup/sent-text.fixture';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { loadLiveAsks } from './asks';
import type { BrowserUsePlanInput, BrowserUsePlanResult } from './browser-use/plan-engine';
import { storeProviderSession } from './browser-use/vault';
import { authorizedSignupHandler } from './handler';
import { offerSignupFromFacts } from './offer-from-facts';
import { OFFER_SIGNUP_TOOL } from './offer-tool';
import { type PlanPrepDeps, runDueSignupPlanPrep } from './plan/prep';
import { type PlanSignupRunner, runDueSignupPlans } from './plan/run';
import { approveSignupPlan, runPlanStop } from './plan/store';
import { runAuthorizedSignup } from './run';
import { askStamp, recordSignupOffer } from './store';
import { echoOfferWriter, echoOutcomeWriter, stubConsentReader } from './test-models';
import type { PageSnapshot, SignupBrowser } from './types';

/**
 * VIL-871 · each signup lane's family list. A family the list leaves out gets what every family
 * gets with that lane's flag off, on every reader of the flag; a listed family gets the lane.
 * Invented hosts and details only.
 */

const NOW = new Date('2026-12-01T11:58:00.000Z');
const OPENS = new Date('2026-12-01T12:00:00.000Z');
const AHEAD = new Date('2026-12-02T12:00:00.000Z');
const HOST = 'register.example-rec.test';
const URL_ = `https://${HOST}/Clients/BookMe4LandingPages/CoursesLandingPage`;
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

let db: TestDb;
let phones = 0;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('AUTHORIZED_SIGNUP_ENABLED', 'on');
  vi.stubEnv('REGISTRATION_PLAN_RUN_ENABLED', 'true');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
  vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', '');
  vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function household() {
  const seeded = await seedFamily(db.database);
  phones += 1;
  const phone = `+1202555${String(150 + phones).padStart(4, '0')}`;
  await db.database.insert(schema.parentChannels).values({
    userId: seeded.parentUserId,
    familyId: seeded.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(NOW.getTime() - 30 * 24 * 60 * 60_000),
  });
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
  return { ...seeded, childId };
}

type Household = Awaited<ReturnType<typeof household>>;

async function offer(f: Household, planOpensAt: Date | null = null) {
  const stored = await recordSignupOffer(db.database, {
    familyId: f.familyId,
    childId: f.childId,
    parentUserId: f.parentUserId,
    activityKey: `swim-${f.familyId.slice(0, 8)}`,
    registrationUrl: URL_,
    sessions: SESSIONS,
    approvedPriceCents: 9800,
    planOpensAt,
    now: new Date(NOW.getTime() - 24 * 60 * 60_000),
  });
  if (!stored.ok) throw new Error(stored.reason);
  const keep = await askStamp(db.database, {
    familyId: f.familyId,
    parentUserId: f.parentUserId,
    offerIds: [stored.id],
  })();
  await keep(await sentSignupText(db.database, f));
  return stored.id;
}

async function planned(f: Household, opensAt = OPENS) {
  const offerId = await offer(f, opensAt);
  const approved = await approveSignupPlan(db.database, {
    offerId,
    familyId: f.familyId,
    parentUserId: f.parentUserId,
    messageId: `msg-plan-${offerId}`,
    choiceIds: ['sat-0900'],
    maxPriceCents: 10000,
    opensAt,
    waiverAccepted: true,
    now: new Date(NOW.getTime() - 20 * 60 * 60_000),
  });
  expect(approved).toEqual({ ok: true });
  return offerId;
}

async function statusOf(offerId: string) {
  const [row] = await db.database
    .select({ status: schema.authorizedSignupOffers.status })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, offerId));
  return row?.status;
}

describe('the one-shot lane, AUTHORIZED_SIGNUP_FAMILIES', () => {
  const SAFE: PageSnapshot = {
    href: `${URL_}`,
    captcha: false,
    confirmed: false,
    priceCents: [],
    formText: '',
    waitingRoom: false,
    controls: [],
  };

  async function yes(f: Household) {
    const [row] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        status: 'delivered',
        body: 'Yes, sign us up',
        inGroup: false,
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    const opened: string[] = [];
    const browser: SignupBrowser = {
      async open(url) {
        opened.push(url);
        return {
          snapshot: async () => ({ ...SAFE, confirmed: true }),
          fill: async () => {},
          select: async () => {},
          continue: async () => {},
          submit: async () => {},
          close: async () => {},
        };
      },
    };
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: row?.id ?? null,
        existingThread: true,
        now: NOW,
      },
      { browser, consentReader: stubConsentReader(), outcomeWriter: echoOutcomeWriter() },
    );
    return { result, opened };
  }

  function context(f: Household): HandlerContext {
    return {
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      now: NOW,
    } as unknown as HandlerContext;
  }

  it('off the list it is the flag off: no claim, no browser, no ask read, no capability', async () => {
    const listed = await household();
    const left = await household();
    vi.stubEnv('AUTHORIZED_SIGNUP_FAMILIES', listed.familyId);
    const leftOffer = await offer(left);
    await offer(listed);
    const handler = authorizedSignupHandler();

    const off = await yes(left);
    expect(off.result).toMatchObject({ claimed: false, outcome: 'flag_off' });
    expect(off.opened).toEqual([]);
    expect(await statusOf(leftOffer)).toBe('pending');
    expect(await handler.detects(db.database, context(left))).toBe(false);
    expect(await handler.offListAsks?.(db.database, context(left))).toEqual([]);
    expect(capabilityLit('sign_up', left.familyId)).toBe(false);

    // The same family with the flag off, for every family: the same answers.
    vi.stubEnv('AUTHORIZED_SIGNUP_ENABLED', '');
    vi.stubEnv('AUTHORIZED_SIGNUP_FAMILIES', '');
    expect((await yes(left)).result).toMatchObject({ claimed: false, outcome: 'flag_off' });
    expect(capabilityLit('sign_up', left.familyId)).toBe(false);

    // Positive control: the listed family's yes runs the lane.
    vi.stubEnv('AUTHORIZED_SIGNUP_ENABLED', 'on');
    vi.stubEnv('AUTHORIZED_SIGNUP_FAMILIES', listed.familyId);
    expect(await handler.detects(db.database, context(listed))).toBe(true);
    expect(capabilityLit('sign_up', listed.familyId)).toBe(true);
    const on = await yes(listed);
    expect(on.result.claimed).toBe(true);
    expect(on.opened).toEqual([URL_]);
  });

  it('off the plan list, pre-flight is off for the family too: its yes opens the browser', async () => {
    const listed = await household();
    const left = await household();
    vi.stubEnv('REGISTRATION_PLAN_RUN_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', listed.familyId);
    await offer(left);
    await offer(listed);
    // As with the plan lane off for every family: the one-shot runs.
    expect((await yes(left)).opened).toEqual([URL_]);
    // Positive control: on the plan list, pre-flight keeps the browser out of a text turn.
    const held = await yes(listed);
    expect(held.opened).toEqual([]);
    expect(held.result.outcome).toBe('error');
  });

  it('the coach offers sign-up and the at-open addendum, through the production ports, only to listed families', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'not-used-by-this-test');
    vi.stubGlobal('fetch', async () => {
      throw new Error('family-list.pglite.test: this test makes no network calls');
    });
    try {
      const listed = await household();
      const left = await household();
      vi.stubEnv('AUTHORIZED_SIGNUP_FAMILIES', listed.familyId);
      const ports = productionChannelCoachPorts(db.database);
      const tools = (f: Household) =>
        ports
          .buildTools(
            {
              familyId: f.familyId,
              parentUserId: f.parentUserId,
              conversationId: '44444444-4444-4444-8444-444444444444',
              body: 'can you sign her up for swim?',
              now: NOW,
              standingQuestions: [],
              audience: 'direct',
            },
            () => {},
            () => {},
            () => {},
            () => {},
            () => {},
            createTurnOfferLedger(),
            undefined,
            undefined,
            'CA',
            () => {},
          )
          .map((tool) => tool.name);
      expect((await ports.loadSkill(left.parentUserId, left.familyId)).meta.tools).not.toContain(
        OFFER_SIGNUP_TOOL,
      );
      expect(tools(left)).not.toContain(OFFER_SIGNUP_TOOL);
      expect((await ports.loadSkill(listed.parentUserId, listed.familyId)).meta.tools).toContain(
        OFFER_SIGNUP_TOOL,
      );
      expect(tools(listed)).toContain(OFFER_SIGNUP_TOOL);

      // The plan lane's at-open addendum follows the plan list.
      vi.stubEnv('AUTHORIZED_SIGNUP_FAMILIES', '');
      vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', listed.familyId);
      const atOpen = (await loadCronSkill('coach-signup-offer')).instructions;
      expect((await ports.loadSkill(left.parentUserId, left.familyId)).instructions).not.toContain(
        atOpen,
      );
      expect((await ports.loadSkill(listed.parentUserId, listed.familyId)).instructions).toContain(
        atOpen,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('the list never turns the lane on while the flag is off', async () => {
    const listed = await household();
    vi.stubEnv('AUTHORIZED_SIGNUP_ENABLED', '');
    vi.stubEnv('AUTHORIZED_SIGNUP_FAMILIES', listed.familyId);
    await offer(listed);
    const { result, opened } = await yes(listed);
    expect(result).toMatchObject({ claimed: false, outcome: 'flag_off' });
    expect(opened).toEqual([]);
    expect(capabilityLit('sign_up', listed.familyId)).toBe(false);
  });
});

describe('the plan lane, REGISTRATION_PLAN_RUN_FAMILIES', () => {
  const PAID: BrowserUsePlanResult = {
    outcome: 'completed',
    detail: 'none',
    choiceIndex: 0,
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

  function sweep() {
    const inputs: BrowserUsePlanInput[] = [];
    const released: string[] = [];
    const runner: PlanSignupRunner = {
      run: async (input) => {
        inputs.push(input);
        return PAID;
      },
      release: async (resume) => {
        released.push(resume.runId ?? '');
        return null;
      },
      settlePayment: async () => {
        throw new Error('no payment under way');
      },
    };
    const run = () =>
      runDueSignupPlans(db.database, { now: NOW }, { runner, notifyParent: async () => 'sent' });
    return { run, inputs, released };
  }

  async function withLogin(f: Household) {
    const stored = await storeProviderSession(db.database, {
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      providerHost: HOST,
      storageState: { cookies: [{ name: 'SID', value: 'c', domain: `.${HOST}` }] },
      capturedAt: new Date(NOW.getTime() - 60 * 60_000),
    });
    expect(stored.ok).toBe(true);
  }

  it('a new claim needs the list; a plan that holds a provider run is carried to its end whatever the list says', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const listed = await household();
    const left = await household();
    const leftRunning = await household();
    for (const f of [listed, left, leftRunning]) await withLogin(f);
    const listedPlan = await planned(listed);
    const leftPlan = await planned(left);
    const leftHeld = await planned(leftRunning);
    // A run an earlier sweep started, for a family since taken off the list.
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({
        status: 'submitting',
        planResume: { phase: 'signup', runId: 'run-left', sessionId: null, browserId: null },
        planLeaseUntil: null,
      })
      .where(eq(schema.authorizedSignupOffers.id, leftHeld));
    vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', ` ${listed.familyId} ,`);

    const { run, inputs, released } = sweep();
    const result = await run();
    expect(result.plans.map((plan) => plan.offerId).sort()).toEqual([leftHeld, listedPlan].sort());
    expect(inputs.map((input) => input.correlationId).sort()).toEqual(
      [leftHeld, listedPlan].sort(),
    );
    expect(released).toEqual([]);
    expect(await statusOf(listedPlan)).toBe('completed');
    expect(await statusOf(leftHeld)).toBe('completed');
    expect(await statusOf(leftPlan)).toBe('planned');

    // Unset, the plan the list held back is claimed too.
    vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', '');
    const after = await sweep().run();
    expect(after.plans.map((plan) => plan.offerId)).toEqual([leftPlan]);
  });

  it('a plan whose claim stored no run id waits off the list; the ops stop lets it go and starts no run', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const listed = await household();
    const left = await household();
    await withLogin(left);
    const claimed = await planned(left);
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({
        status: 'submitting',
        planResume: { phase: 'signup', runId: null, sessionId: null, browserId: null },
        planLeaseUntil: null,
      })
      .where(eq(schema.authorizedSignupOffers.id, claimed));
    vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', listed.familyId);

    const waiting = sweep();
    expect((await waiting.run()).plans).toEqual([]);
    expect(waiting.inputs).toEqual([]);
    expect(await statusOf(claimed)).toBe('submitting');

    expect(await runPlanStop(db.database, { apply: true, now: NOW })).toMatchObject({
      stillRunning: { signup: 1, paying: 0 },
    });
    const stopped = sweep();
    await stopped.run();
    expect(stopped.inputs).toEqual([]);
    expect(await statusOf(claimed)).not.toBe('submitting');
    expect((await runPlanStop(db.database, { apply: false, now: NOW })).stillRunning).toEqual({
      signup: 0,
      paying: 0,
    });
  });

  it("before the open, the sweep hands back only listed families' early claims", async () => {
    vi.stubEnv('REGISTRATION_PLAN_AT_OPEN_ENABLED', 'true');
    await db.database.delete(schema.authorizedSignupOffers);
    const listed = await household();
    const left = await household();
    const later = new Date(NOW.getTime() + 60 * 60_000);
    const early = [await planned(listed, later), await planned(left, later)];
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ status: 'submitting', planResume: null, planLeaseUntil: null })
      .where(inArray(schema.authorizedSignupOffers.id, early));
    vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', listed.familyId);
    await sweep().run();
    expect([await statusOf(early[0] ?? ''), await statusOf(early[1] ?? '')]).toEqual([
      'planned',
      'submitting',
    ]);
  });

  it('a malformed list names nobody: no plan is claimed, and no claim fails on it', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const f = await household();
    await withLogin(f);
    const plan = await planned(f);
    vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', `${f.familyId} not-a-family-id`);
    const { run, inputs } = sweep();
    expect(await run()).toEqual({ skipped: null, plans: [] });
    expect(inputs).toEqual([]);
    expect(await statusOf(plan)).toBe('planned');
  });

  it('prep texts only listed families before the open', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const listed = await household();
    const left = await household();
    const listedPlan = await planned(listed, AHEAD);
    await planned(left, AHEAD);
    vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', listed.familyId);
    const delivered: string[] = [];
    const deps: PlanPrepDeps = {
      writer: { write: async () => ({ bubbles: ['A text the model wrote.'], card: null }) },
      deliver: async (input) => {
        delivered.push(input.offerId);
        return 'sent';
      },
    };
    const { notices } = await runDueSignupPlanPrep(db.database, { now: NOW }, deps);
    expect(notices.map((notice) => notice.offerId)).toEqual([listedPlan]);
    expect(delivered).toEqual([listedPlan]);
  });

  it("off the list, a plan already running is still the parent's to take back", async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const listed = await household();
    const left = await household();
    const running = await planned(left);
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({
        status: 'submitting',
        planResume: { phase: 'signup', runId: 'run-left', sessionId: null, browserId: null },
        planLeaseUntil: null,
      })
      .where(eq(schema.authorizedSignupOffers.id, running));
    const keep = await askStamp(db.database, {
      familyId: left.familyId,
      parentUserId: left.parentUserId,
      offerIds: [running],
    })();
    await keep(await sentSignupText(db.database, left));
    vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', listed.familyId);
    const asksOf = async () =>
      (
        await loadLiveAsks(db.database, {
          familyId: left.familyId,
          parentUserId: left.parentUserId,
          now: NOW,
          openQuestions: [],
        })
      ).map((ask) => (ask.lane === 'plan' ? ask.plan.status : ask.lane));
    // With the run flag off for every family no sweep carries it, and it is no ask, as on main.
    vi.stubEnv('REGISTRATION_PLAN_RUN_ENABLED', '');
    expect(await asksOf()).toEqual([]);
    vi.stubEnv('REGISTRATION_PLAN_RUN_ENABLED', 'true');
    expect(await asksOf()).toEqual(['running']);

    const [inbound] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: left.familyId,
        parentUserId: left.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        status: 'delivered',
        body: 'stop the swim registration',
        inGroup: false,
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: left.familyId,
        parentUserId: left.parentUserId,
        body: 'stop the swim registration',
        inboundChannelMessageId: inbound?.id ?? null,
        existingThread: true,
        now: NOW,
      },
      {
        planReader: { read: async () => ({ verdict: 'take_back', named: null }) },
        planWriter: { write: async () => 'A text the model wrote.' },
      },
    );
    expect(result.outcome).toBe('plan_cancelled');
    const [row] = await db.database
      .select({ at: schema.authorizedSignupOffers.planCancelRequestedAt })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, running));
    expect(row?.at).not.toBeNull();
  });

  it("off the list, the family's asks and new offers are the plan lane's off: one-shot, no open time", async () => {
    const listed = await household();
    const left = await household();
    vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', listed.familyId);
    const asksOf = async (f: Household) =>
      (
        await loadLiveAsks(db.database, {
          familyId: f.familyId,
          parentUserId: f.parentUserId,
          now: NOW,
          openQuestions: [],
        })
      ).map((ask) => ask.lane);
    await offer(listed, AHEAD);
    await offer(left, AHEAD);
    expect(await asksOf(listed)).toEqual(['plan']);
    expect(await asksOf(left)).toEqual(['one_shot']);

    const offered = async (f: Household, planOpensAt: Date, site: string) => {
      const result = await offerSignupFromFacts(
        db.database,
        {
          familyId: f.familyId,
          parentUserId: f.parentUserId,
          childId: f.childId,
          now: NOW,
          planOpensAt,
          facts: {
            source: 'chat',
            evidence: 'Winter swim registration opens tomorrow at noon',
            registrationUrl: `https://${site}.example.test/register`,
            sessions: SESSIONS,
            approvedPriceCents: null,
            language: null,
          },
        },
        {
          writer: echoOfferWriter(),
          planWriter: { write: async () => 'Plan text from the model.' },
        },
      );
      if (!result.ok) throw new Error(result.reason);
      const [row] = await db.database
        .select({ planOpensAt: schema.authorizedSignupOffers.planOpensAt })
        .from(schema.authorizedSignupOffers)
        .where(eq(schema.authorizedSignupOffers.id, result.offerId));
      return row?.planOpensAt?.toISOString() ?? null;
    };
    expect(await offered(listed, AHEAD, 'other-rec')).toBe(AHEAD.toISOString());
    expect(await offered(left, AHEAD, 'other-rec')).toBeNull();
    // A registration already open: the plan lane runs it now, only for a listed family.
    const opened = new Date(NOW.getTime() - 60 * 60_000);
    expect(await offered(listed, opened, 'open-rec')).toBe(NOW.toISOString());
    expect(await offered(left, opened, 'open-rec')).toBeNull();
  });
});

describe('the payment switch, BROWSER_USE_SIGNUP_PAYMENT_FAMILIES', () => {
  async function bound(f: Household) {
    const offerId = await planned(f);
    await storeProviderSession(db.database, {
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      providerHost: HOST,
      storageState: { cookies: [{ name: 'SID', value: 'c', domain: `.${HOST}` }] },
      capturedAt: new Date(NOW.getTime() - 60 * 60_000),
    });
    await db.database.insert(schema.authorizedSignupTerms).values({
      offerId,
      familyId: f.familyId,
      childId: f.childId,
      parentUserId: f.parentUserId,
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
        sessions: [
          {
            sessionId: 'sat-0900',
            rates: [{ rate: 'resident', cents: 9800 }],
            tax: 'included',
            source: 'course_model',
          },
        ],
      },
      approved: {
        v: 1,
        sessions: [
          {
            sessionId: 'sat-0900',
            program: { courseIds: ['c-1'], name: 'Preschool Swim' },
            startsAt: SESSIONS[0]?.startsAt ?? '',
            sharesDate: false,
            amount: { kind: 'exact', cents: [9800], currency: 'cad', plusTax: null },
          },
        ],
        quantity: 1,
        maxCents: 10000,
        countsAgainstSeason: false,
        seasonKey: null,
        hold: null,
      },
      approvingMessageId: `msg-plan-${offerId}`,
      approvedAt: new Date(NOW.getTime() - 20 * 60 * 60_000),
    });
    return offerId;
  }

  async function armed(env: Record<string, string>) {
    await db.database.delete(schema.authorizedSignupOffers);
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const listed = await household();
    const left = await household();
    vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_FAMILIES', listed.familyId);
    const plans = { listed: await bound(listed), left: await bound(left) };
    const inputs: BrowserUsePlanInput[] = [];
    await runDueSignupPlans(
      db.database,
      { now: NOW },
      {
        runner: {
          run: async (input) => {
            inputs.push(input);
            return {
              outcome: 'needs_human',
              detail: 'payment_off',
              choiceIndex: 0,
              liveViewUrl: null,
              checkoutUrl: null,
              holdExpiresAt: null,
              cartTotalCents: 9800,
              confirmationNumber: null,
              opensAt: null,
              amountChargedCents: null,
              runId: 'run-1',
              sessionId: null,
              costUsd: null,
              sessionCostUsd: '0.010000',
              browserId: null,
              charged: 'nothing',
            };
          },
          release: async () => null,
          settlePayment: async () => {
            throw new Error('no payment under way');
          },
        },
        notifyParent: async () => 'sent',
      },
    );
    const armedFor = (offerId: string) =>
      inputs.find((input) => input.correlationId === offerId)?.paymentEnabled;
    return { listed: armedFor(plans.listed), left: armedFor(plans.left) };
  }

  it('arms the card for listed families only, and never while the switch or hardening is off', async () => {
    const base = { REGISTRATION_PREFLIGHT_ENABLED: 'true' };
    expect(
      await armed({
        ...base,
        BROWSER_USE_SIGNUP_PAYMENT_ENABLED: 'true',
        BROWSER_USE_SIGNUP_HARDENING_ENABLED: 'true',
      }),
    ).toEqual({ listed: true, left: false });
    expect(
      await armed({
        ...base,
        BROWSER_USE_SIGNUP_PAYMENT_ENABLED: '',
        BROWSER_USE_SIGNUP_HARDENING_ENABLED: 'true',
      }),
    ).toEqual({ listed: false, left: false });
    expect(
      await armed({
        ...base,
        BROWSER_USE_SIGNUP_PAYMENT_ENABLED: 'true',
        BROWSER_USE_SIGNUP_HARDENING_ENABLED: '',
      }),
    ).toEqual({ listed: false, left: false });
  });
});
