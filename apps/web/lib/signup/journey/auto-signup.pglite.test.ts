import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from '../flag';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from '../plan/flag';
import { runDueSignupPlans } from '../plan/run';
import type { PortalWall } from './fake-portal';
import { Journey, PLAN_NOTICE, TAKEOVER_NOTICE, TAKEOVER_UNFINISHED } from './harness.fixture';

/**
 * VIL-877 / VIL-825 PR 12 · the auto-registration journey against a fake portal.
 * No Browser Use call, no model call, no parent-text matching. SMS code and captcha
 * resume are expected to fail until VIL-897 confirms the queued turn.
 */
const NOW = new Date('2026-12-02T15:00:00.000Z');

let db: TestDb;
const open: Journey[] = [];

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('LINQ_FROM_E164', '+12025550142');
  vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
  vi.stubEnv('TAKEOVER_LINK_ENABLED', 'true');
  vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', '');
  vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', '');
  vi.stubEnv('PROVIDER_CREDENTIALS_ENABLED', '');
  vi.stubEnv('REGISTRATION_MONTHLY_SPEND_CAP_ENABLED', '');
  const real = globalThis.fetch.bind(globalThis);
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const host = hostOf(input);
    if (host.startsWith('127.0.0.1') || host === 'localhost') return real(input, init);
    return Promise.resolve(new Response('blocked', { status: 599 }));
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(open.splice(0).map((journey) => journey.close()));
  await db.database
    .update(schema.authorizedSignupOffers)
    .set({ status: 'handed_back', planResume: null, planLeaseUntil: null })
    .where(eq(schema.authorizedSignupOffers.status, 'submitting'));
  await db.database.update(schema.authorizedSignupOffers).set({ browserUseCostUsd: null });
  await db.database.delete(schema.browserUseSpend);
});

async function start(walls: readonly PortalWall[]) {
  const journey = await Journey.open(db.database, { walls, now: NOW });
  open.push(journey);
  return journey;
}

function hostOf(input: RequestInfo | URL): string {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(raw).hostname;
  } catch {
    return 'unparsed';
  }
}

describe.sequential('auto-signup journey', () => {
  it('stays dark while the plan flag is off', async () => {
    vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, '');
    const result = await runDueSignupPlans(
      db.database,
      { now: NOW },
      {
        runner: {
          run: () => {
            throw new Error('a dark plan lane started a run');
          },
          release: async () => null,
          settlePayment: () => {
            throw new Error('a dark plan lane settled a payment');
          },
        },
        notifyParent: async () => 'sent',
      },
    );
    expect(result).toEqual({ skipped: 'flag_off', plans: [] });
  });

  it('reaches checkout and queues the handoff, without paying', async () => {
    const journey = await start([]);
    const swept = await journey.sweep();
    expect(swept.skipped).toBeNull();
    expect(swept.plans[0]).toMatchObject({ outcome: 'needs_human', detail: 'no_saved_card' });
    expect(await journey.offerState()).toMatchObject({
      status: 'handed_back',
      charged: 'nothing',
      confirmed: false,
    });
    const keys = await journey.templateKeys();
    expect(keys).toContain(PLAN_NOTICE);
    expect(keys).not.toContain(TAKEOVER_NOTICE);
    expect(journey.liveViewQueued()).toBe(true);
    expect(journey.paidSkills()).toEqual([]);
    expect(journey.browser.tasks.length).toBeGreaterThan(0);
    const queued = await journey.messages();
    expect(queued).toContainEqual(
      expect.objectContaining({ id: journey.offerMessageId, direction: 'out', status: 'queued' }),
    );
    expect(queued).toContainEqual(
      expect.objectContaining({ id: journey.yesMessageId, direction: 'out', status: 'queued' }),
    );
    const steps = await journey.audits();
    expect(steps).toContainEqual(expect.objectContaining({ step: 'offer' }));
    expect(steps).toContainEqual(expect.objectContaining({ step: 'plan_checkout' }));
    expect(steps).toContainEqual(
      expect.objectContaining({
        step: 'plan_finished',
        detail: 'no_saved_card',
        charged: 'nothing',
      }),
    );
    expect(steps.some((step) => step.step === 'plan_payment')).toBe(false);
  }, 20_000);

  it('parks a sign-in on the takeover link, then hands checkout back', async () => {
    const journey = await start(['sign_in']);
    const parked = await journey.sweep();
    expect(parked.plans[0]).toMatchObject({ outcome: 'checkpointed', phase: 'takeover' });
    expect(await journey.templateKeys()).toContain(TAKEOVER_NOTICE);
    expect(journey.takeoverCode().length).toBeGreaterThan(0);
    expect(await journey.audits()).toContainEqual(
      expect.objectContaining({ step: 'plan_takeover', purpose: 'sign_in' }),
    );
    await journey.finishStep();
    expect(await journey.audits()).toContainEqual(
      expect.objectContaining({ step: 'plan_takeover_done' }),
    );
    const done = await journey.sweep();
    expect(done.plans[0]).toMatchObject({ outcome: 'needs_human', detail: 'no_saved_card' });
    expect(await journey.offerState()).toMatchObject({
      status: 'handed_back',
      charged: 'nothing',
      confirmed: false,
    });
    expect(await journey.templateKeys()).toContain(PLAN_NOTICE);
    expect(journey.liveViewQueued()).toBe(true);
    expect(journey.paidSkills()).toEqual([]);
  }, 20_000);

  it('parks an SMS code on the takeover link', async () => {
    const journey = await start(['code']);
    const parked = await journey.sweep();
    expect(parked.plans[0]).toMatchObject({ outcome: 'checkpointed', phase: 'takeover' });
    expect(await journey.templateKeys()).toContain(TAKEOVER_NOTICE);
    expect(await journey.audits()).toContainEqual(
      expect.objectContaining({ step: 'plan_takeover', purpose: 'code' }),
    );
  }, 20_000);

  // VIL-897 · the queued resume stays pending after the parent finishes an SMS code,
  // so this sweep times out instead of reaching checkout. The assertion is the
  // behaviour once that turn is confirmed.
  it.fails(
    'resumes an SMS code through to checkout',
    async () => {
      const journey = await start(['code']);
      await journey.sweep();
      await journey.finishStep();
      const done = await journey.sweep();
      expect(done.plans[0], 'VIL-897').toMatchObject({
        outcome: 'needs_human',
        detail: 'no_saved_card',
      });
      expect(await journey.offerState()).toMatchObject({ charged: 'nothing', confirmed: false });
      expect(journey.paidSkills()).toEqual([]);
    },
    20_000,
  );

  it('parks a captcha on the takeover link', async () => {
    const journey = await start(['captcha']);
    const parked = await journey.sweep();
    expect(parked.plans[0]).toMatchObject({ outcome: 'checkpointed', phase: 'takeover' });
    expect(await journey.templateKeys()).toContain(TAKEOVER_NOTICE);
    expect(await journey.audits()).toContainEqual(
      expect.objectContaining({ step: 'plan_takeover', purpose: 'captcha' }),
    );
  }, 20_000);

  // VIL-897 · same pending resume after a captcha.
  it.fails(
    'resumes a captcha through to checkout',
    async () => {
      const journey = await start(['captcha']);
      await journey.sweep();
      await journey.finishStep();
      const done = await journey.sweep();
      expect(done.plans[0], 'VIL-897').toMatchObject({
        outcome: 'needs_human',
        detail: 'no_saved_card',
      });
      expect(await journey.offerState()).toMatchObject({ charged: 'nothing', confirmed: false });
      expect(journey.paidSkills()).toEqual([]);
    },
    20_000,
  );

  it('lets an abandoned takeover lapse without paying', async () => {
    const journey = await start(['sign_in']);
    const parked = await journey.sweep();
    expect(parked.plans[0]).toMatchObject({ outcome: 'checkpointed', phase: 'takeover' });
    const expires = await journey.takeoverExpiresAt();
    const lapsed = await journey.sweep(new Date(expires.getTime() + 1000));
    expect(lapsed.plans[0]).toMatchObject({
      outcome: 'needs_human',
      detail: 'takeover_unfinished',
    });
    const keys = await journey.templateKeys();
    // The lapse queues the unfinished close. end() is told, so it does not queue a plan notice too.
    expect(keys).toContain(TAKEOVER_UNFINISHED);
    expect(keys).not.toContain(PLAN_NOTICE);
    expect(await journey.offerState()).toMatchObject({
      status: 'handed_back',
      charged: 'nothing',
      confirmed: false,
    });
    expect(await journey.audits()).toContainEqual(
      expect.objectContaining({ step: 'plan_takeover_lapsed' }),
    );
    expect(journey.paidSkills()).toEqual([]);
  }, 20_000);

  it('stops before a run when the spend reserve is already reached', async () => {
    const journey = await start([]);
    await journey.seedPriorSpend();
    const swept = await journey.sweep();
    expect(swept.plans[0]).toMatchObject({ outcome: 'error', detail: 'spend_reserve_reached' });
    expect(await journey.templateKeys()).toContain(PLAN_NOTICE);
    expect(await journey.offerState()).toMatchObject({
      status: 'handed_back',
      charged: 'nothing',
      confirmed: false,
    });
    expect(journey.browser.tasks).toEqual([]);
    expect(journey.paidSkills()).toEqual([]);
    expect(journey.liveViewQueued()).toBe(false);
  }, 20_000);
});
