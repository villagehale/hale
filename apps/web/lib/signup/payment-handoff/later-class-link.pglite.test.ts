import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from '../flag';
import { runAuthorizedSignup } from '../run';
import { PAYMENT_HANDOFF_ENABLED_ENV } from './flag';
import { beginPaymentHandoff } from './handoff';
import { EMPTY_PAGE } from './page-read';
import type { PaymentReplyPorts } from './reply';

/**
 * Prod 2026-12-30 19:20 HST. COACH_KNOWN_FIND_SIGNUP_ENABLED was off for the
 * earlier gymnastics take-back, and payment handoff was on. After that hold
 * failed, the parent moved on to Young Artist and asked for the registration
 * page. The payment reply attached the older Gymnastics page.
 */

const STARTED = new Date('2026-12-30T23:48:00.000Z');
const HOLD_EXPIRED = new Date('2026-12-31T00:03:36.000Z');
const MOVED_ON = new Date('2026-12-31T05:18:43.000Z');
const ASKED = new Date('2026-12-31T05:20:18.000Z');
const GYM_URL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/205038';
const PARENT = "Actually I'd rather register myself, please send me the registration page link.";
const WORDS = "Just to be clear, I haven't started or confirmed a signup for that Young Artist class.";

describe('a registration-page ask after the parent moved to another class', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.close();
  });
  beforeEach(() => {
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
    vi.stubEnv('DATABASE_URL', 'postgres://pglite.invalid/test');
    vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
    vi.stubEnv(PAYMENT_HANDOFF_ENABLED_ENV, 'true');
    vi.stubEnv('PAYMENT_HANDOFF_FAMILIES', '');
    vi.stubEnv('COACH_KNOWN_FIND_SIGNUP_ENABLED', '');
    vi.stubEnv('URL_OWN_BUBBLE_ENABLED', 'true');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does not attach the older class page', async () => {
    const seeded = await seedFamily(db.database);
    const childId = await seedChild(db.database, seeded.familyId, 'Ada', 78, undefined, STARTED);
    const begun = await beginPaymentHandoff(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerId: null,
      childId,
      lane: 'dry_run',
      providerHost: 'anc.ca.apm.activecommunities.com',
      programLabel: 'Gymnastics - Beginner',
      registrationUrl: GYM_URL,
      quotedCents: 0,
      liveViewUrl: 'https://live.browser-use.com/s/fixture-live-view-token',
      browserId: 'browser-pay',
      sessionId: 'session-pay',
      runId: 'run-pay',
      holdExpiresAt: HOLD_EXPIRED,
      sessionStartsAt: new Date('2027-01-06T23:45:00.000Z'),
      sessionEndsAt: new Date('2027-01-06T00:30:00.000Z'),
      now: STARTED,
    });
    if (begun.status !== 'minted') throw new Error(begun.status);
    await db.database
      .update(schema.paymentAttempts)
      .set({ status: 'failed', holdExpiresAt: HOLD_EXPIRED, updatedAt: HOLD_EXPIRED })
      .where(eq(schema.paymentAttempts.id, begun.attemptId));
    await db.database.insert(schema.channelMessages).values({
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'reply',
      status: 'sent',
      sentAt: STARTED,
      sendRecordedAt: STARTED,
      dedupeKey: `payment-handoff:${begun.attemptId}:nudge:0`,
    });
    await db.database.insert(schema.channelMessages).values({
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      body: 'That Young Artist class looks good. Can you sign Ada up for it?',
      inGroup: false,
      sentAt: MOVED_ON,
    });
    const [inbound] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        status: 'delivered',
        body: PARENT,
        inGroup: false,
        sentAt: ASKED,
      })
      .returning({ id: schema.channelMessages.id });
    if (!inbound) throw new Error('no inbound row');

    const seen: Array<string | null> = [];
    const ports: PaymentReplyPorts = {
      classify: async () => ({ verdict: 'start' }),
      readPage: async () => ({ ...EMPTY_PAGE, read: 'no_browser' }),
      readDetection: async () => null,
      recordBooking: async () => {
        throw new Error('unexpected booking');
      },
      write: async (facts) => {
        seen.push(facts.link);
        return { status: 'written', text: facts.link ? `${WORDS}\n\n${facts.link}` : WORDS };
      },
      deliver: async () => 'sent',
      stopBrowser: async () => undefined,
      page: async () => undefined,
    };

    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: PARENT,
        inboundChannelMessageId: inbound.id,
        existingThread: true,
        now: ASKED,
      },
      { paymentHandoff: ports },
    );

    const sent = (result.replies ?? (result.reply ? [result.reply] : [])).join('\n');
    expect(sent).not.toContain(GYM_URL);
    expect(seen.every((link) => link !== GYM_URL)).toBe(true);
    expect(result.claimed).toBe(false);
  });

  it('still sends the same class page when the parent has not moved on', async () => {
    const seeded = await seedFamily(db.database);
    const childId = await seedChild(db.database, seeded.familyId, 'Ada', 78, undefined, STARTED);
    const begun = await beginPaymentHandoff(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerId: null,
      childId,
      lane: 'dry_run',
      providerHost: 'anc.ca.apm.activecommunities.com',
      programLabel: 'Gymnastics - Beginner',
      registrationUrl: GYM_URL,
      quotedCents: 0,
      liveViewUrl: 'https://live.browser-use.com/s/fixture-live-view-token',
      browserId: 'browser-pay',
      sessionId: 'session-pay',
      runId: 'run-pay',
      holdExpiresAt: HOLD_EXPIRED,
      sessionStartsAt: new Date('2027-01-06T23:45:00.000Z'),
      sessionEndsAt: new Date('2027-01-07T00:30:00.000Z'),
      now: STARTED,
    });
    if (begun.status !== 'minted') throw new Error(begun.status);
    await db.database
      .update(schema.paymentAttempts)
      .set({ status: 'failed', holdExpiresAt: HOLD_EXPIRED, updatedAt: HOLD_EXPIRED })
      .where(eq(schema.paymentAttempts.id, begun.attemptId));
    await db.database.insert(schema.channelMessages).values({
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'reply',
      status: 'sent',
      sentAt: STARTED,
      sendRecordedAt: STARTED,
      dedupeKey: `payment-handoff:${begun.attemptId}:nudge:0`,
    });
    await db.database.insert(schema.channelMessages).values({
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      body: 'Can you send me the registration page link for Gymnastics - Beginner?',
      inGroup: false,
      sentAt: new Date('2026-12-31T03:51:03.000Z'),
    });
    const body = "I'd rather register myself, please just send me the registration page link.";
    const [inbound] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        status: 'delivered',
        body,
        inGroup: false,
        sentAt: new Date('2026-12-31T03:51:58.000Z'),
      })
      .returning({ id: schema.channelMessages.id });
    if (!inbound) throw new Error('no inbound row');

    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body,
        inboundChannelMessageId: inbound.id,
        existingThread: true,
        now: new Date('2026-12-31T03:51:58.000Z'),
      },
      {
        paymentHandoff: {
          classify: async () => ({ verdict: 'start' }),
          readPage: async () => ({ ...EMPTY_PAGE, read: 'no_browser' }),
          readDetection: async () => null,
          recordBooking: async () => {
            throw new Error('unexpected booking');
          },
          write: async (facts) => ({
            status: 'written',
            text: facts.link ? `${WORDS}\n\n${facts.link}` : WORDS,
          }),
          deliver: async () => 'sent',
          stopBrowser: async () => undefined,
          page: async () => undefined,
        },
      },
    );

    const sent = (result.replies ?? (result.reply ? [result.reply] : [])).join('\n');
    expect(result.claimed).toBe(true);
    expect(sent).toContain(GYM_URL);
  });
});
