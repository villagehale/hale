import { type Database, schema } from '@hale/db';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetPosthogClientsForTests } from '~/lib/analytics/posthog-node';
import { decodeBatch, ours } from '~/lib/analytics/posthog-wire.testkit';
import { hashFamilyId, resetAnalyticsAbsenceLogForTests } from '~/lib/analytics/server-capture';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { CLAIM_EPOCH } from '~/lib/monitoring/failure-page';
import type { OpsPageOutcome } from '~/lib/monitoring/ops-slack';
import { sentSignupText } from '~/lib/signup/sent-text.fixture';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { browserUseApi } from './browser-use/client';
import type { BrowserUseEngineDeps, BrowserUseSignupResult } from './browser-use/engine';
import {
  releasePlanRun,
  runBrowserUsePlanSignup,
  settleBrowserUsePlanPayment,
} from './browser-use/plan-engine';
import { recordBrowserUseProfile, storeProviderSession } from './browser-use/vault';
import { PLAN_LEASE_MS, type PlanSignupRunner, runDueSignupPlans } from './plan/run';
import { approveSignupPlan } from './plan/store';
import { runAuthorizedSignup } from './run';
import {
  PARENT_FINISH_WAIT_MS,
  RUN_SETTLE_MS,
  SIGNUP_RUN_FINISHED_ROUTE,
  SIGNUP_WEEK_ROUTE,
  captureSignupRun,
  composeSignupWeek,
  postSignupWeek,
  recordSignupRuns,
  signupCity,
  signupRunEventUuid,
  signupWeek,
} from './run-record';
import { askStamp, recordSignupOffer } from './store';
import { echoOutcomeWriter, stubConsentReader } from './test-models';
import type { PageSnapshot, SignupBrowser } from './types';

/**
 * VIL-871 · one `signup_run_finished` per run, from the rows the run wrote. The sweep is the
 * real one, on the real plan engine behind a scripted Browser Use; PostHog and Slack are a
 * scripted `fetch`. A process that dies stops at one statement or call, and none after it runs.
 * Invented hosts, names and numbers only.
 */

const MIN = 60_000;
const NOW = new Date('2026-12-01T11:58:00.000Z');
const OPENS = new Date('2026-12-01T12:00:00.000Z');
const RECORD_AT = new Date(NOW.getTime() + 3 * 60 * MIN);
const HOST = 'cityofmarkham.perfectmind.com';
const PLAN_URL = `https://${HOST}/Clients/BookMe4LandingPages/CoursesLandingPage`;
const PH_HOST = 'https://ph.example.test';
const OPS_WEBHOOK = 'https://hooks.slack.test/ops-fixture';
const LIVE_VIEW = 'https://live.browser-use.com/s/fixture-live-view-token';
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
  checkout_url: `https://${HOST}/Checkout`,
  cart_total_cents: 9800,
  cart_currency: 'cad',
  hold_minutes: 5,
  saved_card_on_file: true,
  security_code_required: false,
  payment_details_entered: false,
  cart_read: CART_READ,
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

let db: TestDb;
let phones = 0;

interface Wired {
  uuid: string;
  event: string;
  distinct_id: string;
  timestamp: string;
  properties: Record<string, unknown>;
}
const wire = { status: 200, events: [] as Wired[], bodies: [] as string[], slack: [] as string[] };

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('SIGNUP_RUN_RECORD_ENABLED', 'true');
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test');
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_HOST', PH_HOST);
  vi.stubEnv('POSTHOG_HOST', '');
  vi.stubEnv('POSTHOG_PROJECT_API_KEY', '');
  vi.stubEnv('POSTHOG_ID_SALT', 'salt-fixture');
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('OPS_SLACK_WEBHOOK_URL', OPS_WEBHOOK);
  vi.stubEnv('AUTHORIZED_SIGNUP_ENABLED', 'on');
  vi.stubEnv('REGISTRATION_PLAN_RUN_ENABLED', 'true');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
  vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', '');
  vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', 'true');
  vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', 'true');
  // Path scope is its own flag. These proofs keep today's checkout URL.
  vi.stubEnv('SIGNUP_PATH_SCOPE_ENABLED', '');
  resetPosthogClientsForTests();
  resetAnalyticsAbsenceLogForTests();
  wire.status = 200;
  wire.events = [];
  wire.bodies = [];
  wire.slack = [];
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    const href = String(url);
    if (href.startsWith(PH_HOST)) {
      if (wire.status !== 200) return new Response('', { status: wire.status });
      const decoded = decodeBatch(init);
      wire.bodies.push(decoded.text);
      wire.events.push(...(decoded.events as unknown as Wired[]));
      return new Response('{}', { status: 200 });
    }
    if (href === OPS_WEBHOOK) {
      wire.slack.push(JSON.parse(String(init?.body)).text);
      return new Response('ok', { status: 200 });
    }
    throw new Error(`unexpected fetch ${href}`);
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetPosthogClientsForTests();
});

/** A process that lives through `limit` statements and calls, and runs none after them. */
class Life {
  private done = 0;
  ended = false;
  readonly database: Database;

  constructor(private readonly limit = Number.POSITIVE_INFINITY) {
    this.database = drizzle(this.mortal(db.client) as never, {
      schema,
      casing: 'snake_case',
    }) as unknown as Database;
  }

  get steps(): number {
    return this.done;
  }

  step(): void {
    if (this.done >= this.limit) this.ended = true;
    if (this.ended) throw new Error('the process has ended');
    this.done += 1;
  }

  end(): never {
    this.ended = true;
    throw new Error('the process has ended');
  }

  private mortal(client: object): object {
    return new Proxy(client, {
      get: (target, key) => {
        const value = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        if (key === 'query' || key === 'exec') {
          return async (text: string, ...rest: unknown[]) => {
            this.step();
            return value.call(target, text, ...rest);
          };
        }
        if (key === 'transaction') {
          return (work: (tx: object) => Promise<unknown>) =>
            value.call(target, (tx: object) => work(this.mortal(tx)));
        }
        return value.bind(target);
      },
    });
  }
}

/** Browser Use outlives every process: a run started by one sweep answers the next. */
function fakeBrowserUse(first: Record<string, unknown> = AT_CHECKOUT) {
  const skills: string[] = [];
  const answer = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace('/api/v4', '');
    const method = init.method ?? 'GET';
    if (method === 'POST' && path === '/runs') {
      skills.push(String(JSON.parse(String(init.body)).task).split('\n')[0] ?? '');
      return Response.json({ id: `run-${skills.length}`, sessionId: 'bu-session-1' });
    }
    const index = /^\/runs\/run-(\d+)/.exec(path)?.[1];
    const skill = index ? skills[Number(index) - 1] : undefined;
    if (skill && path.endsWith('/status')) return Response.json({ status: 'completed' });
    if (skill && path.endsWith('/events')) {
      const data = { live_view_url: LIVE_VIEW, browser_session_id: 'browser-1' };
      return Response.json({ events: [{ id: 1, type: 'browser.ready', data }], nextAfter: null });
    }
    if (skill && path.endsWith('/cancel')) return Response.json({ status: 'cancelled' });
    if (skill) {
      const output = skill.includes('plan-signup')
        ? first
        : skill.includes('checkout-review')
          ? REVIEWED
          : PAID_ANSWER;
      return Response.json({
        id: `run-${index}`,
        status: 'completed',
        sessionId: 'bu-session-1',
        output,
        error: null,
        totalCostUsd: '0.0400',
      });
    }
    if (path === '/sessions/bu-session-1/cost') {
      return Response.json({ sessionId: 'bu-session-1', totalCostUsd: '0.060000' });
    }
    // VIL-880: every browser says its captcha solver is off. VIL-825 PR 5 reads its tabs over CDP.
    if (path.startsWith('/browsers/')) {
      return Response.json({ solveCaptchas: true, cdpUrl: 'wss://cdp.example.test/fixture' });
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return {
    skills,
    /** `dieOn` ends the process at the first call it names, before that call is made. */
    runner(
      life: Life,
      now: Date,
      dieOn?: (method: string, path: string) => boolean,
    ): PlanSignupRunner {
      const engine: BrowserUseEngineDeps = {
        api: browserUseApi({
          apiKey: 'test-key',
          fetch: async (url, init) => {
            if (dieOn?.(init.method ?? 'GET', new URL(url).pathname)) life.end();
            life.step();
            return answer(url, init);
          },
        }),
        seeder: null,
        loadTask: async (skill) => `# skill ${skill}`,
        sleep: async () => undefined,
        now: () => now,
        // VIL-825 PR 5: the browser is on the registration link's own host, one tab.
        connect: async () =>
          ({
            contexts: () => [{ pages: () => [{ url: () => PLAN_URL }] }],
            close: async () => undefined,
          }) as never,
      };
      return {
        run: (input) => runBrowserUsePlanSignup(input, engine),
        release: (resume) => releasePlanRun(resume, engine),
        settlePayment: (input) => settleBrowserUsePlanPayment(input, engine),
      };
    },
  };
}

async function household(name = 'Ada') {
  const seeded = await seedFamily(db.database);
  phones += 1;
  const phone = `+1202555${String(100 + (phones % 100)).padStart(4, '0')}`;
  // A hundred fixture numbers for every household this file makes: an older test's lets go.
  await db.database
    .delete(schema.parentChannels)
    .where(eq(schema.parentChannels.phoneE164Hash, phoneBlindIndex(phone)));
  await db.database.insert(schema.parentChannels).values({
    userId: seeded.parentUserId,
    familyId: seeded.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(NOW.getTime() - 30 * 24 * 60 * MIN),
  });
  const childId = await seedChild(db.database, seeded.familyId, name, 40, undefined, NOW);
  return { ...seeded, childId, phone };
}

type Household = Awaited<ReturnType<typeof household>>;

/** A plan due now, bound to the terms Hale read, on a saved login with its browser profile. */
async function boundPlan(url = PLAN_URL, cents = 9800) {
  const f = await household();
  const stored = await recordSignupOffer(db.database, {
    familyId: f.familyId,
    childId: f.childId,
    parentUserId: f.parentUserId,
    activityKey: 'swim-preschool',
    registrationUrl: url,
    sessions: SESSIONS,
    approvedPriceCents: null,
    now: new Date(NOW.getTime() - 24 * 60 * MIN),
  });
  if (!stored.ok) throw new Error(stored.reason);
  const messageId = `msg-plan-${stored.id}`;
  expect(
    await approveSignupPlan(db.database, {
      offerId: stored.id,
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      messageId,
      choiceIds: ['sat-0900'],
      maxPriceCents: 10000,
      opensAt: OPENS,
      waiverAccepted: true,
      now: new Date(NOW.getTime() - 20 * 60 * MIN),
    }),
  ).toEqual({ ok: true });
  const host = new URL(url).hostname;
  const capturedAt = new Date(NOW.getTime() - 60 * MIN);
  const session = await storeProviderSession(db.database, {
    familyId: f.familyId,
    parentUserId: f.parentUserId,
    providerHost: host,
    storageState: { cookies: [{ name: 'SID', value: 'c', domain: `.${host}` }] },
    capturedAt,
  });
  if (!session.ok) throw new Error(session.reason);
  await recordBrowserUseProfile(db.database, {
    sessionRowId: session.id,
    profileId: 'profile-1',
    parentUserId: f.parentUserId,
    capturedAt,
  });
  await db.database.insert(schema.authorizedSignupTerms).values({
    offerId: stored.id,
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
          rates: [{ rate: 'resident', cents }],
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
          amount:
            cents === 0
              ? { kind: 'free' }
              : { kind: 'exact', cents: [cents], currency: 'cad', plusTax: null },
        },
      ],
      quantity: 1,
      maxCents: 10000,
      countsAgainstSeason: false,
      seasonKey: null,
      hold: null,
    },
    approvingMessageId: messageId,
    approvedAt: new Date(NOW.getTime() - 20 * 60 * MIN),
  });
  return { ...f, offerId: stored.id };
}

async function offerRow(offerId: string) {
  const [row] = await db.database
    .select()
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, offerId));
  return row;
}

/** A sweep on this process. A death ends it where it stood. */
async function sweep(
  life: Life,
  at: Date,
  service: ReturnType<typeof fakeBrowserUse>,
  dieOn?: (method: string, path: string) => boolean,
) {
  try {
    await runDueSignupPlans(
      life.database,
      { now: at },
      {
        runner: service.runner(life, at, dieOn),
        notifyParent: async () => {
          life.step();
          return 'sent';
        },
        prep: {
          writer: { write: async () => ({ bubbles: ['A text the model wrote.'], card: null }) },
          deliver: async () => {
            life.step();
            return 'sent';
          },
        },
      },
    );
  } catch (err) {
    if (!life.ended) throw err;
  }
}

/** Later sweeps until the plan has ended, as the minute cron would. */
async function sweepsAfter(offerId: string, service: ReturnType<typeof fakeBrowserUse>) {
  for (let lease = 1; lease <= 3; lease += 1) {
    const status = (await offerRow(offerId))?.status;
    if (status === 'completed' || status === 'handed_back') return;
    await sweep(new Life(), new Date(NOW.getTime() + lease * (PLAN_LEASE_MS + MIN)), service);
  }
}

/**
 * Audit rows, send times and bookings take the database's clock; the run's other times are this
 * test's. Moved back together, they keep their order and end just before `to`. `since` moves
 * only what was written from that real instant on.
 */
async function onTheTestClock(familyId: string, at: { since?: Date; to?: Date } = {}) {
  const back = Date.now() - (at.to ?? NOW).getTime();
  const since = (at.since ?? new Date(0)).toISOString();
  const move = (table: string, column: string) =>
    db.database.execute(
      sql`update ${sql.identifier(table)} set ${sql.identifier(column)} = ${sql.identifier(column)} - make_interval(secs => ${back / 1000}) where family_id = ${familyId} and ${sql.identifier(column)} >= ${since}::timestamptz`,
    );
  await move('audit_log', 'occurred_at');
  await move('authorized_signup_offers', 'last_asked_at');
  await move('activity_bookings', 'created_at');
}

async function startedKey(offerId: string): Promise<string> {
  const [started] = await db.database
    .select({ id: schema.auditLog.id })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.targetId, offerId),
        sql`${schema.auditLog.after}->>'step' = 'plan_started'`,
      ),
    );
  if (!started) throw new Error('no plan_started row');
  return started.id;
}

async function booking(f: Household, messageId: string, providerHost: string) {
  const [integration] = await db.database
    .insert(schema.integrations)
    .values({ familyId: f.familyId, userId: f.parentUserId, provider: 'gmail', status: 'active' })
    .onConflictDoNothing()
    .returning({ id: schema.integrations.id });
  const [existing] = integration
    ? [integration]
    : await db.database
        .select({ id: schema.integrations.id })
        .from(schema.integrations)
        .where(eq(schema.integrations.familyId, f.familyId));
  await db.database.insert(schema.activityBookings).values({
    familyId: f.familyId,
    parentUserId: f.parentUserId,
    integrationId: existing?.id ?? '',
    messageId,
    providerHost,
    title: 'Preschool Swim',
    firstSessionAt: new Date('2027-01-09T14:00:00.000Z'),
  });
}

function sentFor(familyId: string): Wired[] {
  const id = hashFamilyId(familyId);
  return wire.events.filter((event) => event.distinct_id === id);
}

const record = (now = RECORD_AT) =>
  recordSignupRuns(db.database, { now }, { capture: captureSignupRun });

describe('a plan run is sent to PostHog once, however its sweep ends', () => {
  it('a completed run: one event, from the rows, with its run uuid and end time', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const service = fakeBrowserUse();
    const f = await boundPlan();
    await sweep(new Life(), NOW, service);
    expect((await offerRow(f.offerId))?.status).toBe('completed');
    await onTheTestClock(f.familyId);

    expect(await record()).toEqual({ skipped: null, ended: 1, emitted: 1, failed: 0 });
    expect(await record(new Date(RECORD_AT.getTime() + 3 * MIN))).toMatchObject({ emitted: 0 });
    const [event, ...more] = sentFor(f.familyId);
    expect(more).toEqual([]);
    expect(event?.event).toBe('signup_run_finished');
    expect(ours(event?.properties ?? {})).toEqual({
      lane: 'plan',
      mode: 'auto',
      provider_host: HOST,
      provider_hint: 'perfectmind',
      vendor: 'xplor_perfectmind',
      city: 'markham',
      outcome: 'completed',
      stop_reason: 'none',
      last_stage: 'confirmed',
      result: 'confirmed',
      minutes: 0,
      browser_cost_usd: 0.06,
      payment_path: 'saved_card',
      parent_told: true,
    });
    const key = await startedKey(f.offerId);
    expect(event?.uuid).toBe(signupRunEventUuid(key));
    const claims = await db.database
      .select({ count: schema.rateLimits.count })
      .from(schema.rateLimits)
      .where(
        and(
          eq(schema.rateLimits.route, SIGNUP_RUN_FINISHED_ROUTE),
          eq(schema.rateLimits.identifier, key),
        ),
      );
    expect(claims).toEqual([{ count: 1 }]);
  });

  it('kills the sweep at every statement and call: each run is still one event', async () => {
    const counted = new Life();
    await db.database.delete(schema.authorizedSignupOffers);
    await boundPlan();
    await sweep(counted, NOW, fakeBrowserUse());
    const steps = counted.steps;
    expect(steps).toBeGreaterThan(20);

    const results = new Map<string, number>();
    for (let at = 0; at < steps; at += 1) {
      await db.database.delete(schema.authorizedSignupOffers);
      const service = fakeBrowserUse();
      const f = await boundPlan();
      await sweep(new Life(at), NOW, service);
      await sweepsAfter(f.offerId, service);
      expect((await offerRow(f.offerId))?.status, `died at ${at}`).not.toBe('submitting');
      await onTheTestClock(f.familyId);
      await record();
      await record(new Date(RECORD_AT.getTime() + 3 * MIN));
      const sent = sentFor(f.familyId);
      expect(sent, `died at ${at}`).toHaveLength(1);
      const result = String(sent[0]?.properties.result);
      results.set(result, (results.get(result) ?? 0) + 1);
    }
    // Every death ends in a recorded result; the deaths before payment end unconfirmed.
    expect(
      [...results.keys()].every((r) => ['confirmed', 'handed_to_parent', 'failed'].includes(r)),
    ).toBe(true);
    expect(results.get('confirmed')).toBeGreaterThan(0);
    expect((results.get('handed_to_parent') ?? 0) + (results.get('failed') ?? 0)).toBeGreaterThan(
      0,
    );
  }, 600_000);

  it('kills the record sweep at every statement and send: still one event, and the claim lands', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const f = await boundPlan();
    await sweep(new Life(), NOW, fakeBrowserUse());
    await onTheTestClock(f.familyId);
    const capture = (life: Life) => async (run: Parameters<typeof captureSignupRun>[0]) => {
      life.step();
      const outcome = await captureSignupRun(run);
      life.step();
      return outcome;
    };
    const counted = new Life();
    await recordSignupRuns(counted.database, { now: RECORD_AT }, { capture: capture(counted) });
    const steps = counted.steps;
    expect(steps).toBeGreaterThan(3);

    for (let at = 0; at < steps; at += 1) {
      await db.database
        .delete(schema.rateLimits)
        .where(eq(schema.rateLimits.route, SIGNUP_RUN_FINISHED_ROUTE));
      wire.events = [];
      const life = new Life(at);
      await recordSignupRuns(life.database, { now: RECORD_AT }, { capture: capture(life) }).catch(
        (err: unknown) => {
          if (!life.ended) throw err;
        },
      );
      // A claim in flight is a process that died after two minutes: the next sweep takes it over.
      await record(new Date(RECORD_AT.getTime() + 3 * MIN));
      await record(new Date(RECORD_AT.getTime() + 6 * MIN));
      expect(new Set(sentFor(f.familyId).map((e) => e.uuid)).size, `died at ${at}`).toBe(1);
      const claims = await db.database
        .select({ count: schema.rateLimits.count })
        .from(schema.rateLimits)
        .where(eq(schema.rateLimits.route, SIGNUP_RUN_FINISHED_ROUTE));
      expect(claims, `died at ${at}`).toEqual([{ count: 1 }]);
    }
  }, 300_000);

  it('a run handed to the parent waits for a booking an hour, then is sent as theirs to finish', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', '');
    const handed = await boundPlan();
    // Neither is this run finished: one booking from before it, one from another provider.
    await booking(handed, 'gmail-before', 'perfectmind.com');
    await sweep(new Life(), NOW, fakeBrowserUse());
    await booking(handed, 'gmail-elsewhere', 'amilia.com');
    await onTheTestClock(handed.familyId);
    expect((await offerRow(handed.offerId))?.status).toBe('handed_back');

    expect(await record(new Date(NOW.getTime() + RUN_SETTLE_MS + MIN))).toMatchObject({ ended: 0 });
    expect(await record(new Date(NOW.getTime() + PARENT_FINISH_WAIT_MS + MIN))).toMatchObject({
      emitted: 1,
    });
    expect(ours(sentFor(handed.familyId)[0]?.properties ?? {})).toMatchObject({
      outcome: 'needs_human',
      stop_reason: 'payment_off',
      result: 'handed_to_parent',
      failure_reason: 'payment',
      last_stage: 'spending_cap',
      payment_path: 'takeover',
      parent_told: true,
    });

    // A booking email from that provider after the run: the parent finished it, sent at once.
    await db.database.delete(schema.authorizedSignupOffers);
    const finished = await boundPlan();
    await sweep(new Life(), NOW, fakeBrowserUse());
    await booking(finished, 'gmail-booking-1', 'perfectmind.com');
    await onTheTestClock(finished.familyId);
    await record(new Date(NOW.getTime() + RUN_SETTLE_MS + MIN));
    expect(ours(sentFor(finished.familyId)[0]?.properties ?? {})).toMatchObject({
      result: 'finished_by_parent',
      failure_reason: 'payment',
    });
  });

  it('a run whose sweep died is sent by the sweep that finds it ended, never while its plan runs', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const service = fakeBrowserUse();
    const f = await boundPlan();
    await sweep(
      new Life(),
      NOW,
      service,
      (method, path) => method === 'GET' && path.endsWith('/status'),
    );
    expect((await offerRow(f.offerId))?.status).toBe('submitting');
    await onTheTestClock(f.familyId);
    // Quiet past the settle wait and its lease out, but the plan is still running.
    expect(await record(new Date(NOW.getTime() + RUN_SETTLE_MS + MIN))).toMatchObject({
      ended: 0,
    });

    const mark = new Date();
    const resumedAt = new Date(NOW.getTime() + PLAN_LEASE_MS + MIN);
    await sweep(new Life(), resumedAt, service);
    expect((await offerRow(f.offerId))?.status).toBe('completed');
    await onTheTestClock(f.familyId, { since: mark, to: resumedAt });
    await record();
    const sent = sentFor(f.familyId);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.uuid).toBe(signupRunEventUuid(await startedKey(f.offerId)));
    expect(ours(sent[0]?.properties ?? {})).toMatchObject({
      outcome: 'completed',
      result: 'confirmed',
    });
  });

  it('a run another sweep posted while this one ran is not sent again', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const first = await boundPlan();
    await sweep(new Life(), NOW, fakeBrowserUse());
    const second = await boundPlan();
    await sweep(new Life(), NOW, fakeBrowserUse());
    for (const f of [first, second]) await onTheTestClock(f.familyId);
    const secondKey = await startedKey(second.offerId);
    const capture: typeof captureSignupRun = async (run) => {
      if (run.familyId === first.familyId) {
        await db.database.insert(schema.rateLimits).values({
          identifier: secondKey,
          route: SIGNUP_RUN_FINISHED_ROUTE,
          windowStart: CLAIM_EPOCH,
          count: 1,
        });
      }
      return captureSignupRun(run);
    };
    expect(await recordSignupRuns(db.database, { now: RECORD_AT }, { capture })).toMatchObject({
      ended: 2,
      emitted: 1,
    });
    expect(sentFor(first.familyId)).toHaveLength(1);
    expect(sentFor(second.familyId)).toEqual([]);
  });

  it('a run a later claim of the same plan replaced is not the one that completed or parked', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const f = await boundPlan();
    const step = (minutesAgo: number, after: Record<string, unknown>, plan = f) =>
      db.database.insert(schema.auditLog).values({
        familyId: plan.familyId,
        actor: plan.parentUserId,
        actionTaken: 'authorized_signup_step',
        targetTable: 'authorized_signup_offers',
        targetId: plan.offerId,
        occurredAt: new Date(NOW.getTime() - minutesAgo * MIN),
        after,
      });
    // The first claim died with no run id stored; unhardened, a later sweep ran the plan again.
    const started = {
      step: 'plan_started',
      mode: 'auto',
      opensAt: OPENS.toISOString(),
      host: HOST,
    };
    await step(40, started);
    await step(20, started);
    await step(19, {
      step: 'plan_finished',
      outcome: 'completed',
      detail: 'none',
      confirmed: true,
      notice: 'sent',
      holdExpiresAt: null,
    });
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ status: 'completed', updatedAt: new Date(NOW.getTime() - 19 * MIN) })
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    await record();
    expect(
      sentFor(f.familyId).map((event) => [event.properties.outcome, event.properties.result]),
    ).toEqual([
      ['sweep_died', 'failed'],
      ['completed', 'confirmed'],
    ]);

    // The same, where the later run parked the plan on a choice the site no longer offers.
    await db.database.delete(schema.authorizedSignupOffers);
    const p = await boundPlan();
    await step(40, started, p);
    await step(20, started, p);
    await step(19, { step: 'plan_parked', kind: 'options_mismatch' }, p);
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({
        status: 'planned',
        planAvailability: { kind: 'options_mismatch' },
        updatedAt: new Date(NOW.getTime() - 19 * MIN),
      })
      .where(eq(schema.authorizedSignupOffers.id, p.offerId));
    await record();
    expect(
      sentFor(p.familyId).map((event) => [event.properties.outcome, event.properties.result]),
    ).toEqual([
      ['sweep_died', 'failed'],
      ['options_mismatch', 'handed_to_parent'],
    ]);
  });

  it('a run that failed is sent as failed, and a parked one as handed to the parent', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const failed = await boundPlan();
    const broken = { ...AT_CHECKOUT, outcome: 'error', detail: 'page_error', choice_index: null };
    await sweep(new Life(), NOW, fakeBrowserUse(broken));
    await onTheTestClock(failed.familyId);
    await record();
    expect(ours(sentFor(failed.familyId)[0]?.properties ?? {})).toMatchObject({
      outcome: 'error',
      stop_reason: 'page_error',
      result: 'failed',
      failure_reason: 'page_changed',
      payment_path: 'none',
    });

    await db.database.delete(schema.authorizedSignupOffers);
    const parked = await boundPlan();
    const mismatch = {
      ...AT_CHECKOUT,
      outcome: 'options_mismatch',
      choice_index: null,
      site_choices: [
        {
          id: 'nov-21',
          label: 'Nov 21',
          starts_at: '2026-11-21',
          price_cents: 12000,
          waitlist: false,
          billing_note: null,
          provider_email: null,
        },
      ],
    };
    await sweep(new Life(), NOW, fakeBrowserUse(mismatch));
    expect((await offerRow(parked.offerId))?.status).toBe('planned');
    await onTheTestClock(parked.familyId);
    await record();
    expect(ours(sentFor(parked.familyId)[0]?.properties ?? {})).toMatchObject({
      outcome: 'options_mismatch',
      result: 'handed_to_parent',
      failure_reason: 'page_changed',
    });
  });

  it('a run longer than a day that resumed is one event, keyed on its claim, through eight days of sweeps', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const f = await boundPlan();
    const HOUR = 60 * MIN;
    const step = (hours: number, after: Record<string, unknown>) =>
      db.database.insert(schema.auditLog).values({
        familyId: f.familyId,
        actor: f.parentUserId,
        actionTaken: 'authorized_signup_step',
        targetTable: 'authorized_signup_offers',
        targetId: f.offerId,
        occurredAt: new Date(NOW.getTime() + hours * HOUR),
        after,
      });
    await step(0, { step: 'plan_started', mode: 'auto', opensAt: OPENS.toISOString(), host: HOST });
    await step(1, { step: 'plan_checkpointed', phase: 'signup' });
    await step(30, { step: 'plan_resumed', phase: 'signup', held: true, host: HOST });
    await step(31, {
      step: 'plan_finished',
      outcome: 'completed',
      detail: 'none',
      confirmed: true,
      notice: 'sent',
      holdExpiresAt: null,
    });
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ status: 'completed', updatedAt: new Date(NOW.getTime() + 31 * HOUR) })
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    for (let hours = 31; hours <= 31 + 8 * 24; hours += 1) {
      await record(new Date(NOW.getTime() + hours * HOUR));
    }
    const sent = sentFor(f.familyId);
    expect(sent.map((event) => event.uuid)).toEqual([
      signupRunEventUuid(await startedKey(f.offerId)),
    ]);
    expect(ours(sent[0]?.properties ?? {})).toMatchObject({ result: 'confirmed', minutes: 1860 });
  });
});

describe('a plan whose family leaves REGISTRATION_PLAN_RUN_FAMILIES', () => {
  async function stepsOf(offerId: string) {
    const rows = await db.database
      .select({ after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.targetId, offerId));
    return rows.map((row) => row.after as Record<string, unknown>);
  }

  it('a payment under way is still read and settled, the parent told and the run sent once; a plan that never started is not claimed', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const service = fakeBrowserUse();
    const paying = await boundPlan();
    vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', paying.familyId);
    // The process dies once the payment run is going: the card may be charged.
    await sweep(
      new Life(),
      NOW,
      service,
      (method, path) => method === 'GET' && /\/runs\/run-3(\/|$)/.test(path),
    );
    expect((await offerRow(paying.offerId))?.planResume).toMatchObject({
      phase: 'paying',
      runId: 'run-3',
    });
    const idle = await boundPlan();

    // A rollback takes both families off the list.
    vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', 'aaaaaaaa-1111-4111-8111-111111111111');
    await sweep(new Life(), new Date(NOW.getTime() + PLAN_LEASE_MS + MIN), service);
    expect((await offerRow(paying.offerId))?.status).toBe('completed');
    const steps = await stepsOf(paying.offerId);
    expect(steps.filter((row) => row.step === 'plan_payment')).toEqual([
      expect.objectContaining({ amountChargedCents: 9800 }),
    ]);
    expect(steps.filter((row) => row.step === 'plan_finished')).toEqual([
      expect.objectContaining({ outcome: 'completed', notice: 'sent' }),
    ]);
    expect((await offerRow(idle.offerId))?.status).toBe('planned');
    expect((await stepsOf(idle.offerId)).map((row) => row.step)).not.toContain('plan_started');
    expect(service.skills).toHaveLength(3);

    await onTheTestClock(paying.familyId);
    await record();
    expect(sentFor(paying.familyId).map((event) => event.properties.result)).toEqual(['confirmed']);
  });

  /** A plan whose signup run is going when its sweep dies; then the next sweep, on or off the list. */
  async function carried(input: {
    listed: boolean;
    cents?: number;
    first?: Record<string, unknown>;
  }) {
    await db.database.delete(schema.authorizedSignupOffers);
    const service = fakeBrowserUse(input.first);
    const f = await boundPlan(PLAN_URL, input.cents);
    vi.stubEnv('REGISTRATION_FREE_CHECKOUT_FAMILIES', f.familyId);
    vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', f.familyId);
    await sweep(
      new Life(),
      NOW,
      service,
      (method, path) => method === 'GET' && /\/runs\/run-1(\/|$)/.test(path),
    );
    expect((await offerRow(f.offerId))?.planResume).toMatchObject({
      phase: 'signup',
      runId: 'run-1',
    });
    if (!input.listed) {
      vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', 'aaaaaaaa-1111-4111-8111-111111111111');
    }
    await sweep(new Life(), new Date(NOW.getTime() + PLAN_LEASE_MS + MIN), service);
    return {
      skills: service.skills.length,
      status: (await offerRow(f.offerId))?.status,
      finished: (await stepsOf(f.offerId)).filter((row) => row.step === 'plan_finished'),
    };
  }

  it('a run carried off the list finishes only what is under way: it stops at checkout for the parent, with no review and no payment run', async () => {
    const off = await carried({ listed: false });
    expect(off.skills).toBe(1);
    expect(off.status).toBe('handed_back');
    expect(off.finished).toEqual([
      expect.objectContaining({ outcome: 'needs_human', detail: 'payment_off', notice: 'sent' }),
    ]);
    // Control: on the list, the same run is reviewed and paid.
    const on = await carried({ listed: true });
    expect(on.skills).toBe(3);
    expect(on.status).toBe('completed');
  });

  it('a free order carried off the list is not completed either', async () => {
    vi.stubEnv('REGISTRATION_FREE_CHECKOUT_ENABLED', 'true');
    const free = { ...AT_CHECKOUT, cart_total_cents: 0 };
    const off = await carried({ listed: false, cents: 0, first: free });
    expect(off.skills).toBe(1);
    expect(off.finished).toEqual([expect.objectContaining({ detail: 'payment_off' })]);
    // Control: on the list, the free order's review starts.
    expect((await carried({ listed: true, cents: 0, first: free })).skills).toBeGreaterThan(1);
  });

  it('a payment whose run id was never stored is settled as unknown off the list, and never paid again', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const service = fakeBrowserUse();
    const paying = await boundPlan();
    vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', paying.familyId);
    // Dies as the payment run is created: its create may have reached Browser Use.
    await sweep(
      new Life(),
      NOW,
      service,
      (method, path) => method === 'POST' && path.endsWith('/runs') && service.skills.length === 2,
    );
    expect((await offerRow(paying.offerId))?.planResume).toMatchObject({
      phase: 'paying',
      runId: null,
    });

    vi.stubEnv('REGISTRATION_PLAN_RUN_FAMILIES', 'aaaaaaaa-1111-4111-8111-111111111111');
    await sweep(new Life(), new Date(NOW.getTime() + PLAN_LEASE_MS + MIN), service);
    expect((await offerRow(paying.offerId))?.status).not.toBe('submitting');
    expect((await stepsOf(paying.offerId)).filter((row) => row.step === 'plan_finished')).toEqual([
      expect.objectContaining({ outcome: 'needs_human', notice: 'sent' }),
    ]);
    expect(service.skills).toHaveLength(2);
  });
});

describe('a one-shot run is sent once, whichever way it ends', () => {
  const SAFE: PageSnapshot = {
    href: 'http://127.0.0.1/register',
    captcha: false,
    confirmed: false,
    priceCents: [],
    formText: '',
    waitingRoom: false,
    controls: [
      {
        name: 'child_first_name',
        type: 'text',
        required: true,
        label: 'Child first name',
        autocomplete: null,
        options: [],
      },
      {
        name: 'parent_email',
        type: 'email',
        required: true,
        label: 'Parent email',
        autocomplete: null,
        options: [],
      },
      {
        name: 'postal_code',
        type: 'text',
        required: true,
        label: 'Postal code',
        autocomplete: null,
        options: [],
      },
      {
        name: 'session',
        type: 'select',
        required: true,
        label: 'Session',
        autocomplete: null,
        options: [{ value: 'tue-1630', label: 'Tue 4:30', disabled: false }],
      },
    ],
  };
  const CHECKOUT: BrowserUseSignupResult = {
    outcome: 'reached_checkout',
    detail: 'none',
    liveViewUrl: LIVE_VIEW,
    checkoutUrl: 'https://anc.ca.apm.activecommunities.com/toronto/checkout',
    holdExpiresAt: new Date(NOW.getTime() + 10 * MIN),
    cartTotalCents: 9800,
    confirmationNumber: null,
    opensAt: null,
    amountChargedCents: null,
    runId: 'run-fixture',
    sessionId: 'bu-session-fixture',
    costUsd: '0.0243',
    sessionCostUsd: null,
    browserId: null,
  };
  const ACTIVENET = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/123';

  async function asked(url: string) {
    const f = await household();
    await db.database
      .update(schema.families)
      .set({ postalCode: 'Z9Z9Z9' })
      .where(eq(schema.families.id, f.familyId));
    const stored = await recordSignupOffer(db.database, {
      familyId: f.familyId,
      childId: f.childId,
      parentUserId: f.parentUserId,
      activityKey: 'swim-parent-tot',
      registrationUrl: url,
      sessions: [
        {
          id: 'tue-1630',
          label: 'Tue 4:30',
          startsAt: '2026-12-08T21:30:00.000Z',
          endsAt: '2026-12-08T22:15:00.000Z',
          full: false,
          priceCents: null,
        },
      ],
      approvedPriceCents: null,
      now: NOW,
    });
    if (!stored.ok) throw new Error(stored.reason);
    const keep = await askStamp(db.database, {
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      offerIds: [stored.id],
    })();
    await keep(await sentSignupText(db.database, f));
    const session = await storeProviderSession(db.database, {
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      providerHost: new URL(url).hostname,
      storageState: {
        cookies: [{ name: 'JSESSIONID', value: 'c', domain: '.activecommunities.com' }],
      },
      capturedAt: new Date(NOW.getTime() - 60 * MIN),
    });
    expect(session.ok).toBe(true);
    return { ...f, offerId: stored.id };
  }

  async function yes(
    f: Household & { offerId: string },
    deps: Parameters<typeof runAuthorizedSignup>[2],
    database: Database = db.database,
  ) {
    const [inbound] = await db.database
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
    const result = await runAuthorizedSignup(
      database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'Yes, sign us up',
        inboundChannelMessageId: inbound?.id ?? null,
        existingThread: true,
        now: NOW,
      },
      { consentReader: stubConsentReader(), outcomeWriter: echoOutcomeWriter(), ...deps },
    );
    // The router's send of the reply, as it brackets it.
    const keep = await result.stamp?.();
    await keep?.(await sentSignupText(db.database, f));
    return result;
  }

  function browser(life?: Life): SignupBrowser {
    return {
      async open() {
        if (life) life.end();
        let submitted = false;
        return {
          snapshot: async () => (submitted ? { ...SAFE, confirmed: true } : SAFE),
          fill: async () => {},
          select: async () => {},
          continue: async () => {},
          submit: async () => {
            submitted = true;
          },
          close: async () => {},
        };
      },
    };
  }

  it('completed, handed back, failed and killed: one event each, sent once the turn is quiet', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const completed = await asked('http://127.0.0.1/register');
    expect((await yes(completed, { browser: browser() })).outcome).toBe('completed');

    vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', 'true');
    const handed = await asked(ACTIVENET);
    const handBack = vi.fn(async () => CHECKOUT);
    expect((await yes(handed, { browserUseSignup: { run: handBack } })).outcome).toBe(
      'reached_checkout',
    );
    const failed = await asked(ACTIVENET);
    const fail = vi.fn(async () => ({
      ...CHECKOUT,
      outcome: 'error' as const,
      detail: 'run_failed' as const,
      liveViewUrl: null,
      holdExpiresAt: null,
      sessionCostUsd: '0.050000',
    }));
    expect((await yes(failed, { browserUseSignup: { run: fail } })).outcome).toBe('error');

    vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', '');
    const killed = await asked('http://127.0.0.1/register');
    const life = new Life();
    await expect(yes(killed, { browser: browser(life) }, life.database)).rejects.toThrow(
      'the process has ended',
    );
    expect((await offerRow(killed.offerId))?.status).toBe('submitting');
    for (const f of [completed, handed, failed, killed]) await onTheTestClock(f.familyId);

    // Nothing while a turn could still be writing: the router sends its reply after its last row.
    expect(await record(new Date(NOW.getTime() + RUN_SETTLE_MS - MIN))).toMatchObject({
      ended: 0,
    });
    await record(new Date(NOW.getTime() + PARENT_FINISH_WAIT_MS + MIN));
    await record(new Date(NOW.getTime() + PARENT_FINISH_WAIT_MS + 5 * MIN));
    const one = (f: Household) => {
      const sent = sentFor(f.familyId);
      expect(sent).toHaveLength(1);
      return ours(sent[0]?.properties ?? {});
    };
    expect(one(completed)).toMatchObject({
      lane: 'one_shot',
      mode: 'sandbox',
      provider_host: '127.0.0.1',
      vendor: 'other',
      city: 'other',
      outcome: 'completed',
      result: 'confirmed',
      last_stage: 'confirmed',
      payment_path: 'none',
      parent_told: true,
    });
    expect(one(handed)).toMatchObject({
      mode: 'browser_use',
      provider_hint: 'activenet',
      vendor: 'activenet',
      city: 'toronto',
      outcome: 'reached_checkout',
      result: 'handed_to_parent',
      failure_reason: 'payment',
      last_stage: 'checkout',
      payment_path: 'takeover',
      parent_told: true,
      browser_cost_usd: 0.0243,
    });
    expect(one(failed)).toMatchObject({
      outcome: 'error',
      stop_reason: 'run_failed',
      result: 'failed',
      failure_reason: 'other',
      browser_cost_usd: 0.05,
    });
    expect(one(killed)).toMatchObject({
      outcome: 'sweep_died',
      result: 'failed',
      failure_reason: 'timeout',
      last_stage: 'started',
      parent_told: false,
    });
  });

  it('a claim that died before its first row is sent once, keyed on the offer', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const f = await asked('http://127.0.0.1/register');
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ status: 'submitting', updatedAt: NOW })
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    await record();
    await record(new Date(RECORD_AT.getTime() + 3 * MIN));
    const sent = sentFor(f.familyId);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.uuid).toBe(signupRunEventUuid(`offer:${f.offerId}`));
    expect(ours(sent[0]?.properties ?? {})).toMatchObject({
      outcome: 'sweep_died',
      last_stage: 'claimed',
      mode: 'unknown',
    });
  });
});

describe('what the record may carry', () => {
  it('never a name, an email, a phone, a date of birth, a card number or a link', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    const card = '4242424242424242';
    const url = `https://${card}.example.test/register?token=secret-token-1234567890&child=Ada`;
    const f = await boundPlan(url);
    await db.database
      .update(schema.children)
      .set({ name: 'Ada', lastName: 'Lovelace', dateOfBirth: '2022-04-01', dobPrecision: 'exact' })
      .where(eq(schema.children.id, f.childId));
    await db.database
      .update(schema.users)
      .set({ name: 'Grace Hopper', email: 'grace@example.test' })
      .where(eq(schema.users.id, f.parentUserId));
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ activityLabel: "Ada Lovelace's swim, call +12025550188" })
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    await sweep(new Life(), NOW, fakeBrowserUse());
    // Rows a careless writer could leave: every field the record reads, poisoned. A run of its
    // own, after the real one (pglite's clock is in milliseconds; rows can share one).
    await db.database.insert(schema.auditLog).values({
      familyId: f.familyId,
      actor: f.parentUserId,
      actionTaken: 'authorized_signup_step',
      targetTable: 'authorized_signup_offers',
      targetId: f.offerId,
      occurredAt: new Date(Date.now() + 1_000),
      after: {
        step: 'plan_started',
        mode: `${LIVE_VIEW}?token=abc`,
        opensAt: '2022-04-01',
        host: 'grace@example.test',
      },
    });
    await db.database.insert(schema.auditLog).values({
      familyId: f.familyId,
      actor: f.parentUserId,
      actionTaken: 'authorized_signup_step',
      targetTable: 'authorized_signup_offers',
      targetId: f.offerId,
      occurredAt: new Date(Date.now() + 2_000),
      after: {
        step: 'plan_finished',
        outcome: `c${card}`,
        detail: 'Ada Lovelace +12025550188',
        notice: 'sent',
        sessionCostUsd: card,
        holdExpiresAt: null,
      },
    });
    await onTheTestClock(f.familyId);
    const [stored] = await db.database
      .select({ url: schema.authorizedSignupOffers.registrationUrl })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    // Positive control: the poison is in the rows the record reads.
    expect(stored?.url).toContain('token=');
    expect(stored?.url).toContain(card);

    await record();
    const sent = sentFor(f.familyId);
    expect(sent).toHaveLength(2);
    const text = wire.bodies.join('\n');
    for (const leak of [
      'Ada',
      'Lovelace',
      'Grace',
      'Hopper',
      'grace@example.test',
      '2025550188',
      '2022-04-01',
      card,
      'http',
      'token',
      'live.browser-use',
    ]) {
      expect(text, leak).not.toContain(leak);
    }
    expect(ours(sent.at(-1)?.properties ?? {})).toMatchObject({
      provider_host: 'redacted',
      city: 'other',
      outcome: 'unclassified',
      stop_reason: 'unclassified',
      mode: 'unclassified',
    });
  });
});

describe('PostHog', () => {
  it('a send it refuses releases the claim, and the next sweep sends it once', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    await db.database
      .delete(schema.rateLimits)
      .where(eq(schema.rateLimits.route, SIGNUP_RUN_FINISHED_ROUTE));
    const f = await boundPlan();
    await sweep(new Life(), NOW, fakeBrowserUse());
    await onTheTestClock(f.familyId);
    wire.status = 500;
    expect(await record()).toEqual({ skipped: null, ended: 1, emitted: 0, failed: 1 });
    expect(
      await db.database
        .select()
        .from(schema.rateLimits)
        .where(eq(schema.rateLimits.route, SIGNUP_RUN_FINISHED_ROUTE)),
    ).toHaveLength(0);
    wire.status = 200;
    expect(await record()).toMatchObject({ emitted: 1 });
    expect(sentFor(f.familyId)).toHaveLength(1);
  });

  it('sends at most 25 runs a sweep, and the next sweep sends the rest', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    for (let i = 0; i < 26; i += 1) {
      const f = await household();
      const stored = await recordSignupOffer(db.database, {
        familyId: f.familyId,
        childId: f.childId,
        parentUserId: f.parentUserId,
        activityKey: 'swim-preschool',
        registrationUrl: 'http://127.0.0.1/register',
        sessions: SESSIONS,
        approvedPriceCents: null,
        now: NOW,
      });
      if (!stored.ok) throw new Error(stored.reason);
      // A claim that died before its first row: a run of its own.
      await db.database
        .update(schema.authorizedSignupOffers)
        .set({ status: 'submitting', updatedAt: NOW })
        .where(eq(schema.authorizedSignupOffers.id, stored.id));
    }
    expect(await record()).toMatchObject({ emitted: 25, failed: 0 });
    expect(await record(new Date(RECORD_AT.getTime() + MIN))).toMatchObject({ emitted: 1 });
    expect(new Set(wire.events.map((event) => event.uuid)).size).toBe(26);
  });

  it('with no key, nothing is claimed and the runs wait for one', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    await db.database
      .delete(schema.rateLimits)
      .where(eq(schema.rateLimits.route, SIGNUP_RUN_FINISHED_ROUTE));
    const f = await boundPlan();
    await sweep(new Life(), NOW, fakeBrowserUse());
    await onTheTestClock(f.familyId);
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '');
    resetPosthogClientsForTests();
    expect(await record()).toMatchObject({ skipped: 'not_configured', emitted: 0 });
    expect(
      await db.database
        .select()
        .from(schema.rateLimits)
        .where(eq(schema.rateLimits.route, SIGNUP_RUN_FINISHED_ROUTE)),
    ).toHaveLength(0);
  });

  it('flag off, the sweep and the weekly line read nothing and send nothing', async () => {
    vi.stubEnv('SIGNUP_RUN_RECORD_ENABLED', '');
    const dead = new Life(0);
    expect(
      await recordSignupRuns(dead.database, { now: RECORD_AT }, { capture: captureSignupRun }),
    ).toEqual({ skipped: 'flag_off', ended: 0, emitted: 0, failed: 0 });
    const post = vi.fn(async (): Promise<OpsPageOutcome> => 'sent');
    expect(await postSignupWeek(dead.database, { post, now: RECORD_AT })).toBe('flag_off');
    expect(post).not.toHaveBeenCalled();
    expect(wire.events).toEqual([]);
  });
});

describe('the weekly #ops line', () => {
  const MONDAY = new Date('2026-12-07T13:14:00.000Z');

  it('posts last week once, attempts to confirmed by city, vendor and mode, ids only', async () => {
    await db.database.delete(schema.authorizedSignupOffers);
    await db.database
      .delete(schema.rateLimits)
      .where(eq(schema.rateLimits.route, SIGNUP_WEEK_ROUTE));
    const confirmed = await boundPlan();
    await sweep(new Life(), NOW, fakeBrowserUse());
    vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', '');
    const handed = await boundPlan(
      'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/9',
    );
    await sweep(new Life(), new Date(NOW.getTime() + 20 * MIN), fakeBrowserUse());
    for (const f of [confirmed, handed]) await onTheTestClock(f.familyId);

    const post = vi.fn(async (_text: string): Promise<OpsPageOutcome> => 'failed');
    expect(await postSignupWeek(db.database, { post, now: MONDAY })).toBe('failed');
    post.mockImplementation(async () => 'sent');
    expect(await postSignupWeek(db.database, { post, now: MONDAY })).toBe('posted');
    expect(
      await postSignupWeek(db.database, { post, now: new Date(MONDAY.getTime() + 24 * 60 * MIN) }),
    ).toBe('already_posted');
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]?.[0]).toBe(
      [
        'Signups (week from 2026-11-30 UTC): 2 attempts | 1/2 (50%) confirmed | finished by parent 0 | cancelled 0',
        'By platform: activenet 0/1 (0%) | perfectmind 1/1 (100%)',
        'By city: markham 1/1 (100%) | toronto 0/1 (0%)',
        'By vendor: activenet 0/1 (0%) | xplor_perfectmind 1/1 (100%)',
        'By mode: auto 1/2 (50%)',
      ].join('\n'),
    );
  });

  it('a week with no runs still says so', () => {
    expect(composeSignupWeek(signupWeek(new Date('2026-12-09T13:14:00.000Z')), [])).toBe(
      'Signups (week from 2026-11-30 UTC): no runs',
    );
  });

  it('a week is Monday to Monday, UTC, whatever day it is read on', () => {
    for (const day of [
      '2026-12-07T00:00:00.000Z',
      '2026-12-09T13:14:00.000Z',
      '2026-12-13T23:59:00.000Z',
    ]) {
      expect(signupWeek(new Date(day))).toEqual({
        start: new Date('2026-11-30T00:00:00.000Z'),
        end: new Date('2026-12-07T00:00:00.000Z'),
      });
    }
  });
});

describe('the city a site is for, and the run uuid', () => {
  it.each([
    ['cityofmarkham.perfectmind.com', 'https://cityofmarkham.perfectmind.com/x', 'markham'],
    ['townofoakville.perfectmind.com', 'https://townofoakville.perfectmind.com/x', 'oakville'],
    ['haltonhills.perfectmind.com', 'https://haltonhills.perfectmind.com/x', 'halton_hills'],
    ['townofws.perfectmind.com', 'https://townofws.perfectmind.com/x', 'whitchurch_stouffville'],
    [
      'anc.ca.apm.activecommunities.com',
      'https://anc.ca.apm.activecommunities.com/toronto/a',
      'toronto',
    ],
    ['register.whitby.ca', 'https://register.whitby.ca/programs', 'whitby'],
    ['markhamgymnastics.example', 'https://markhamgymnastics.example/x', 'other'],
    ['king.example.test', 'https://king.example.test/x', 'other'],
  ])('%s is %s', (host, url, city) => {
    expect(signupCity(url, host)).toBe(city);
  });

  it('gives one valid uuid per run, and another for another run', () => {
    const uuid = signupRunEventUuid('run-a');
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(signupRunEventUuid('run-a')).toBe(uuid);
    expect(signupRunEventUuid('run-b')).not.toBe(uuid);
  });

  it('settles after the longest a run can be written, and never before a plan lease', () => {
    expect(RUN_SETTLE_MS).toBeGreaterThanOrEqual(PLAN_LEASE_MS);
  });
});
