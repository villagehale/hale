import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { beginPaymentHandoff } from './handoff';
import { EMPTY_PAGE } from './page-read';
import { answerPaymentHandoff } from './reply';

/**
 * Prod 2026-12-30 17:54 HST. A dummy family got
 * `https://app.villagehale.com/l/9oYTB5MktB` alone as a bubble, after
 * "Just to be clear, I haven't started or confirmed a signup yet."
 * That /l/ link was minted at 13:48 HST; the hold expired at 14:04 HST.
 * An expired pay link must not go out.
 */

const LIVE = 'https://live.browser-use.com/s/fixture-live-view-token';
const HOST = 'ca.apm.activecommunities.com';
const REGISTRATION =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/ultra-swim-1/200752?locale=en-US';
const STARTED = new Date('2026-12-30T23:48:00.000Z');
const HOLD_EXPIRED = new Date('2026-12-31T00:04:00.000Z');
const ASKED = new Date('2026-12-31T03:54:00.000Z');
const PARENT = 'please just send me the registration page link.';
const WORDS =
  "Just to be clear, I haven't started or confirmed a signup yet. Let me know if you'd like to get that going.";

describe('a start reply after the payment hold expired', () => {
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
    vi.stubEnv('PAYMENT_HANDOFF_ENABLED', 'true');
    vi.stubEnv('PAYMENT_HANDOFF_FAMILIES', '');
    vi.stubEnv('URL_OWN_BUBBLE_ENABLED', 'true');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does not send the expired /l/ pay link', async () => {
    const seeded = await seedFamily(db.database);
    const childId = await seedChild(db.database, seeded.familyId, 'Ada', 78, undefined, STARTED);
    const begun = await beginPaymentHandoff(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerId: null,
      childId,
      lane: 'dry_run',
      providerHost: HOST,
      programLabel: 'Ultra Swim 1',
      registrationUrl: REGISTRATION,
      quotedCents: 10688,
      liveViewUrl: LIVE,
      browserId: 'browser-pay',
      sessionId: 'session-pay',
      runId: 'run-pay',
      holdExpiresAt: HOLD_EXPIRED,
      sessionStartsAt: new Date('2027-01-04T22:00:00.000Z'),
      sessionEndsAt: new Date('2027-01-04T22:30:00.000Z'),
      now: STARTED,
    });
    if (begun.status !== 'minted') throw new Error(begun.status);
    await db.database
      .update(schema.paymentAttempts)
      .set({ status: 'expired', holdExpiresAt: HOLD_EXPIRED, updatedAt: HOLD_EXPIRED })
      .where(eq(schema.paymentAttempts.id, begun.attemptId));

    const seen: Array<string | null> = [];
    const reply = await answerPaymentHandoff(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: PARENT,
        now: ASKED,
      },
      {
        classify: async () => ({ verdict: 'start' as const }),
        readPage: async () => ({ ...EMPTY_PAGE, read: 'no_browser' as const }),
        readDetection: async () => null,
        recordBooking: async () => {
          throw new Error('unexpected');
        },
        write: async (facts) => {
          seen.push(facts.link);
          return {
            status: 'written' as const,
            text: facts.link ? `${WORDS}\n\n${facts.link}` : WORDS,
          };
        },
        deliver: async () => 'sent' as const,
        stopBrowser: async () => undefined,
        page: async () => undefined,
      },
    );

    const sent = (reply?.replies ?? (reply?.reply ? [reply.reply] : [])).join('\n');
    expect(sent).not.toContain(begun.url);
    expect(seen.every((link) => link !== begun.url)).toBe(true);
    expect(sent).toContain(REGISTRATION);
  });

  it('still sends the /l/ pay link while the hold is open', async () => {
    const seeded = await seedFamily(db.database);
    const childId = await seedChild(db.database, seeded.familyId, 'Ada', 78, undefined, STARTED);
    const holdOpenUntil = new Date(ASKED.getTime() + 10 * 60_000);
    const begun = await beginPaymentHandoff(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerId: null,
      childId,
      lane: 'dry_run',
      providerHost: HOST,
      programLabel: 'Ultra Swim 1',
      registrationUrl: REGISTRATION,
      quotedCents: 10688,
      liveViewUrl: LIVE,
      browserId: 'browser-pay',
      sessionId: 'session-pay',
      runId: 'run-pay',
      holdExpiresAt: holdOpenUntil,
      sessionStartsAt: new Date('2027-01-04T22:00:00.000Z'),
      sessionEndsAt: new Date('2027-01-04T22:30:00.000Z'),
      now: STARTED,
    });
    if (begun.status !== 'minted') throw new Error(begun.status);

    const reply = await answerPaymentHandoff(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: PARENT,
        now: ASKED,
      },
      {
        classify: async () => ({ verdict: 'start' as const }),
        readPage: async () => ({ ...EMPTY_PAGE, read: 'no_browser' as const }),
        readDetection: async () => null,
        recordBooking: async () => {
          throw new Error('unexpected');
        },
        write: async (facts) => ({
          status: 'written' as const,
          text: facts.link ? `${WORDS}\n\n${facts.link}` : WORDS,
        }),
        deliver: async () => 'sent' as const,
        stopBrowser: async () => undefined,
        page: async () => undefined,
      },
    );

    const sent = (reply?.replies ?? (reply?.reply ? [reply.reply] : [])).join('\n');
    expect(sent).toContain(begun.url);
    expect(sent).not.toContain(REGISTRATION);
  });
});
