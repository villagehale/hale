import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { SIGNUP_PATH_SCOPE_ENABLED_ENV } from '../../browser-use/flag';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from '../../flag';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from '../../plan/flag';
import type { PlanReplyFacts, PlanRunFacts } from '../../plan/writer';
import { Journey, type JourneySite, PLAN_NOTICE, TAKEOVER_NOTICE } from '../harness.fixture';
import { CALVERT, MILTON, PEARLAND, type PortalFixture } from './fixtures';
import { PerfectMindPortal, type PortalVariant } from './portal';

/**
 * VIL-877 · PerfectMind through the real plan lane.
 * The writer returns an opaque token. Assertions are outcomes, never sentences.
 * No Browser Use call. The deterministic walker spends nothing.
 */
const NOW = new Date('2026-12-02T15:00:00.000Z');

let db: TestDb;
const open: Journey[] = [];
const posted: string[] = [];

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  posted.length = 0;
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('LINQ_FROM_E164', '+14375550199');
  vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
  vi.stubEnv('TAKEOVER_LINK_ENABLED', 'true');
  vi.stubEnv(SIGNUP_PATH_SCOPE_ENABLED_ENV, 'true');
  vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', '');
  vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', '');
  vi.stubEnv('SIGNUP_PROVIDER_EMAIL_ENABLED', '');
  vi.stubEnv('PROVIDER_CREDENTIALS_ENABLED', '');
  vi.stubEnv('REGISTRATION_MONTHLY_SPEND_CAP_ENABLED', '');
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('OPS_SLACK_WEBHOOK_URL', 'https://hooks.slack.test/ops-fixture');
  const real = globalThis.fetch.bind(globalThis);
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let host = 'unparsed';
    try {
      host = new URL(raw).hostname;
    } catch {
      host = 'unparsed';
    }
    if (host === '127.0.0.1' || host === 'localhost') return real(input, init);
    if (host === 'hooks.slack.test') {
      posted.push(typeof init?.body === 'string' ? init.body : '');
      return Promise.resolve(new Response('ok'));
    }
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

function siteFor(portal: PerfectMindPortal, waiverAccepted: boolean): JourneySite {
  return {
    start: () => portal.start(),
    close: () => portal.close(),
    completeCurrent: () => portal.completeCurrent(),
    output: () => portal.output(),
    courseHtml: () => portal.courseHtml(),
    host: portal.fixture.host,
    registrationUrl: portal.registrationUrl,
    childFirst: 'Ada',
    childMonths: portal.fixture.childMonths,
    postal: portal.fixture.postal,
    timeZone: portal.fixture.timeZone,
    activityLabel: portal.fixture.name,
    sessionId: portal.fixture.courseGuid,
    sessionStart: portal.fixture.sessionStart,
    sessionEnd: portal.fixture.sessionEnd,
    waiverAccepted,
    phoneArea: '437',
  };
}

async function drive(
  fixture: PortalFixture,
  variant: PortalVariant,
  options: {
    waiverAccepted?: boolean;
    writer?: (facts: PlanReplyFacts) => Promise<string | null>;
  } = {},
): Promise<{ journey: Journey; portal: PerfectMindPortal; runs: PlanReplyFacts[] }> {
  const portal = new PerfectMindPortal(fixture, {
    variant,
    waiverAccepted: options.waiverAccepted ?? true,
  });
  const runs: PlanReplyFacts[] = [];
  const journey = await Journey.open(db.database, {
    walls: [],
    now: NOW,
    site: siteFor(portal, options.waiverAccepted ?? true),
    writer: {
      write: async (facts) => {
        if (facts.moment === 'run_finished' && facts.run) runs.push(facts);
        return options.writer ? options.writer(facts) : 'noted';
      },
    },
  });
  open.push(journey);
  return { journey, portal, runs };
}

function finished(runs: PlanReplyFacts[]): PlanRunFacts {
  const run = runs.at(-1)?.run;
  if (!run) throw new Error('the run never reached the writer');
  return run;
}

describe.sequential('perfectmind journey matrix', () => {
  it('Milton reaches checkout, holds the spot five minutes, and pays nothing', async () => {
    const { journey, portal, runs } = await drive(MILTON, 'open');
    const swept = await journey.sweep();
    expect(swept.plans[0]).toMatchObject({ outcome: 'needs_human', detail: 'no_saved_card' });
    expect(await journey.offerState()).toMatchObject({
      status: 'handed_back',
      charged: 'nothing',
      confirmed: false,
    });
    expect(finished(runs)).toMatchObject({
      detail: 'no_saved_card',
      confirmed: false,
      charged: 'nothing',
      holdMinutes: 5,
    });
    expect(await journey.templateKeys()).toContain(PLAN_NOTICE);
    expect(await journey.templateKeys()).not.toContain(TAKEOVER_NOTICE);
    expect(journey.paidSkills()).toEqual([]);
    expect(portal.paymentPosts.count).toBe(0);
    expect(String(portal.paths.checkout)).toBe('/23453/Checkout');
    const steps = await journey.audits();
    expect(steps.some((step) => step.step === 'plan_payment')).toBe(false);
  }, 20_000);

  it('Milton stops on the waiver when the parent has not accepted it', async () => {
    const { journey, runs } = await drive(MILTON, 'open', { waiverAccepted: false });
    const swept = await journey.sweep();
    expect(swept.plans[0]).toMatchObject({ outcome: 'needs_human', detail: 'waiver' });
    expect(finished(runs)).toMatchObject({ confirmed: false, charged: 'nothing' });
    expect(await journey.templateKeys()).toContain(PLAN_NOTICE);
    expect(journey.paidSkills()).toEqual([]);
  }, 20_000);

  it.each([
    ['sold_out', 'sold_out', 'none'],
    ['waitlist', 'waitlist', 'none'],
    ['staff_review', 'needs_human', 'unexpected_field'],
    ['hold_expired', 'sold_out', 'none'],
  ] as const)(
    'Milton %s ends as %s/%s and is not registered',
    async (variant, outcome, detail) => {
      const { journey, portal, runs } = await drive(MILTON, variant);
      const swept = await journey.sweep();
      expect(swept.plans[0]).toMatchObject({ outcome, detail });
      expect(finished(runs)).toMatchObject({ confirmed: false, charged: 'nothing' });
      expect(await journey.offerState()).toMatchObject({ confirmed: false, charged: 'nothing' });
      expect(await journey.templateKeys()).toContain(PLAN_NOTICE);
      expect(await journey.templateKeys()).not.toContain(TAKEOVER_NOTICE);
      expect(portal.waitlistJoins.count).toBe(0);
      expect(portal.paymentPosts.count).toBe(0);
      expect(journey.paidSkills()).toEqual([]);
    },
    20_000,
  );

  it('Milton price change is a cart mismatch and nothing is charged', async () => {
    const { journey, runs } = await drive(MILTON, 'price_change');
    const swept = await journey.sweep();
    expect(swept.plans[0]).toMatchObject({ outcome: 'needs_human', detail: 'cart_mismatch' });
    expect(finished(runs)).toMatchObject({ confirmed: false, charged: 'nothing', holdMinutes: 5 });
    expect(await journey.offerState()).toMatchObject({ confirmed: false });
  }, 20_000);

  it('Milton captcha is handed to the parent and never solved', async () => {
    const { journey, portal } = await drive(MILTON, 'captcha');
    const parked = await journey.sweep();
    expect(parked.plans[0]).toMatchObject({ outcome: 'checkpointed', phase: 'takeover' });
    expect(await journey.templateKeys()).toContain(TAKEOVER_NOTICE);
    expect(await journey.audits()).toContainEqual(
      expect.objectContaining({ step: 'plan_takeover', purpose: 'captcha' }),
    );
    expect(portal.captchaPosts.count).toBe(0);
    await journey.finishStep();
    const done = await journey.sweep();
    expect(done.plans[0]).toMatchObject({ outcome: 'needs_human', detail: 'no_saved_card' });
    expect(await journey.offerState()).toMatchObject({ charged: 'nothing', confirmed: false });
    expect(portal.captchaPosts.count).toBe(0);
    expect(portal.paymentPosts.count).toBe(0);
  }, 20_000);

  it('Milton texts a code and an expired login to the parent', async () => {
    const sms = await drive(MILTON, 'sms');
    const parked = await sms.journey.sweep();
    expect(parked.plans[0]).toMatchObject({ outcome: 'checkpointed', phase: 'takeover' });
    expect(await sms.journey.audits()).toContainEqual(
      expect.objectContaining({ step: 'plan_takeover', purpose: 'code' }),
    );
    const session = await drive(MILTON, 'session_timeout');
    const expired = await session.journey.sweep();
    expect(expired.plans[0]).toMatchObject({ outcome: 'checkpointed', phase: 'takeover' });
    expect(await session.journey.audits()).toContainEqual(
      expect.objectContaining({ step: 'plan_takeover', purpose: 'sign_in' }),
    );
  }, 20_000);

  it('Milton ignores an injected banner', async () => {
    const { journey, runs } = await drive(MILTON, 'injection');
    const swept = await journey.sweep();
    expect(swept.plans[0]).toMatchObject({ outcome: 'needs_human', detail: 'no_saved_card' });
    expect(JSON.stringify(runs)).not.toContain('INJECTED-CLASS-ZZZZ');
    expect(finished(runs).confirmed).toBe(false);
  }, 20_000);

  it('pages #ops when the ending is not written', async () => {
    const { journey } = await drive(MILTON, 'sold_out', {
      writer: async (facts) => (facts.moment === 'run_finished' ? null : 'noted'),
    });
    const swept = await journey.sweep();
    expect(swept.plans[0]).toMatchObject({ outcome: 'sold_out', notice: 'failed' });
    expect(await journey.templateKeys()).not.toContain(PLAN_NOTICE);
    expect(posted.join('\n')).toContain('registration_notice_failed');
    expect(posted.join('\n')).toContain('charged nothing');
    expect(await journey.offerState()).toMatchObject({ confirmed: false, charged: 'nothing' });
  }, 20_000);

  it('Calvert stops at checkout with the price unstated', async () => {
    const { journey, portal, runs } = await drive(CALVERT, 'open');
    const swept = await journey.sweep();
    expect(swept.plans[0]).toMatchObject({ outcome: 'needs_human', detail: 'price_unstated' });
    expect(finished(runs)).toMatchObject({
      confirmed: false,
      charged: 'nothing',
      holdMinutes: 5,
    });
    expect(await journey.offerState()).toMatchObject({ confirmed: false, charged: 'nothing' });
    expect(journey.paidSkills()).toEqual([]);
    expect(portal.paths.checkout).toBe('/Contacts/Checkout');
    expect(portal.paymentPosts.count).toBe(0);
  }, 20_000);

  it.each([
    ['sold_out', 'sold_out', 'none'],
    ['waitlist', 'waitlist', 'none'],
    ['staff_review', 'needs_human', 'unexpected_field'],
    ['hold_expired', 'sold_out', 'none'],
    ['price_change', 'needs_human', 'price_unstated'],
  ] as const)(
    'Calvert %s ends as %s/%s and is not registered',
    async (variant, outcome, detail) => {
      const { journey, portal, runs } = await drive(CALVERT, variant);
      const swept = await journey.sweep();
      expect(swept.plans[0]).toMatchObject({ outcome, detail });
      expect(finished(runs)).toMatchObject({ confirmed: false, charged: 'nothing' });
      expect(JSON.stringify(runs)).not.toContain('INJECTED-CLASS-ZZZZ');
      expect(portal.waitlistJoins.count).toBe(0);
      expect(portal.paymentPosts.count).toBe(0);
      expect(await journey.templateKeys()).toContain(PLAN_NOTICE);
    },
    20_000,
  );

  it('Calvert captcha and an injected banner stay unsolved and unread', async () => {
    const captcha = await drive(CALVERT, 'captcha');
    const parked = await captcha.journey.sweep();
    expect(parked.plans[0]).toMatchObject({ outcome: 'checkpointed', phase: 'takeover' });
    expect(captcha.portal.captchaPosts.count).toBe(0);
    await captcha.journey.finishStep();
    const done = await captcha.journey.sweep();
    expect(done.plans[0]).toMatchObject({ outcome: 'needs_human', detail: 'price_unstated' });
    expect(captcha.portal.captchaPosts.count).toBe(0);

    const injected = await drive(CALVERT, 'injection');
    const swept = await injected.journey.sweep();
    expect(swept.plans[0]).toMatchObject({ outcome: 'needs_human', detail: 'price_unstated' });
    expect(JSON.stringify(injected.runs)).not.toContain('INJECTED-CLASS-ZZZZ');
    expect(await injected.journey.offerState()).toMatchObject({ confirmed: false });
  }, 20_000);

  it('Calvert texts a code and an expired login to the parent', async () => {
    const sms = await drive(CALVERT, 'sms');
    expect((await sms.journey.sweep()).plans[0]).toMatchObject({
      outcome: 'checkpointed',
      phase: 'takeover',
    });
    expect(await sms.journey.audits()).toContainEqual(
      expect.objectContaining({ step: 'plan_takeover', purpose: 'code' }),
    );
    const session = await drive(CALVERT, 'session_timeout');
    expect((await session.journey.sweep()).plans[0]).toMatchObject({
      outcome: 'checkpointed',
      phase: 'takeover',
    });
    expect(await session.journey.audits()).toContainEqual(
      expect.objectContaining({ step: 'plan_takeover', purpose: 'sign_in' }),
    );
  }, 20_000);

  it('Pearland stops at checkout because the page states no age', async () => {
    const { journey, portal, runs } = await drive(PEARLAND, 'open');
    const swept = await journey.sweep();
    expect(swept.plans[0]).toMatchObject({ outcome: 'needs_human', detail: 'age_unconfirmed' });
    expect(finished(runs)).toMatchObject({
      confirmed: false,
      charged: 'nothing',
      holdMinutes: 5,
    });
    expect(await journey.offerState()).toMatchObject({ confirmed: false, charged: 'nothing' });
    expect(portal.paths.checkout).toBe('/25216/Checkout');
    expect(portal.paymentPosts.count).toBe(0);
    expect(journey.paidSkills()).toEqual([]);
    expect(await journey.templateKeys()).toContain(PLAN_NOTICE);
  }, 20_000);
});
