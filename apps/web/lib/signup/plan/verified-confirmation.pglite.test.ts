import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { CALENDAR_EVENTS_SCOPE } from '~/lib/integrations/google-write-flag';
import {
  type ReminderRunDeps,
  defaultReminderRunDeps,
  runReminderCron,
} from '~/lib/loop/reminders/run';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import type { BrowserUsePlanInput, BrowserUsePlanResult } from '../browser-use/plan-engine';
import { recordBrowserUseProfile, storeProviderSession } from '../browser-use/vault';
import { SIGNUP_VERIFIED_CONFIRMATION_ENABLED_ENV } from '../flag';
import { recordSignupOffer } from '../store';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from './flag';
import { createPlanNotifier } from './notice';
import { type PlanRunDeps, runDueSignupPlans } from './run';
import { approveSignupPlan } from './store';

const captureMaskedReceipt = vi.hoisted(() => vi.fn());

vi.mock('../browser-use/receipt', async (actual) => ({
  ...(await actual<typeof import('../browser-use/receipt')>()),
  captureMaskedReceipt,
}));

const NOW = new Date('2026-12-01T11:58:00.000Z');
const SOON = new Date(NOW.getTime() + 36 * 60 * 60_000).toISOString();
const HOST = 'register.example-rec.test';
const URL = `https://${HOST}/register`;
const SESSION = {
  id: 'sun-1000',
  label: 'Preschool Swim Sun 10:00',
  startsAt: SOON,
  endsAt: new Date(NOW.getTime() + 37 * 60 * 60_000).toISOString(),
  full: false,
  priceCents: 9800,
};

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

const RECEIPT = {
  ok: true as const,
  receipt: {
    png: Buffer.from('png'),
    sha256: 'abc',
    bytes: 3,
    kept: ['confirmation number'],
  },
};

let db: TestDb;
let phoneSeq = 0;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  captureMaskedReceipt.mockReset();
  captureMaskedReceipt.mockResolvedValue(RECEIPT);
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('OPS_SLACK_WEBHOOK_URL', 'https://hooks.slack.test/ops-fixture');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function stubOps(): string[] {
  const posted: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
    if (url === 'https://hooks.slack.test/ops-fixture') {
      posted.push(JSON.parse(init?.body ?? '{}').text as string);
    }
    return new Response('ok', { status: 200 });
  });
  return posted;
}

async function familyWithPlan() {
  const seeded = await seedFamily(db.database);
  phoneSeq += 1;
  const phone = `+1202555${String(200 + phoneSeq).padStart(4, '0')}`;
  await db.database.insert(schema.parentChannels).values({
    userId: seeded.parentUserId,
    familyId: seeded.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(NOW.getTime() - 30 * 24 * 60 * 60_000),
  });
  await db.database
    .update(schema.users)
    .set({ timezone: 'America/Toronto' })
    .where(eq(schema.users.id, seeded.parentUserId));
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
  const offer = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: 'swim-preschool',
    registrationUrl: URL,
    sessions: [SESSION],
    approvedPriceCents: null,
    now: new Date(NOW.getTime() - 24 * 60 * 60_000),
  });
  if (!offer.ok) throw new Error(offer.reason);
  const approved = await approveSignupPlan(db.database, {
    offerId: offer.id,
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    messageId: `msg-${offer.id}`,
    choiceIds: [SESSION.id],
    maxPriceCents: 10000,
    opensAt: new Date('2026-12-01T12:00:00.000Z'),
    waiverAccepted: true,
    now: new Date(NOW.getTime() - 20 * 60 * 60_000),
  });
  if (!approved.ok) throw new Error('plan was not approved');
  await storeProviderSession(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    providerHost: HOST,
    storageState: { cookies: [{ name: 'SID', value: 'c', domain: `.${HOST}` }] },
    capturedAt: new Date(NOW.getTime() - 60 * 60_000),
  });
  return { ...seeded, childId, offerId: offer.id };
}

function runnerCallingPage(result: BrowserUsePlanResult) {
  const run = vi.fn(async (input: BrowserUsePlanInput) => {
    await input.onStep({
      step: 'checkout',
      choiceIndex: result.choiceIndex ?? 0,
      cartTotalCents: 9800,
    });
    const cap = await input.checkSpendingCap(9800);
    if (!cap.ok) {
      return { ...result, outcome: 'needs_human' as const, detail: 'spending_cap' as const };
    }
    if (input.onConfirmed && result.confirmationNumber) {
      await input.onConfirmed({
        browserId: 'browser-1',
        confirmationNumber: result.confirmationNumber,
        amountChargedCents: result.amountChargedCents,
        choiceIndex: result.choiceIndex,
        waitUntil: new Date(NOW.getTime() + 60_000),
        getCdpUrl: async () => 'ws://127.0.0.1/devtools',
      });
    }
    return result;
  });
  const value: PlanRunDeps['runner'] = {
    run,
    release: async () => null,
    settlePayment: async () => {
      throw new Error('no payment');
    },
  };
  return { run, runner: value };
}

function deps(runner: PlanRunDeps['runner']) {
  const notices: Parameters<PlanRunDeps['notifyParent']>[0][] = [];
  const depsValue: PlanRunDeps = {
    runner,
    autoHosts: [HOST],
    notifyParent: async (notice) => {
      notices.push(notice);
      return 'sent';
    },
  };
  return { deps: depsValue, notices };
}

describe('a registration is confirmed from the provider page (VIL-873)', () => {
  it('flag off: a confirmation number still confirms, and no booking is written', async () => {
    vi.stubEnv(SIGNUP_VERIFIED_CONFIRMATION_ENABLED_ENV, '');
    const family = await familyWithPlan();
    const { runner } = runnerCallingPage(PAID);
    const wired = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, wired.deps);
    expect(captureMaskedReceipt).not.toHaveBeenCalled();
    expect(wired.notices[0]).toMatchObject({
      outcome: 'completed',
      confirmationNumber: 'R-55120',
    });
    const bookings = await db.database
      .select({ id: schema.activityBookings.id })
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.familyId, family.familyId));
    expect(bookings).toEqual([]);
  });

  it('flag off: a confirmed plan deletes the portal login and sends no email', async () => {
    vi.stubEnv(SIGNUP_VERIFIED_CONFIRMATION_ENABLED_ENV, '');
    const family = await familyWithPlan();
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
      profileId: 'profile-plan',
      parentUserId: session?.parentUserId as string,
      capturedAt: session?.capturedAt as Date,
    });
    const calls: { method: string; url: string }[] = [];
    vi.stubEnv('BROWSER_USE_API_KEY', 'test-key');
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const target = String(url);
      calls.push({ method: init?.method ?? 'GET', url: target });
      if (target.startsWith('https://api.browser-use.com/') && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      throw new Error('unexpected fetch');
    });
    const { runner } = runnerCallingPage(PAID);
    const wired = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, wired.deps);
    expect(wired.notices[0]).toMatchObject({
      outcome: 'completed',
      confirmationNumber: 'R-55120',
    });
    expect(calls).toEqual([
      {
        method: 'DELETE',
        url: 'https://api.browser-use.com/api/v4/profiles/profile-plan',
      },
    ]);
    const sessions = await db.database
      .select({ id: schema.providerSignupSessions.id })
      .from(schema.providerSignupSessions)
      .where(eq(schema.providerSignupSessions.familyId, family.familyId));
    expect(sessions).toEqual([]);
  });

  it('flag on, no page: the parent is not told they are registered', async () => {
    vi.stubEnv(SIGNUP_VERIFIED_CONFIRMATION_ENABLED_ENV, 'true');
    captureMaskedReceipt.mockResolvedValue({ ok: false, reason: 'no_browser' });
    const posted = stubOps();
    const family = await familyWithPlan();
    const { runner } = runnerCallingPage(PAID);
    const wired = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, wired.deps);
    expect(wired.notices[0]).toMatchObject({
      outcome: 'needs_human',
      detail: 'unconfirmed',
      confirmationNumber: null,
    });
    expect(posted.some((text) => text.includes('registration_receipt_unsent'))).toBe(true);
    const bookings = await db.database
      .select({ id: schema.activityBookings.id })
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.signupOfferId, family.offerId));
    expect(bookings).toEqual([]);
  });

  it('flag on, page read: one booking, the calendar, the reminder, and the session is gone', async () => {
    vi.stubEnv(SIGNUP_VERIFIED_CONFIRMATION_ENABLED_ENV, 'true');
    vi.stubEnv('GOOGLE_WRITE_SCOPES_ENABLED', 'true');
    const family = await familyWithPlan();
    await db.database.insert(schema.integrations).values({
      familyId: family.familyId,
      userId: family.parentUserId,
      provider: 'gcal',
      status: 'active',
      scopes: [CALENDAR_EVENTS_SCOPE],
    });
    const { runner } = runnerCallingPage(PAID);
    const wired = deps(runner);
    await runDueSignupPlans(db.database, { now: NOW }, wired.deps);
    expect(wired.notices[0]?.receipt).toEqual(RECEIPT);
    expect(wired.notices[0]).toMatchObject({ outcome: 'completed', confirmationNumber: 'R-55120' });
    const [booking] = await db.database
      .select()
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.signupOfferId, family.offerId));
    expect(booking?.eventId).toEqual(expect.any(String));
    const [event] = await db.database
      .select()
      .from(schema.familyEvents)
      .where(eq(schema.familyEvents.id, booking?.eventId ?? ''));
    expect(event).toMatchObject({
      source: 'parent',
      childId: family.childId,
      createdBy: family.parentUserId,
    });
    const sessions = await db.database
      .select({ id: schema.providerSignupSessions.id })
      .from(schema.providerSignupSessions)
      .where(eq(schema.providerSignupSessions.familyId, family.familyId));
    expect(sessions).toEqual([]);
    await runReminderCron(
      db.database,
      {
        ...defaultReminderRunDeps(),
        scopeFamilies: (rows) => rows.filter((row) => row.familyId === family.familyId),
        composeText: async () => ({
          status: 'written',
          draft: { texts: ['test double'], bold: null },
        }),
      } as ReminderRunDeps,
      NOW,
    );
    const reminders = await db.database
      .select({ offset: schema.eventReminders.offset, status: schema.eventReminders.status })
      .from(schema.eventReminders)
      .where(eq(schema.eventReminders.familyId, family.familyId));
    expect(reminders).toEqual(
      expect.arrayContaining([expect.objectContaining({ offset: '-P1D', status: 'scheduled' })]),
    );
  });

  it('flag on, the success text cannot be written: nothing is sent and #ops is told', async () => {
    vi.stubEnv(SIGNUP_VERIFIED_CONFIRMATION_ENABLED_ENV, 'true');
    const posted = stubOps();
    const family = await familyWithPlan();
    const { runner } = runnerCallingPage(PAID);
    const sent: string[] = [];
    const notifyParent = createPlanNotifier(db.database, {
      writer: { write: async () => null },
      transport: {
        send: async (input: { body: string }) => {
          sent.push(input.body);
          return { providerMessageId: 'prov-1' };
        },
      } as unknown as ChannelTransport,
      now: () => NOW,
    });
    await runDueSignupPlans(
      db.database,
      { now: NOW },
      {
        runner,
        autoHosts: [HOST],
        notifyParent,
      },
    );
    expect(sent).toEqual([]);
    expect(posted.some((text) => text.includes('registration_notice_failed'))).toBe(true);
    const bookings = await db.database
      .select({ id: schema.activityBookings.id })
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.signupOfferId, family.offerId));
    expect(bookings).toHaveLength(1);
  });
});
