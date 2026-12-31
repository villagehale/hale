import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { browserUseApi } from './browser-use/client';
import type { BrowserUseEngineDeps } from './browser-use/engine';
import {
  type BrowserUsePlanInput,
  releasePlanRun,
  runBrowserUsePlanSignup,
} from './browser-use/plan-engine';
import { recordBrowserUseProfile, storeProviderSession } from './browser-use/vault';
import { PROVIDER_CREDENTIALS_ENABLED_ENV } from './credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from './credentials/kms';
import { saveProviderCredentials } from './credentials/store';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from './flag';
import { PAYMENT_HANDOFF_ENABLED_ENV } from './payment-handoff/flag';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from './plan/flag';
import { createPlanNotifier } from './plan/notice';
import { type PlanRunDeps, runDueSignupPlans } from './plan/run';
import { approveSignupPlan } from './plan/store';
import { recordSignupOffer } from './store';

/**
 * Prod 2026-12-30 22:52 HST. The offer opened on ca.apm.activecommunities.com/toronto.
 * The saved sign-in was on anc. Checkout landed on
 * anc.ca.apm.activecommunities.com/toronto/newcart/checkout. The page witness
 * required an exact hostname, so the run ended payee_mismatch and no payment
 * handoff was minted.
 */

const NOW = new Date('2026-12-31T08:52:00.000Z');
const CATALOG_HOST = 'ca.apm.activecommunities.com';
const ANC_HOST = 'anc.ca.apm.activecommunities.com';
const CATALOG_URL = `https://${CATALOG_HOST}/toronto/activity/search/detail/219213`;
const CHECKOUT = `https://${ANC_HOST}/toronto/newcart/checkout`;
const OTHER_ORG = `https://${ANC_HOST}/mississauga/newcart/checkout`;
const LOOKALIKE = 'https://ca.apm.activecommunities.com.evil.example/toronto/newcart/checkout';
const LIVE = 'https://live.browser-use.com/s/fixture-live-view-token';
const KEY = Buffer.alloc(32, 5).toString('base64');
const SESSIONS = [
  {
    id: '219213-wed',
    label: 'Young Artist Wed',
    startsAt: '2027-01-06T21:00:00.000Z',
    endsAt: '2027-01-06T22:00:00.000Z',
    full: false,
    priceCents: 6372,
  },
];

let db: TestDb;
let seq = 0;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
  vi.stubEnv(PAYMENT_HANDOFF_ENABLED_ENV, 'true');
  vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', 'true');
  vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', '');
  vi.stubEnv('SIGNUP_PATH_SCOPE_ENABLED', '');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
  vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, 'true');
  vi.stubEnv(PROVIDER_CREDENTIALS_MASTER_KEY_ENV, KEY);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function torontoPlan(storedHost: string) {
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 104, undefined, NOW);
  seq += 1;
  const phone = `+1416555${String(800 + seq).padStart(4, '0')}`;
  await db.database.insert(schema.parentChannels).values({
    userId: seeded.parentUserId,
    familyId: seeded.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: NOW,
  });
  const offer = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: 'young-artist-payee',
    activityLabel: 'Young Artist',
    registrationUrl: CATALOG_URL,
    sessions: SESSIONS,
    approvedPriceCents: 6372,
    planOpensAt: NOW,
    planAlreadyOpen: true,
    now: new Date(NOW.getTime() - 60_000),
  });
  if (!offer.ok) throw new Error(offer.reason);
  // Prod still holds catalog-host rows. The run has to read them as this site.
  await db.database
    .update(schema.authorizedSignupOffers)
    .set({ providerHost: CATALOG_HOST, registrationUrl: CATALOG_URL })
    .where(eq(schema.authorizedSignupOffers.id, offer.id));
  const approved = await approveSignupPlan(db.database, {
    offerId: offer.id,
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    messageId: `msg-payee-${seq}`,
    choiceIds: ['219213-wed'],
    maxPriceCents: 6372,
    opensAt: NOW,
    waiverAccepted: true,
    alreadyOpen: true,
    now: new Date(NOW.getTime() - 30_000),
  });
  expect(approved).toEqual({ ok: true });
  const stored = await storeProviderSession(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    providerHost: storedHost,
    storageState: { cookies: [{ name: 'SID', value: 'c', domain: `.${ANC_HOST}` }] },
    capturedAt: new Date(NOW.getTime() - 60 * 60_000),
  });
  expect(stored.ok).toBe(true);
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
    profileId: 'profile-toronto',
    parentUserId: session?.parentUserId as string,
    capturedAt: session?.capturedAt as Date,
  });
  if (storedHost === CATALOG_HOST) {
    await db.database
      .update(schema.providerSignupSessions)
      .set({ providerHost: CATALOG_HOST })
      .where(eq(schema.providerSignupSessions.familyId, seeded.familyId));
  }
  await saveProviderCredentials(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    providerHost: storedHost,
    username: 'toronto-parent',
    password: 'saved-pass',
    now: NOW,
  });
  if (storedHost === CATALOG_HOST) {
    await db.database
      .update(schema.providerSignupCredentials)
      .set({ providerHost: CATALOG_HOST })
      .where(eq(schema.providerSignupCredentials.familyId, seeded.familyId));
  }
  return { ...seeded, childId, offerId: offer.id };
}

function engine(tab: string) {
  const created: string[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace('/api/v4', '');
    if (init.method === 'POST' && path === '/runs') {
      created.push(String(JSON.parse(String(init.body)).task).split('\n')[0] ?? '');
      return Response.json({ id: `run-${created.length}`, sessionId: 'bu-session-1' });
    }
    const index = /^\/runs\/run-(\d+)/.exec(path)?.[1];
    if (index && path.endsWith('/status')) return Response.json({ status: 'completed' });
    if (index && path.endsWith('/events')) {
      return Response.json({
        events: [
          {
            id: 1,
            type: 'browser.ready',
            data: { live_view_url: LIVE, browser_session_id: 'browser-1' },
          },
        ],
        nextAfter: null,
      });
    }
    if (index) {
      return Response.json({
        id: `run-${index}`,
        status: 'completed',
        sessionId: 'bu-session-1',
        output: {
          outcome: 'reached_checkout',
          detail: 'none',
          choice_index: 0,
          checkout_url: tab,
          cart_total_cents: 6372,
          cart_currency: 'cad',
          hold_minutes: 5,
          saved_card_on_file: true,
          security_code_required: false,
          payment_details_entered: false,
        },
        error: null,
        totalCostUsd: '0.0400',
      });
    }
    if (path === '/sessions/bu-session-1/cost') {
      return Response.json({ sessionId: 'bu-session-1', totalCostUsd: '0.060000' });
    }
    if (path.startsWith('/browsers/') || path === '/browsers') {
      return Response.json({
        id: 'browser-1',
        solveCaptchas: true,
        cdpUrl: 'wss://cdp.browser-use.test/payee',
      });
    }
    if (path === '/profiles' || path.startsWith('/profiles/')) {
      return Response.json({ id: 'profile-toronto' });
    }
    throw new Error(`unexpected ${init.method} ${path}`);
  };
  const deps: BrowserUseEngineDeps = {
    api: browserUseApi({ apiKey: 'test-key', fetch: fetchImpl as never }),
    seeder: { seed: async () => undefined },
    loadTask: async (skill) => `# skill ${skill}`,
    sleep: async () => undefined,
    now: () => NOW,
    connect: async () =>
      ({
        contexts: () => [{ pages: () => [{ url: () => tab }] }],
        close: async () => undefined,
      }) as never,
  };
  const runner: PlanRunDeps['runner'] = {
    run: (input: BrowserUsePlanInput) => runBrowserUsePlanSignup(input, deps),
    release: (resume) => releasePlanRun(resume, deps),
    settlePayment: async () => {
      throw new Error('no payment under way');
    },
  };
  return { runner, created };
}

function notifier() {
  return createPlanNotifier(db.database, {
    writer: { write: async () => 'checkout is ready' },
    paymentWriter: { write: async () => ({ status: 'written', text: 'pay on the city page' }) },
    transport: {
      send: async () => ({ providerMessageId: 'prov-payee' }),
    } as unknown as ChannelTransport,
    now: () => NOW,
  });
}

async function attempts(offerId: string) {
  return db.database
    .select({
      status: schema.paymentAttempts.status,
      providerHost: schema.paymentAttempts.providerHost,
    })
    .from(schema.paymentAttempts)
    .where(eq(schema.paymentAttempts.offerId, offerId));
}

describe('a catalog offer, an anc sign-in, and anc checkout', () => {
  it('reaches a payment handoff with no payee mismatch', async () => {
    const family = await torontoPlan(ANC_HOST);
    const run = engine(CHECKOUT);
    const result = await runDueSignupPlans(
      db.database,
      { now: NOW },
      { runner: run.runner, notifyParent: notifier() },
    );
    const finished = result.plans.find((plan) => plan.offerId === family.offerId);
    expect(finished).toMatchObject({
      outcome: 'needs_human',
      detail: 'payment_off',
    });
    expect(finished && 'detail' in finished ? finished.detail : null).not.toBe('payee_mismatch');
    expect(await attempts(family.offerId)).toEqual([{ status: 'ready', providerHost: ANC_HOST }]);
  });

  it('reads a stored catalog-host sign-in and still hands off payment', async () => {
    const family = await torontoPlan(CATALOG_HOST);
    const run = engine(CHECKOUT);
    const result = await runDueSignupPlans(
      db.database,
      { now: NOW },
      { runner: run.runner, notifyParent: notifier() },
    );
    expect(result.plans.find((plan) => plan.offerId === family.offerId)).toMatchObject({
      outcome: 'needs_human',
      detail: 'payment_off',
    });
    expect(await attempts(family.offerId)).toHaveLength(1);
  });

  it.each([
    ['another org', OTHER_ORG],
    ['a lookalike domain', LOOKALIKE],
  ])('%s does not hand off payment', async (_case, tab) => {
    const family = await torontoPlan(ANC_HOST);
    const run = engine(tab);
    const result = await runDueSignupPlans(
      db.database,
      { now: NOW },
      { runner: run.runner, notifyParent: notifier() },
    );
    expect(result.plans.find((plan) => plan.offerId === family.offerId)).toMatchObject({
      detail: 'payee_mismatch',
    });
    expect(await attempts(family.offerId)).toEqual([]);
  });
});
