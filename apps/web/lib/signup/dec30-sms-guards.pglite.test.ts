import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { parentSmsOutboundViolations } from '~/lib/channel/parent-sms-outbound-guard.fixture';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { notifyPaymentStop } from './payment-handoff/handoff';
import type { PaymentNoticeFacts } from './payment-handoff/notice';
import { createPlanNotifier } from './plan/notice';
import type { PlanOutcomeNotice } from './plan/run';
import { approveSignupPlan } from './plan/store';
import type { PlanReplyWriter } from './plan/writer';
import { recordSignupOffer } from './store';

/**
 * Dec 30 signup SMS bugs, guarded on the real notice and payment-stop paths.
 * The writer is stipulated: these tests read the facts and the bodies that left,
 * not a live model.
 */

const NOW = new Date('2026-12-30T21:26:00.000Z');
const OPENS = new Date('2026-12-01T12:00:00.000Z');
const URL = 'https://register.example-rec.test/Clients/BookMe4LandingPages/CoursesLandingPage';
const LIVE = 'https://live.browser-use.com/s/fixture-live-view-token';
const STARTS_AT = new Date('2027-01-05T23:45:00.000Z');

let db: TestDb;
let seq = 0;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('PAYMENT_HANDOFF_ENABLED', 'true');
  vi.stubEnv('PAYMENT_HANDOFF_FAMILIES', '');
  vi.stubEnv('SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED', '');
  vi.stubEnv('URL_OWN_BUBBLE_ENABLED', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('12-hour class time on the ready-to-pay SMS', () => {
  it('the payment-stop SMS restates 6:45 PM, never 18:45', async () => {
    const seeded = await seedFamily(db.database);
    const childId = await seedChild(db.database, seeded.familyId, 'Ada', 72, undefined, NOW);
    await db.database
      .update(schema.users)
      .set({ timezone: 'UTC' })
      .where(eq(schema.users.id, seeded.parentUserId));
    const registrationUrl =
      'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/1';
    const offer = await recordSignupOffer(db.database, {
      familyId: seeded.familyId,
      childId,
      parentUserId: seeded.parentUserId,
      activityKey: 'gymnastics-beginner',
      activityLabel: 'Gymnastics - Beginner',
      registrationUrl,
      sessions: [
        {
          id: 'tue-1845',
          label: 'Tue 6:45-7:45pm, Jan 5–Mar 2',
          startsAt: '2027-01-05T23:45:00.000Z',
          endsAt: '2027-01-06T00:45:00.000Z',
          full: false,
          priceCents: 6210,
        },
      ],
      approvedPriceCents: 6210,
      now: NOW,
    });
    if (!offer.ok) throw new Error(offer.reason);

    const sent: string[] = [];
    const seen: PaymentNoticeFacts[] = [];
    const told = await notifyPaymentStop(
      db.database,
      {
        offerId: offer.id,
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        childId,
        providerHost: 'anc.ca.apm.activecommunities.com',
        programLabel: 'Gymnastics - Beginner',
        registrationUrl,
        quotedCents: 6210,
        liveViewUrl: LIVE,
        browserId: 'browser-gym',
        sessionId: 'session-gym',
        runId: 'run-gym',
        holdExpiresAt: new Date(NOW.getTime() + 15 * 60_000),
        sessionStartsAt: STARTS_AT,
        sessionEndsAt: new Date('2027-01-06T00:45:00.000Z'),
        childFirstName: 'Ada',
        language: null,
        now: NOW,
      },
      {
        write: async (facts) => {
          seen.push(facts);
          return {
            status: 'written',
            text: `Ada's spot for Gymnastics - Beginner (${facts.dayTime}) is ready to pay.`,
          };
        },
        deliver: async (body) => {
          sent.push(body);
          return 'sent';
        },
        page: async () => undefined,
      },
    );

    expect(told).toBe('sent');
    expect(seen[0]?.dayTime).toBe('Tue Jan 5 at 6:45 PM');
    expect(sent).toHaveLength(1);
    expect(parentSmsOutboundViolations(sent, { urlOwnBubble: false })).toEqual([]);
    expect(sent[0]).toContain('6:45 PM');
    expect(sent[0]).not.toContain('18:45');
  });
});

describe('signup retry failure notice', () => {
  it('flag on, a retry failure produces a parent notice; a duplicate of that attempt does not', async () => {
    vi.stubEnv('SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED', 'true');
    const f = await plannedFamily();
    const { notify, sent } = rig('The sign-up did not go through.');
    const failed = {
      outcome: 'error' as const,
      detail: 'engine_threw' as const,
      liveViewUrl: null,
      holdExpiresAt: null,
      cartTotalCents: null,
      choiceIndex: null,
    };
    expect(await notify(notice(f, { ...failed, runId: 'run-attempt-1' }))).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(await notify(notice(f, { ...failed, runId: 'run-attempt-2' }))).toBe('sent');
    expect(sent).toHaveLength(2);
    expect(parentSmsOutboundViolations(sent, { urlOwnBubble: false })).toEqual([]);
    expect(await notify(notice(f, { ...failed, runId: 'run-attempt-2' }))).toBe('sent');
    expect(sent).toHaveLength(2);
  });

  it('flag off, one notice slot per offer stays the default', async () => {
    const f = await plannedFamily();
    const { notify, sent } = rig('The sign-up did not go through.');
    const failed = {
      outcome: 'error' as const,
      detail: 'engine_threw' as const,
      liveViewUrl: null,
      holdExpiresAt: null,
      cartTotalCents: null,
      choiceIndex: null,
    };
    expect(await notify(notice(f, { ...failed, runId: 'run-attempt-1' }))).toBe('sent');
    expect(await notify(notice(f, { ...failed, runId: 'run-attempt-2' }))).toBe('sent');
    expect(sent).toHaveLength(1);
  });
});

async function plannedFamily() {
  // Same clocks as notice.pglite.test.ts: approve before the open, notify after it.
  const noticeNow = new Date('2026-12-01T12:06:00.000Z');
  const seeded = await seedFamily(db.database);
  seq += 1;
  const phone = `+1202555${String(180 + seq).padStart(4, '0')}`;
  await db.database.insert(schema.parentChannels).values({
    userId: seeded.parentUserId,
    familyId: seeded.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(noticeNow.getTime() - 30 * 24 * 60 * 60_000),
  });
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, noticeNow);
  const offer = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: 'swim-preschool',
    registrationUrl: URL,
    sessions: [
      {
        id: 'sat-0900',
        label: 'Preschool Swim Sat 9:00',
        startsAt: '2027-01-09T14:00:00.000Z',
        endsAt: '2027-01-09T14:45:00.000Z',
        full: false,
        priceCents: 9800,
      },
    ],
    approvedPriceCents: null,
    planOpensAt: OPENS,
    now: new Date(noticeNow.getTime() - 24 * 60 * 60_000),
  });
  if (!offer.ok) throw new Error(offer.reason);
  const approved = await approveSignupPlan(db.database, {
    offerId: offer.id,
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    messageId: `msg-dec30-${seq}`,
    choiceIds: ['sat-0900'],
    maxPriceCents: 10000,
    opensAt: OPENS,
    waiverAccepted: true,
    now: new Date(noticeNow.getTime() - 20 * 60 * 60_000),
  });
  expect(approved).toEqual({ ok: true });
  return { ...seeded, phone, offerId: offer.id };
}

function notice(
  f: { familyId: string; parentUserId: string; offerId: string },
  over: Partial<PlanOutcomeNotice> = {},
): PlanOutcomeNotice {
  return {
    offerId: f.offerId,
    familyId: f.familyId,
    parentUserId: f.parentUserId,
    outcome: 'needs_human',
    detail: 'security_code',
    choiceIndex: 0,
    cartTotalCents: 9800,
    amountChargedCents: null,
    charged: 'nothing',
    confirmationNumber: null,
    liveViewUrl: LIVE,
    holdExpiresAt: new Date(NOW.getTime() + 9 * 60_000),
    ...over,
  };
}

function rig(text: string) {
  const sent: string[] = [];
  const writer: PlanReplyWriter = {
    write: vi.fn(async () => text),
  };
  const transport: ChannelTransport = {
    send: vi.fn(async (input: { to: string; body: string }) => {
      sent.push(input.body);
      return { providerMessageId: `prov-${sent.length}` };
    }),
  } as unknown as ChannelTransport;
  const notify = createPlanNotifier(db.database, {
    writer,
    transport,
    now: () => new Date('2026-12-01T12:06:00.000Z'),
  });
  return { notify, sent };
}
