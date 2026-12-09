import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { beginPaymentHandoff } from './handoff';
import { EMPTY_PAGE } from './page-read';
import { pollPaymentHandoffs } from './poll';
import { recordPaidBooking } from './paid';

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

describe('payment handoff poller', () => {
  it('nudges once when the page has not been opened', async () => {
    const seeded = await family();
    const created = new Date(Date.now() - 4 * 60_000);
    const [row] = await harness.db.database
      .insert(schema.paymentAttempts)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        childId: seeded.childId,
        lane: 'dry_run',
        providerHost: HOST,
        programLabel: 'Preschool Swim Sat 9:00',
        status: 'ready',
        holdExpiresAt: new Date(Date.now() + 10 * 60_000),
        mailDueAt: new Date(Date.now() + 60 * 60_000),
        createdAt: created,
        updatedAt: created,
      })
      .returning();
    if (!row) throw new Error('no attempt');
    const moments: string[] = [];
    const sent: string[] = [];
    const ports = {
      readPage: async () => ({ ...EMPTY_PAGE, read: 'no_browser' as const }),
      readMail: async () => ({ status: 'not_connected' as const }),
      classify: async () => null,
      write: async (facts: { moment: string }) => {
        moments.push(facts.moment);
        return { status: 'written' as const, text: 'The page is still open.' };
      },
      deliver: async (input: { dedupeKey: string }) => {
        sent.push(input.dedupeKey);
        return 'sent' as const;
      },
      stopBrowser: async () => undefined,
      page: async () => undefined,
    };
    const now = new Date();
    await pollPaymentHandoffs(harness.db.database, now, ports);
    await pollPaymentHandoffs(harness.db.database, now, ports);
    expect(moments.filter((moment) => moment === 'nudge')).toEqual(['nudge']);
    expect(sent).toEqual([`payment-handoff:${row.id}:nudge`]);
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
    expect(booked.google === 'skipped' || booked.google === 'flag_off' || booked.google === 'not_connected').toBe(
      true,
    );
    const [booking] = await harness.db.database
      .select()
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.id, booked.bookingId));
    expect(booking?.providerHost).toBe(HOST);
    expect(JSON.stringify(booking)).not.toContain('R-55120');
  });
});
