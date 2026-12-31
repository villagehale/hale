import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sentSignupText } from '~/lib/signup/sent-text.fixture';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from '../flag';
import { runAuthorizedSignup } from '../run';
import { askStamp, recordSignupOffer } from '../store';
import { echoOutcomeWriter, stubConsentReader } from '../test-models';
import { PAYMENT_HANDOFF_ENABLED_ENV } from './flag';
import { beginPaymentHandoff } from './handoff';
import { EMPTY_PAGE } from './page-read';
import type { PaymentReplyPorts } from './reply';
import type { PaymentReplyReading } from './reply-read';

// The payment-reply read and the signup consent read are model calls. Tests
// inject the readings at those ports. No live model, no Browser Use run.
const NOW = new Date('2026-12-21T20:26:00.000Z');
const LIVE = 'https://live.browser-use.com/s/fixture-live-view-token';
const PAY_HOST = 'register.example-rec.test';
const OFFER_URL = 'https://anc.ca.apm.activecommunities.com/exampleville/activity/search/detail/1';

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
  vi.stubEnv('PAYMENT_HOLD_EXPIRY_ASK_ENABLED', '');
  vi.stubEnv('PAYMENT_RERUN_MODE', '');
});

function paymentPorts(
  reading: PaymentReplyReading,
  extras: { stopped?: string[]; moments?: string[]; classified?: string[] } = {},
): PaymentReplyPorts {
  return {
    classify: async (input) => {
      extras.classified?.push(input.text);
      return reading;
    },
    readPage: async () => ({ ...EMPTY_PAGE, read: 'no_browser' }),
    readDetection: async () => null,
    recordBooking: async () => {
      throw new Error('unexpected booking');
    },
    write: async (facts) => {
      extras.moments?.push(facts.moment);
      return { status: 'written', text: 'Payment handoff reply.' };
    },
    deliver: async () => 'sent',
    stopBrowser: async (browserId) => {
      extras.stopped?.push(browserId);
    },
    page: async () => undefined,
  };
}

async function familyWithOfferAndHandoff() {
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
  const stored = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: 'swim-kids-3',
    activityLabel: 'Swim Kids 3',
    registrationUrl: OFFER_URL,
    sessions: [
      {
        id: 'tue-1630',
        label: 'Tue 4:30',
        startsAt: '2027-01-13T21:30:00.000Z',
        endsAt: '2027-01-13T22:15:00.000Z',
        full: false,
        priceCents: null,
      },
    ],
    approvedPriceCents: null,
    now: NOW,
  });
  if (!stored.ok) throw new Error(stored.reason);
  const keep = await askStamp(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    offerIds: [stored.id],
  })();
  await keep(await sentSignupText(db.database, { ...seeded, sentAt: NOW }));

  const begun = await beginPaymentHandoff(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    offerId: null,
    childId,
    lane: 'dry_run',
    providerHost: PAY_HOST,
    programLabel: 'Preschool Gymnastics',
    registrationUrl: `https://${PAY_HOST}/cart`,
    quotedCents: 9800,
    liveViewUrl: LIVE,
    browserId: 'browser-pay',
    sessionId: 'session-pay',
    runId: 'run-pay',
    holdExpiresAt: new Date(NOW.getTime() + 15 * 60_000),
    sessionStartsAt: new Date('2027-01-09T14:00:00.000Z'),
    sessionEndsAt: new Date('2027-01-09T14:45:00.000Z'),
    now: NOW,
  });
  if (begun.status !== 'minted') throw new Error(begun.status);
  return { ...seeded, childId, offerId: stored.id, attemptId: begun.attemptId };
}

/** Handoff message first, then a different live offer. The offer is the newer ask. */
async function familyWithHandoffThenNewerOffer() {
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
  const begun = await beginPaymentHandoff(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    offerId: null,
    childId,
    lane: 'dry_run',
    providerHost: PAY_HOST,
    programLabel: 'Preschool Gymnastics',
    registrationUrl: `https://${PAY_HOST}/cart`,
    quotedCents: 9800,
    liveViewUrl: LIVE,
    browserId: 'browser-pay',
    sessionId: 'session-pay',
    runId: 'run-pay',
    holdExpiresAt: new Date(NOW.getTime() + 15 * 60_000),
    sessionStartsAt: new Date('2027-01-09T14:00:00.000Z'),
    sessionEndsAt: new Date('2027-01-09T14:45:00.000Z'),
    now: NOW,
  });
  if (begun.status !== 'minted') throw new Error(begun.status);
  await db.database.insert(schema.channelMessages).values({
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    channel: 'sms',
    direction: 'out',
    category: 'reply',
    status: 'sent',
    sentAt: NOW,
    dedupeKey: `payment-handoff:${begun.attemptId}:nudge:0`,
  });

  const stored = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: 'swim-kids-3',
    activityLabel: 'Swim Kids 3',
    registrationUrl: OFFER_URL,
    sessions: [
      {
        id: 'tue-1630',
        label: 'Tue 4:30',
        startsAt: '2027-01-13T21:30:00.000Z',
        endsAt: '2027-01-13T22:15:00.000Z',
        full: false,
        priceCents: null,
      },
    ],
    approvedPriceCents: null,
    now: NOW,
  });
  if (!stored.ok) throw new Error(stored.reason);
  const keep = await askStamp(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    offerIds: [stored.id],
  })();
  await keep(await sentSignupText(db.database, { ...seeded, sentAt: NOW }));

  const [offer] = await db.database
    .select({ lastAskedAt: schema.authorizedSignupOffers.lastAskedAt })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, stored.id));
  const [handoffMessage] = await db.database
    .select({ sendRecordedAt: schema.channelMessages.sendRecordedAt })
    .from(schema.channelMessages)
    .where(eq(schema.channelMessages.dedupeKey, `payment-handoff:${begun.attemptId}:nudge:0`));
  if (
    !offer?.lastAskedAt ||
    !handoffMessage?.sendRecordedAt ||
    offer.lastAskedAt.getTime() <= handoffMessage.sendRecordedAt.getTime()
  ) {
    throw new Error('newer offer was not stamped after the handoff message');
  }
  return { ...seeded, childId, offerId: stored.id, attemptId: begun.attemptId };
}

async function inbound(
  seeded: { familyId: string; parentUserId: string },
  body: string,
): Promise<string> {
  const [row] = await db.database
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
      sentAt: NOW,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('inbound: insert returned no row');
  return row.id;
}

async function attemptOf(id: string) {
  const [row] = await db.database
    .select()
    .from(schema.paymentAttempts)
    .where(eq(schema.paymentAttempts.id, id));
  return row;
}

async function offerOf(id: string) {
  const [row] = await db.database
    .select({ status: schema.authorizedSignupOffers.status })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, id));
  return row;
}

describe('payment handoff beside another live offer', () => {
  it('sends a reply about the other offer to that offer and does not engage the handoff', async () => {
    const seeded = await familyWithOfferAndHandoff();
    const consentReader = stubConsentReader(() => ({ verdict: 'decline' }));
    const body = 'no thanks on the swim class';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body,
        inboundChannelMessageId: await inbound(seeded, body),
        existingThread: true,
        now: NOW,
      },
      {
        consentReader,
        outcomeWriter: echoOutcomeWriter(),
        paymentHandoff: paymentPorts({
          verdict: 'unclear',
          question: 'Did the payment go through?',
        }),
      },
    );
    expect(result.outcome).toBe('declined');
    expect(consentReader.calls).toEqual([body]);
    expect(await offerOf(seeded.offerId)).toEqual({ status: 'handed_back' });
    const attempt = await attemptOf(seeded.attemptId);
    expect(attempt?.engagedAt).toBeNull();
    expect(attempt?.status).toBe('ready');
    expect(attempt?.rerunAt).toBeNull();
  });

  it('does not engage the handoff when the reply is unclear', async () => {
    const seeded = await familyWithOfferAndHandoff();
    const consentReader = stubConsentReader(() => ({ verdict: 'unrelated' }));
    const body = 'hmm';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body,
        inboundChannelMessageId: await inbound(seeded, body),
        existingThread: true,
        now: NOW,
      },
      {
        consentReader,
        outcomeWriter: echoOutcomeWriter(),
        paymentHandoff: paymentPorts({
          verdict: 'unclear',
          question: 'Did the payment go through?',
        }),
      },
    );
    expect(result.claimed).toBe(false);
    expect(consentReader.calls).toEqual([body]);
    expect(await offerOf(seeded.offerId)).toEqual({ status: 'pending' });
    const attempt = await attemptOf(seeded.attemptId);
    expect(attempt?.engagedAt).toBeNull();
    expect(attempt?.rerunAt).toBeNull();
  });

  it('still takes a clear never-mind on the handoff while the other offer stays open', async () => {
    const seeded = await familyWithOfferAndHandoff();
    const consentReader = stubConsentReader(() => ({ verdict: 'decline' }));
    const stopped: string[] = [];
    const moments: string[] = [];
    const body = 'never mind the gymnastics payment';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body,
        inboundChannelMessageId: await inbound(seeded, body),
        existingThread: true,
        now: NOW,
      },
      {
        consentReader,
        outcomeWriter: echoOutcomeWriter(),
        paymentHandoff: paymentPorts({ verdict: 'never_mind' }, { stopped, moments }),
      },
    );
    expect(result.outcome).toBe('payment_never_mind');
    expect(consentReader.calls).toEqual([]);
    expect(stopped).toEqual(['browser-pay']);
    expect(moments).toEqual(['never_mind']);
    expect(await offerOf(seeded.offerId)).toEqual({ status: 'pending' });
    const attempt = await attemptOf(seeded.attemptId);
    expect(attempt?.status).toBe('failed');
    expect(attempt?.engagedAt).not.toBeNull();
  });

  it('still takes a clear try-again on the handoff while the other offer stays open', async () => {
    const seeded = await familyWithOfferAndHandoff();
    const consentReader = stubConsentReader(() => ({ verdict: 'decline' }));
    const moments: string[] = [];
    const body = 'try the gymnastics payment again';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body,
        inboundChannelMessageId: await inbound(seeded, body),
        existingThread: true,
        now: NOW,
      },
      {
        consentReader,
        outcomeWriter: echoOutcomeWriter(),
        paymentHandoff: paymentPorts({ verdict: 'try_again' }, { moments }),
      },
    );
    expect(result.outcome).toBe('payment_try_again_held');
    expect(consentReader.calls).toEqual([]);
    expect(moments).toEqual(['try_again_held']);
    expect(await offerOf(seeded.offerId)).toEqual({ status: 'pending' });
    const attempt = await attemptOf(seeded.attemptId);
    expect(attempt?.engagedAt).not.toBeNull();
    expect(attempt?.status).toBe('ready');
    expect(attempt?.rerunAt).toBeNull();
  });

  it('sends a plain no to the newer offer even when the handoff reader would say never_mind', async () => {
    const seeded = await familyWithHandoffThenNewerOffer();
    const consentReader = stubConsentReader(() => ({ verdict: 'decline' }));
    const classified: string[] = [];
    const body = 'no thanks';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body,
        inboundChannelMessageId: await inbound(seeded, body),
        existingThread: true,
        now: NOW,
      },
      {
        consentReader,
        outcomeWriter: echoOutcomeWriter(),
        paymentHandoff: paymentPorts({ verdict: 'never_mind' }, { classified }),
      },
    );
    expect(result.outcome).toBe('declined');
    expect(consentReader.calls).toEqual([body]);
    expect(classified).toEqual([]);
    expect(await offerOf(seeded.offerId)).toEqual({ status: 'handed_back' });
    const attempt = await attemptOf(seeded.attemptId);
    expect(attempt?.engagedAt).toBeNull();
    expect(attempt?.status).toBe('ready');
    expect(attempt?.rerunAt).toBeNull();
  });

  it('sends a plain yes to the newer offer even when the handoff reader would say try_again', async () => {
    const seeded = await familyWithHandoffThenNewerOffer();
    const consentReader = stubConsentReader(() => ({ verdict: 'consent', sessionId: null }));
    const classified: string[] = [];
    const body = 'yes';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body,
        inboundChannelMessageId: await inbound(seeded, body),
        existingThread: true,
        now: NOW,
      },
      {
        consentReader,
        outcomeWriter: echoOutcomeWriter(),
        paymentHandoff: paymentPorts({ verdict: 'try_again' }, { classified }),
        // Omitted browser loads Playwright against the live offer URL, which
        // sat on the 5000ms default. This case only checks which ask takes yes.
        browser: null,
      },
    );
    expect(result.claimed).toBe(true);
    expect(result.outcome).not.toMatch(/^payment_/);
    expect(consentReader.calls).toEqual([body]);
    expect(classified).toEqual([]);
    expect(await offerOf(seeded.offerId)).not.toEqual({ status: 'pending' });
    const attempt = await attemptOf(seeded.attemptId);
    expect(attempt?.engagedAt).toBeNull();
    expect(attempt?.status).toBe('ready');
    expect(attempt?.rerunAt).toBeNull();
  });

  it('still takes a handoff reply the newer offer finds unrelated', async () => {
    const seeded = await familyWithHandoffThenNewerOffer();
    const consentReader = stubConsentReader(() => ({ verdict: 'unrelated' }));
    const stopped: string[] = [];
    const moments: string[] = [];
    const body = 'never mind the gymnastics payment';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body,
        inboundChannelMessageId: await inbound(seeded, body),
        existingThread: true,
        now: NOW,
      },
      {
        consentReader,
        outcomeWriter: echoOutcomeWriter(),
        paymentHandoff: paymentPorts({ verdict: 'never_mind' }, { stopped, moments }),
      },
    );
    expect(result.outcome).toBe('payment_never_mind');
    expect(consentReader.calls).toEqual([body]);
    expect(stopped).toEqual(['browser-pay']);
    expect(moments).toEqual(['never_mind']);
    expect(await offerOf(seeded.offerId)).toEqual({ status: 'pending' });
    const attempt = await attemptOf(seeded.attemptId);
    expect(attempt?.status).toBe('failed');
    expect(attempt?.engagedAt).not.toBeNull();
  });
});
