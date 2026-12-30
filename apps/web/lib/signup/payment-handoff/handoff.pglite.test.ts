import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordSignupOffer } from '~/lib/signup/store';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import {
  beginPaymentHandoff,
  classDayTime,
  currencyFromTerms,
  notifyPaymentStop,
  payLinkFacts,
  readPayLinkContext,
} from './handoff';
import { PAID_FINISH_LIMIT } from './machine';
import type { PaymentNoticeFacts } from './notice';
import { EMPTY_PAGE } from './page-read';
import { recordPaidBooking } from './paid';
import { pollPaymentHandoffs } from './poll';
import { answerPaymentHandoff } from './reply';

const harness = vi.hoisted(() => ({ db: undefined as unknown as TestDb }));
vi.mock('~/lib/db', () => ({ db: () => harness.db.database }));

import { POST as answer } from '../../../app/api/signup/l/[code]/answer/route';
import { POST as live } from '../../../app/api/signup/l/[code]/live/route';
import { GET as state } from '../../../app/api/signup/l/[code]/state/route';
import { POST as view } from '../../../app/api/signup/l/[code]/view/route';
import ProviderLoginPage from '../../../app/l/[code]/page';

const LIVE = 'https://live.browser-use.com/s/fixture-live-view-token';
const HOST = 'register.example-rec.test';

beforeAll(async () => {
  harness.db = await createTestDb();
});
afterAll(async () => {
  await harness.db.close();
});
beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('DATABASE_URL', 'postgres://pglite.invalid/test');
  vi.stubEnv('PAYMENT_HANDOFF_ENABLED', 'true');
  vi.stubEnv('PAYMENT_HANDOFF_FAMILIES', '');
  vi.stubEnv('PAYMENT_HOLD_EXPIRY_ASK_ENABLED', '');
  vi.stubEnv('BROWSER_USE_PHONE_VIEWPORT', '');
});

function codeOf(url: string): string {
  const code = new URL(url).pathname.split('/').pop();
  if (!code) throw new Error('no code');
  return code;
}

async function family() {
  const seeded = await seedFamily(harness.db.database);
  const childId = await seedChild(harness.db.database, seeded.familyId, 'Ada', 40);
  return { ...seeded, childId };
}

async function minted() {
  const seeded = await family();
  const begun = await beginPaymentHandoff(harness.db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    offerId: null,
    childId: seeded.childId,
    lane: 'dry_run',
    providerHost: HOST,
    programLabel: 'Preschool Swim Sat 9:00',
    registrationUrl: `https://${HOST}/cart`,
    quotedCents: 9800,
    liveViewUrl: LIVE,
    browserId: 'browser-pay',
    sessionId: 'session-pay',
    runId: 'run-pay',
    holdExpiresAt: new Date(Date.now() + 15 * 60_000),
    sessionStartsAt: new Date('2027-01-09T14:00:00.000Z'),
    sessionEndsAt: new Date('2027-01-09T14:45:00.000Z'),
    now: new Date(),
  });
  if (begun.status !== 'minted') throw new Error(begun.status);
  return { ...seeded, ...begun, code: codeOf(begun.url) };
}

describe('payment /l routes', () => {
  it('hides the page when the flag is off and never returns the live view', async () => {
    const row = await minted();
    vi.stubEnv('PAYMENT_HANDOFF_ENABLED', '');
    const hidden = await state(new Request('https://app.example.test/state'), {
      params: Promise.resolve({ code: row.code }),
    });
    expect(hidden.status).toBe(404);

    vi.stubEnv('PAYMENT_HANDOFF_ENABLED', 'true');
    const open = await state(new Request('https://app.example.test/state'), {
      params: Promise.resolve({ code: row.code }),
    });
    const body = (await open.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      purpose: 'payment',
      status: 'ready',
      program: 'Preschool Swim Sat 9:00',
      child: 'Ada',
      provider: HOST,
      priceCents: 9800,
      confirmationNumber: null,
      calendarUrl: null,
      phoneViewport: false,
    });
    expect(JSON.stringify(body)).not.toContain('live.browser-use.com');

    const seen = await view(new Request('https://app.example.test/view', { method: 'POST' }), {
      params: Promise.resolve({ code: row.code }),
    });
    expect(seen.status).toBe(204);
    const [attempt] = await harness.db.database
      .select()
      .from(schema.paymentAttempts)
      .where(eq(schema.paymentAttempts.id, row.attemptId));
    expect(attempt?.openedAt).not.toBeNull();
    expect(attempt?.status).toBe('paying');

    const started = await answer(
      new Request('https://app.example.test/answer', {
        method: 'POST',
        body: JSON.stringify({ action: 'start' }),
      }),
      { params: Promise.resolve({ code: row.code }) },
    );
    expect((await started.json()) as { status: string }).toMatchObject({ status: 'paying' });

    const embedded = await live(new Request('https://app.example.test/live', { method: 'POST' }), {
      params: Promise.resolve({ code: row.code }),
    });
    expect(await embedded.json()).toEqual({ liveViewUrl: LIVE });

    const html = renderToStaticMarkup(
      await ProviderLoginPage({ params: Promise.resolve({ code: row.code }) }),
    );
    expect(html).not.toContain('type="password"');
  });
});

describe('payment handoff family list', () => {
  it('produces no /l link and no parent text for a family off the list', async () => {
    const listed = await family();
    const other = await family();
    vi.stubEnv('PAYMENT_HANDOFF_FAMILIES', listed.familyId);
    const now = new Date();
    const denied = await beginPaymentHandoff(harness.db.database, {
      familyId: other.familyId,
      parentUserId: other.parentUserId,
      offerId: null,
      childId: other.childId,
      lane: 'dry_run',
      providerHost: HOST,
      programLabel: 'Preschool Swim Sat 9:00',
      registrationUrl: `https://${HOST}/cart`,
      quotedCents: 9800,
      liveViewUrl: LIVE,
      browserId: 'browser-pay',
      sessionId: 'session-pay',
      runId: 'run-pay',
      holdExpiresAt: new Date(now.getTime() + 15 * 60_000),
      sessionStartsAt: null,
      sessionEndsAt: null,
      now,
    });
    expect(denied).toEqual({ status: 'flag_off' });
    const attempts = await harness.db.database
      .select()
      .from(schema.paymentAttempts)
      .where(eq(schema.paymentAttempts.familyId, other.familyId));
    const links = await harness.db.database
      .select()
      .from(schema.providerLoginLinks)
      .where(eq(schema.providerLoginLinks.familyId, other.familyId));
    expect(attempts).toEqual([]);
    expect(links).toEqual([]);

    const texts: string[] = [];
    const told = await notifyPaymentStop(
      harness.db.database,
      {
        offerId: listed.familyId,
        familyId: other.familyId,
        parentUserId: other.parentUserId,
        childId: other.childId,
        providerHost: HOST,
        programLabel: 'Preschool Swim Sat 9:00',
        registrationUrl: `https://${HOST}/cart`,
        quotedCents: 9800,
        liveViewUrl: LIVE,
        browserId: null,
        sessionId: null,
        runId: null,
        holdExpiresAt: new Date(now.getTime() + 15 * 60_000),
        sessionStartsAt: null,
        sessionEndsAt: null,
        childFirstName: 'Bea',
        language: null,
        now,
      },
      {
        write: async () => {
          texts.push('written');
          return { status: 'written', text: 'Pay at https://app.villagehale.com/l/ShouldNot' };
        },
        deliver: async (body) => {
          texts.push(body);
          return 'sent';
        },
        page: async () => {
          texts.push('paged');
        },
      },
    );
    expect(told).toBeNull();
    expect(texts).toEqual([]);
    expect(texts.join('')).not.toContain('/l/');

    const payUrl = 'https://app.villagehale.com/l/OffListPay1';
    const [nudge] = await harness.db.database
      .insert(schema.paymentAttempts)
      .values({
        familyId: other.familyId,
        parentUserId: other.parentUserId,
        childId: other.childId,
        lane: 'dry_run',
        providerHost: HOST,
        programLabel: 'Preschool Swim Sat 9:00',
        status: 'ready',
        payUrl,
        holdExpiresAt: new Date(now.getTime() + 4 * 60_000),
        mailDueAt: new Date(now.getTime() + 60 * 60_000),
        createdAt: new Date(now.getTime() - 11 * 60_000),
        updatedAt: now,
      })
      .returning();
    const [lapsed] = await harness.db.database
      .insert(schema.paymentAttempts)
      .values({
        familyId: other.familyId,
        parentUserId: other.parentUserId,
        childId: other.childId,
        lane: 'plan',
        providerHost: HOST,
        programLabel: 'Preschool Swim Sat 9:00',
        status: 'ready',
        payUrl,
        holdExpiresAt: new Date(now.getTime() - 60_000),
        mailDueAt: new Date(now.getTime() + 60 * 60_000),
        createdAt: new Date(now.getTime() - 20 * 60_000),
        updatedAt: now,
      })
      .returning();
    if (!nudge || !lapsed) throw new Error('no attempt');
    const seen: PaymentNoticeFacts[] = [];
    await pollPaymentHandoffs(harness.db.database, now, {
      readPage: async () => ({ ...EMPTY_PAGE, read: 'no_browser' as const }),
      readMail: async () => ({ status: 'not_connected' as const }),
      classify: async () => null,
      recordBooking: async () => {
        throw new Error('unexpected');
      },
      write: async (facts) => {
        seen.push(facts);
        return { status: 'written' as const, text: `Still time ${payUrl}` };
      },
      deliver: async () => 'sent' as const,
      stopBrowser: async () => undefined,
      page: async () => undefined,
    });
    expect(seen).toEqual([]);
    const [untouched] = await harness.db.database
      .select()
      .from(schema.paymentAttempts)
      .where(eq(schema.paymentAttempts.id, nudge.id));
    expect(untouched?.nudgeSentAt).toBeNull();
    expect(untouched?.status).toBe('ready');
    const [held] = await harness.db.database
      .select()
      .from(schema.paymentAttempts)
      .where(eq(schema.paymentAttempts.id, lapsed.id));
    expect(held?.status).toBe('ready');
    expect(held?.rerunAt).toBeNull();

    const reply = await answerPaymentHandoff(
      harness.db.database,
      {
        familyId: other.familyId,
        parentUserId: other.parentUserId,
        body: 'opening it',
        now,
      },
      {
        classify: async () => {
          throw new Error('a family off the list is not read');
        },
        readPage: async () => ({ ...EMPTY_PAGE, read: 'no_browser' }),
        readDetection: async () => null,
        recordBooking: async () => {
          throw new Error('unexpected');
        },
        write: async () => {
          texts.push('reply');
          return { status: 'written', text: 'Here is https://app.villagehale.com/l/ReplyNo' };
        },
        deliver: async () => 'sent',
        stopBrowser: async () => undefined,
        page: async () => undefined,
      },
    );
    expect(reply).toBeNull();
    expect(texts).toEqual([]);

    const allowed = await beginPaymentHandoff(harness.db.database, {
      familyId: listed.familyId,
      parentUserId: listed.parentUserId,
      offerId: null,
      childId: listed.childId,
      lane: 'dry_run',
      providerHost: HOST,
      programLabel: 'Preschool Swim Sat 9:00',
      registrationUrl: `https://${HOST}/cart`,
      quotedCents: 9800,
      liveViewUrl: LIVE,
      browserId: 'browser-listed',
      sessionId: 'session-listed',
      runId: 'run-listed',
      holdExpiresAt: new Date(now.getTime() + 15 * 60_000),
      sessionStartsAt: null,
      sessionEndsAt: null,
      now,
    });
    expect(allowed.status).toBe('minted');
    if (allowed.status === 'minted') expect(allowed.url).toContain('/l/');
    await harness.db.database
      .update(schema.paymentAttempts)
      .set({ status: 'expired' })
      .where(eq(schema.paymentAttempts.familyId, other.familyId));
    await harness.db.database
      .update(schema.paymentAttempts)
      .set({ status: 'expired' })
      .where(eq(schema.paymentAttempts.familyId, listed.familyId));
  });
});

describe('payment handoff poller', () => {
  it('nudges three to five minutes before the hold ends, with the link and the child', async () => {
    const seeded = await family();
    const now = new Date();
    const payUrl = 'https://app.villagehale.com/l/PayFixture1';
    const [early] = await harness.db.database
      .insert(schema.paymentAttempts)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        childId: seeded.childId,
        lane: 'dry_run',
        providerHost: HOST,
        programLabel: 'Preschool Swim Sat 9:00',
        status: 'ready',
        payUrl,
        holdExpiresAt: new Date(now.getTime() + 10 * 60_000),
        mailDueAt: new Date(now.getTime() + 60 * 60_000),
        createdAt: new Date(now.getTime() - 4 * 60_000),
        updatedAt: now,
      })
      .returning();
    if (!early) throw new Error('no attempt');
    const seen: PaymentNoticeFacts[] = [];
    const ports = {
      readPage: async () => ({ ...EMPTY_PAGE, read: 'no_browser' as const }),
      readMail: async () => ({ status: 'not_connected' as const }),
      classify: async () => null,
      recordBooking: async () => {
        throw new Error('unexpected');
      },
      write: async (facts: PaymentNoticeFacts) => {
        seen.push(facts);
        return { status: 'written' as const, text: 'About four minutes left.' };
      },
      deliver: async () => 'sent' as const,
      stopBrowser: async () => undefined,
      page: async () => undefined,
    };
    await pollPaymentHandoffs(harness.db.database, now, ports);
    expect(seen.filter((facts) => facts.moment === 'nudge')).toEqual([]);

    const [due] = await harness.db.database
      .insert(schema.paymentAttempts)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        childId: seeded.childId,
        lane: 'dry_run',
        providerHost: HOST,
        programLabel: 'Preschool Swim Sat 9:00',
        status: 'ready',
        payUrl,
        holdExpiresAt: new Date(now.getTime() + 4 * 60_000),
        mailDueAt: new Date(now.getTime() + 60 * 60_000),
        createdAt: new Date(now.getTime() - 11 * 60_000),
        updatedAt: now,
      })
      .returning();
    if (!due) throw new Error('no due attempt');
    await pollPaymentHandoffs(harness.db.database, now, ports);
    await pollPaymentHandoffs(harness.db.database, now, ports);
    expect(
      seen
        .filter((facts) => facts.moment === 'nudge')
        .map((facts) => ({
          moment: facts.moment,
          link: facts.link,
          childFirstName: facts.childFirstName,
          minsLeft: facts.minsLeft,
        })),
    ).toEqual([{ moment: 'nudge', link: payUrl, childFirstName: 'Ada', minsLeft: 4 }]);

    await harness.db.database
      .update(schema.paymentAttempts)
      .set({ nudgeSentAt: null, openedAt: now })
      .where(eq(schema.paymentAttempts.id, due.id));
    await pollPaymentHandoffs(harness.db.database, now, ports);
    expect(seen.filter((facts) => facts.moment === 'nudge')).toHaveLength(1);
  });

  it('records a booking and a calendar link when the page is paid, and skips Google without a connection', async () => {
    const seeded = await family();
    const [row] = await harness.db.database
      .insert(schema.paymentAttempts)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        childId: seeded.childId,
        lane: 'plan',
        providerHost: HOST,
        programLabel: 'Preschool Swim Sat 9:00',
        status: 'paid',
        confirmationNumber: 'R-55120',
        amountCents: 9800,
        currency: 'cad',
        holdExpiresAt: new Date(Date.now() + 10 * 60_000),
        sessionStartsAt: new Date('2027-01-09T14:00:00.000Z'),
        sessionEndsAt: new Date('2027-01-09T14:45:00.000Z'),
        paidAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    if (!row) throw new Error('no attempt');
    const booked = await recordPaidBooking(harness.db.database, row, new Date());
    expect(booked.booking).toBe('written');
    if (booked.booking !== 'written') return;
    expect(booked.calendarUrl).toContain('/api/ics/event/');
    expect(
      booked.google === 'skipped' ||
        booked.google === 'flag_off' ||
        booked.google === 'not_connected',
    ).toBe(true);
    const [booking] = await harness.db.database
      .select()
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.id, booked.bookingId));
    expect(booking?.providerHost).toBe(HOST);
    expect(JSON.stringify(booking)).not.toContain('R-55120');
  });

  it('retries a paid row until the booking and the confirmation exist, then pages', async () => {
    const seeded = await family();
    const now = new Date();
    await harness.db.database
      .update(schema.paymentAttempts)
      .set({ status: 'failed', updatedAt: now })
      .where(eq(schema.paymentAttempts.status, 'ready'));
    await harness.db.database
      .update(schema.paymentAttempts)
      .set({ status: 'failed', updatedAt: now })
      .where(eq(schema.paymentAttempts.status, 'paying'));
    await harness.db.database
      .update(schema.paymentAttempts)
      .set({ paidToldAt: now, paidBooking: 'no_session', updatedAt: now })
      .where(eq(schema.paymentAttempts.status, 'paid'));
    const [row] = await harness.db.database
      .insert(schema.paymentAttempts)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        childId: seeded.childId,
        lane: 'plan',
        providerHost: HOST,
        programLabel: 'Preschool Swim Sat 9:00',
        status: 'paying',
        browserId: 'browser-paid',
        holdExpiresAt: new Date(now.getTime() + 10 * 60_000),
        mailDueAt: new Date(now.getTime() + 60 * 60_000),
        sessionStartsAt: new Date('2027-01-09T14:00:00.000Z'),
        sessionEndsAt: new Date('2027-01-09T14:45:00.000Z'),
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new Error('no attempt');
    let fails = 1;
    const pages: string[] = [];
    const sent: string[] = [];
    const ports = {
      readPage: async (input: { browserId: string | null }) =>
        input.browserId === 'browser-paid'
          ? {
              read: 'ok' as const,
              host: HOST,
              path: '/pay',
              onProviderHost: true,
              title: 'Pay',
              nodes: [],
            }
          : { ...EMPTY_PAGE, read: 'no_browser' as const },
      readMail: async () => ({ status: 'not_connected' as const }),
      classify: async () => ({
        outcome: 'paid' as const,
        confirmationNumber: 'A-48213',
        amountCents: 1815,
        currency: 'cad' as const,
      }),
      recordBooking: async (attempt: typeof row, at: Date) => {
        if (fails > 0) {
          fails -= 1;
          throw new Error('booking_down');
        }
        return recordPaidBooking(harness.db.database, attempt, at);
      },
      write: async () => ({ status: 'written' as const, text: 'You are in.' }),
      deliver: async (input: { dedupeKey: string }) => {
        sent.push(input.dedupeKey);
        return 'sent' as const;
      },
      stopBrowser: async () => undefined,
      page: async (input: { reason: string }) => {
        pages.push(input.reason);
      },
    };
    await pollPaymentHandoffs(harness.db.database, now, ports);
    const [afterThrow] = await harness.db.database
      .select()
      .from(schema.paymentAttempts)
      .where(eq(schema.paymentAttempts.id, row.id));
    expect(afterThrow?.status).toBe('paid');
    expect(afterThrow?.bookingId).toBeNull();
    expect(afterThrow?.paidToldAt).toBeNull();
    expect(afterThrow?.paidFinishTries).toBe(1);
    expect(pages).toEqual([]);

    await pollPaymentHandoffs(harness.db.database, now, ports);
    const [done] = await harness.db.database
      .select()
      .from(schema.paymentAttempts)
      .where(eq(schema.paymentAttempts.id, row.id));
    expect(done?.bookingId).not.toBeNull();
    expect(done?.paidToldAt).not.toBeNull();
    expect(sent).toEqual([`payment-handoff:${row.id}:paid`]);
    expect(pages).toEqual([]);

    const [stuck] = await harness.db.database
      .insert(schema.paymentAttempts)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        childId: seeded.childId,
        lane: 'plan',
        providerHost: HOST,
        programLabel: 'Preschool Swim Sat 9:00',
        status: 'paid',
        holdExpiresAt: new Date(now.getTime() + 10 * 60_000),
        paidAt: new Date(now.getTime() - 60_000),
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!stuck) throw new Error('no stuck attempt');
    const stuckPages: string[] = [];
    const stuckPorts = {
      ...ports,
      recordBooking: async () => {
        throw new Error('booking_down');
      },
      page: async (input: { reason: string }) => {
        stuckPages.push(input.reason);
      },
    };
    for (let attempt = 0; attempt < PAID_FINISH_LIMIT; attempt += 1) {
      await pollPaymentHandoffs(harness.db.database, now, stuckPorts);
    }
    await pollPaymentHandoffs(harness.db.database, now, stuckPorts);
    expect(stuckPages).toEqual(['paid_unfinished']);
  });

  it('finishes a newer paid row while a paged row is still stuck', async () => {
    const seeded = await family();
    const now = new Date();
    await harness.db.database
      .update(schema.paymentAttempts)
      .set({ status: 'failed', updatedAt: now })
      .where(eq(schema.paymentAttempts.status, 'ready'));
    await harness.db.database
      .update(schema.paymentAttempts)
      .set({ status: 'failed', updatedAt: now })
      .where(eq(schema.paymentAttempts.status, 'paying'));
    await harness.db.database
      .update(schema.paymentAttempts)
      .set({ paidToldAt: now, paidBooking: 'no_session', updatedAt: now })
      .where(eq(schema.paymentAttempts.status, 'paid'));
    const [paged] = await harness.db.database
      .insert(schema.paymentAttempts)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        childId: seeded.childId,
        lane: 'plan',
        providerHost: HOST,
        programLabel: 'Preschool Swim Sat 9:00',
        status: 'paid',
        holdExpiresAt: new Date(now.getTime() + 10 * 60_000),
        paidAt: new Date(now.getTime() - 10 * 60_000),
        paidPagedAt: now,
        paidFinishTries: PAID_FINISH_LIMIT,
        mailDueAt: new Date(now.getTime() + 60 * 60_000),
        createdAt: new Date(now.getTime() - 10 * 60_000),
        updatedAt: now,
      })
      .returning();
    const [newer] = await harness.db.database
      .insert(schema.paymentAttempts)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        childId: seeded.childId,
        lane: 'plan',
        providerHost: HOST,
        programLabel: 'Preschool Swim Sat 9:00',
        status: 'paid',
        holdExpiresAt: new Date(now.getTime() + 10 * 60_000),
        paidAt: new Date(now.getTime() - 60_000),
        sessionStartsAt: new Date('2027-01-09T14:00:00.000Z'),
        sessionEndsAt: new Date('2027-01-09T14:45:00.000Z'),
        mailDueAt: new Date(now.getTime() + 60 * 60_000),
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!paged || !newer) throw new Error('no attempt');
    const sent: string[] = [];
    await pollPaymentHandoffs(harness.db.database, now, {
      readPage: async () => ({ ...EMPTY_PAGE, read: 'no_browser' as const }),
      readMail: async () => ({ status: 'not_connected' as const }),
      classify: async () => null,
      recordBooking: async (attempt, at) => {
        if (attempt.id === paged.id) throw new Error('booking_down');
        return recordPaidBooking(harness.db.database, attempt, at);
      },
      write: async () => ({ status: 'written' as const, text: 'You are in.' }),
      deliver: async (input: { dedupeKey: string }) => {
        sent.push(input.dedupeKey);
        return 'sent' as const;
      },
      stopBrowser: async () => undefined,
      page: async () => undefined,
    });
    const [pagedAfter] = await harness.db.database
      .select()
      .from(schema.paymentAttempts)
      .where(eq(schema.paymentAttempts.id, paged.id));
    const [newerAfter] = await harness.db.database
      .select()
      .from(schema.paymentAttempts)
      .where(eq(schema.paymentAttempts.id, newer.id));
    expect(pagedAfter?.paidFinishTries).toBe(PAID_FINISH_LIMIT);
    expect(pagedAfter?.paidToldAt).toBeNull();
    expect(newerAfter?.bookingId).not.toBeNull();
    expect(newerAfter?.paidToldAt).not.toBeNull();
    expect(sent).toEqual([`payment-handoff:${newer.id}:paid`]);
  });
});

describe('payment handoff replies', () => {
  it('answers a start with a written text and stops the browser on never mind', async () => {
    const row = await minted();
    const stopped: string[] = [];
    const moments: string[] = [];
    const ports = {
      classify: async () => ({ verdict: 'start' as const }),
      readPage: async () => ({ ...EMPTY_PAGE, read: 'no_browser' as const }),
      readDetection: async () => null,
      recordBooking: async () => {
        throw new Error('unexpected');
      },
      write: async (facts: {
        moment: string;
        link: string | null;
        childFirstName: string | null;
      }) => {
        moments.push(facts.moment);
        return {
          status: 'written' as const,
          text: facts.link ? `Tap to pay.\n\n${facts.link}` : 'Tap to pay.',
        };
      },
      deliver: async () => 'sent' as const,
      stopBrowser: async (browserId: string) => {
        stopped.push(browserId);
      },
      page: async () => undefined,
    };
    const started = await answerPaymentHandoff(
      harness.db.database,
      {
        familyId: row.familyId,
        parentUserId: row.parentUserId,
        body: 'opening it',
        now: new Date(),
      },
      ports,
    );
    expect(started?.reply).toBeTruthy();
    expect(started?.deliverOnThread).toBe(true);
    expect(moments).toEqual(['starting']);
    const [afterStart] = await harness.db.database
      .select()
      .from(schema.paymentAttempts)
      .where(eq(schema.paymentAttempts.id, row.attemptId));
    expect(afterStart?.engagedAt).not.toBeNull();

    const dropped = await answerPaymentHandoff(
      harness.db.database,
      {
        familyId: row.familyId,
        parentUserId: row.parentUserId,
        body: 'never mind',
        now: new Date(),
      },
      { ...ports, classify: async () => ({ verdict: 'never_mind' as const }) },
    );
    expect(stopped).toEqual(['browser-pay']);
    expect(dropped?.reply).toBeTruthy();
    const [attempt] = await harness.db.database
      .select()
      .from(schema.paymentAttempts)
      .where(eq(schema.paymentAttempts.id, row.attemptId));
    expect(attempt?.status).toBe('failed');
    expect(attempt?.engagedAt).not.toBeNull();
  });

  it('asks on an unclear reply and does not mark the handoff engaged', async () => {
    const row = await minted();
    const reply = await answerPaymentHandoff(
      harness.db.database,
      {
        familyId: row.familyId,
        parentUserId: row.parentUserId,
        body: 'hmm',
        now: new Date(),
      },
      {
        classify: async () => ({
          verdict: 'unclear' as const,
          question: 'Did the payment go through?',
        }),
        readPage: async () => ({ ...EMPTY_PAGE, read: 'no_browser' }),
        readDetection: async () => null,
        recordBooking: async () => {
          throw new Error('unexpected');
        },
        write: async () => {
          throw new Error('unclear uses the reader question');
        },
        deliver: async () => 'sent',
        stopBrowser: async () => undefined,
        page: async () => undefined,
      },
    );
    expect(reply).toMatchObject({
      claimed: true,
      outcome: 'payment_unclear',
      reply: 'Did the payment go through?',
    });
    const [attempt] = await harness.db.database
      .select()
      .from(schema.paymentAttempts)
      .where(eq(schema.paymentAttempts.id, row.attemptId));
    expect(attempt?.engagedAt).toBeNull();
    expect(attempt?.status).toBe('ready');
    expect(attempt?.rerunAt).toBeNull();
  });
});

describe('pay link facts', () => {
  it('says the class time, the city and the currency, and does not round the hold up', async () => {
    const now = new Date('2026-01-10T14:00:00.000Z');
    expect(classDayTime(new Date('2026-01-10T14:30:00.000Z'), 'America/Toronto')).toBe(
      'Sat Jan 10 at 9:30 AM',
    );
    expect(
      currencyFromTerms({ currency: 'cad' } as Parameters<typeof currencyFromTerms>[0], null),
    ).toBe('cad');
    const facts = payLinkFacts(
      {
        offerId: 'offer',
        familyId: 'family',
        parentUserId: 'parent',
        childId: 'child',
        providerHost: HOST,
        programLabel: 'Swim Kids 3',
        registrationUrl: `https://${HOST}/swim`,
        quotedCents: 1815,
        liveViewUrl: LIVE,
        browserId: null,
        sessionId: null,
        runId: null,
        holdExpiresAt: new Date(now.getTime() + 14 * 60_000 + 30_000),
        sessionStartsAt: new Date('2026-01-10T14:30:00.000Z'),
        sessionEndsAt: null,
        childFirstName: 'Pip',
        language: null,
        city: 'Toronto',
        dayTime: 'Sat Jan 10 at 9:30',
        currency: 'cad',
        now,
      },
      'https://app.villagehale.com/l/PayFixture1',
    );
    expect(facts.holdMinutes).toBe(10);
    expect(facts.city).toBe('Toronto');
    expect(facts.dayTime).toBe('Sat Jan 10 at 9:30');
    expect(facts.currency).toBe('cad');

    const seeded = await family();
    await harness.db.database
      .update(schema.families)
      .set({ city: 'Toronto' })
      .where(eq(schema.families.id, seeded.familyId));
    await harness.db.database
      .update(schema.users)
      .set({ timezone: 'America/Toronto' })
      .where(eq(schema.users.id, seeded.parentUserId));
    const context = await readPayLinkContext(harness.db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerId: null,
      sessionStartsAt: new Date('2026-01-10T14:30:00.000Z'),
    });
    expect(context).toEqual({
      city: 'Toronto',
      dayTime: 'Sat Jan 10 at 9:30 AM',
      currency: null,
    });
  });

  it('hands the ready-to-pay writer a 12-hour Toronto class time, not 18:45', async () => {
    // Prod, 2026-12-30: "Gymnastics - Beginner (Tue Jan 5 at 18:45) is ready to pay."
    // ActiveNet stores 18:45 America/Toronto as 2027-01-05T23:45:00.000Z.
    const startsAt = new Date('2027-01-05T23:45:00.000Z');
    expect(classDayTime(startsAt, 'America/Toronto')).not.toBe('Tue Jan 5 at 18:45');

    const seeded = await family();
    // The users.timezone default is UTC. The class clock is still Toronto's.
    await harness.db.database
      .update(schema.users)
      .set({ timezone: 'UTC' })
      .where(eq(schema.users.id, seeded.parentUserId));
    const registrationUrl =
      'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/1';
    const offer = await recordSignupOffer(harness.db.database, {
      familyId: seeded.familyId,
      childId: seeded.childId,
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
      now: new Date('2026-12-30T21:26:00.000Z'),
    });
    if (!offer.ok) throw new Error(offer.reason);
    const seen: PaymentNoticeFacts[] = [];
    const now = new Date('2026-12-30T21:26:00.000Z');
    const told = await notifyPaymentStop(
      harness.db.database,
      {
        offerId: offer.id,
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        childId: seeded.childId,
        providerHost: 'anc.ca.apm.activecommunities.com',
        programLabel: 'Gymnastics - Beginner',
        registrationUrl,
        quotedCents: 6210,
        liveViewUrl: LIVE,
        browserId: 'browser-gym',
        sessionId: 'session-gym',
        runId: 'run-gym',
        holdExpiresAt: new Date(now.getTime() + 15 * 60_000),
        sessionStartsAt: startsAt,
        sessionEndsAt: new Date('2027-01-06T00:45:00.000Z'),
        childFirstName: 'Ada',
        language: null,
        now,
      },
      {
        write: async (facts) => {
          seen.push(facts);
          return { status: 'written', text: 'Pay when you can.' };
        },
        deliver: async () => 'sent',
        page: async () => undefined,
      },
    );
    expect(told).toBe('sent');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.dayTime).toBe('Tue Jan 5 at 6:45 PM');
    expect(seen[0]?.dayTime).not.toContain('18:45');
  });
});
