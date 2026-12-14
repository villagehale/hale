import { randomUUID } from 'node:crypto';
import { invokeTool } from '@hale/agent';
import type { GuardDeps } from '@hale/agent';
import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { declineDraftedAction } from '~/lib/actions/decline';
import { approvalForCalendarYes, pairedDraftsForCalendarNo } from '~/lib/channel/calendar-ask';
import { findPendingIdenticalCalendarAdd } from '~/lib/channel/coach/draft';
import { productionChannelCoachPorts } from '~/lib/channel/coach/runtime';
import { buildChannelCoachTools, createTurnOfferLedger } from '~/lib/channel/coach/tools';
import { groupPlanDraftPort } from '~/lib/channel/group-plan/stamp';
import { emailAlertAddHandler } from '~/lib/channel/router/handlers';
import type { HandlerContext, HandlerVerdict, ResolvedAnswer } from '~/lib/channel/router/route';
import { defaultOpenQuestionReader } from '~/lib/channel/router/wiring';
import { applyProviderChange } from '~/lib/loop/reminders/provider-change';
import { defaultReminderRunDeps, runReminderCron } from '~/lib/loop/reminders/run';
import { type TestDb, createTestDb, seedFamily, seedIntegration } from '~/lib/testing/pglite';
import {
  COACH_CALENDAR_INTEGRATION_ID,
  EMAIL_ALERT_EVENT_DURATION_MS,
  EMAIL_ALERT_OFFER_TTL_MS,
  handleEmailAlertOfferReply,
  loadOpenEmailAlertOffers,
  recordCoachCalendarOffer,
  recordEmailAlertOffer,
} from './email-alert-offer';
import { untrackItem } from './kid-relevance/untrack';

/**
 * THE YES AT THE END OF AN EMAIL ALERT, against the real DDL.
 *
 * pglite rather than fakes, because everything that could be wrong here is SQL: which
 * `source` the reminder scheduler and the weekly-plan composer each read (they agree on
 * exactly one value), the partial index behind "is this offer still open", the guarded
 * update that claims the placement, and the arbitration that decides whether a bare YES
 * belongs to this offer at all. A fake reader answers all four from whatever it was
 * handed.
 *
 * The ARBITRATION case is built out of real rows on purpose: a drafted `actions` row and
 * an offer row, read by the SHIPPED `defaultOpenQuestionReader`. #649's bug was a YES
 * landing on the wrong question, so "it is not stolen" has to be proven by the reader
 * production uses, not by a hand-built list.
 */

let db: TestDb;
let family: { familyId: string; parentUserId: string };

const NOW = new Date('2026-09-17T15:00:00.000Z');
/** Inside the reminder scheduler's 8-day horizon, and a Saturday morning in Toronto. */
const STARTS_AT = new Date('2026-09-19T13:00:00.000Z');
const TITLE = 'Picture day';
const PRIVATE = { surface: 'private' } as const;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  family = await seedFamily(db.database);
  await db.database
    .update(schema.users)
    .set({ timezone: 'America/Toronto' })
    .where(eq(schema.users.id, family.parentUserId));
  // The voice stage is an LLM call and this suite is about the week, not the wording.
  vi.stubEnv('VOICE_DISABLED', 'true');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The outbound row an alert would have claimed — the offer's provenance, and NOT NULL,
 * so every offer in this suite hangs off a text that actually went out. */
async function sentAlert(): Promise<string> {
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'email_alert',
      templateKey: 'connector:email_alert',
      dedupeKey: `email_alert:${randomUUID()}:m1`,
      status: 'sent',
      sentAt: NOW,
      // The alert went out BEFORE anything this suite does with it. Left to default the
      // row would carry the wall clock and read as Hale's newest word, which is the one
      // thing it never is.
      createdAt: NOW,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('no ledger row');
  return row.id;
}

/** An inbound the parent sent, and Hale has not answered yet. */
async function sentIn(at: Date): Promise<string> {
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      channel: 'sms',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      sentAt: at,
      createdAt: at,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('no ledger row');
  return row.id;
}

/** An outbound row Hale actually sent this parent — the receipt a resolution is closed
 * against, or the unrelated text that takes the last word away from it. */
async function sentOut(at: Date): Promise<string> {
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'reply',
      status: 'sent',
      sentAt: at,
      createdAt: at,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('no ledger row');
  return row.id;
}

/** The receipt a handler's `afterSend` is handed: a real row, because the resolution is
 * closed against the message that carried it. */
function receipt(at: Date = NOW): Promise<string> {
  return sentOut(at);
}

async function seedOffer(
  over: Partial<typeof schema.emailAlertOffers.$inferInsert> = {},
): Promise<string> {
  const [row] = await db.database
    .insert(schema.emailAlertOffers)
    .values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: randomUUID(),
      messageId: randomUUID(),
      kind: 'new_event',
      title: TITLE,
      startsAt: STARTS_AT,
      location: 'the gym',
      channelMessageId: await sentAlert(),
      expiresAt: new Date(NOW.getTime() + EMAIL_ALERT_OFFER_TTL_MS),
      ...over,
    })
    .returning({ id: schema.emailAlertOffers.id });
  if (!row) throw new Error('no offer row');
  return row.id;
}

/** A booking row. `channelMessageId` defaults to null: the quiet path writes one
 * with no text of its own. */
async function seedBooking(
  over: Partial<typeof schema.activityBookings.$inferInsert> & {
    integrationId: string;
    messageId: string;
  },
): Promise<void> {
  await db.database.insert(schema.activityBookings).values({
    familyId: family.familyId,
    parentUserId: family.parentUserId,
    providerHost: 'recreation.brookfield.example.ca',
    title: TITLE,
    firstSessionAt: STARTS_AT,
    channelMessageId: null,
    ...over,
  });
}

/** The queued alert's payload, as a sent candidate still holds it. `offer` and
 * `booking` are only the fields this suite's stamp reads. */
async function seedQueuedOffer(
  integrationId: string,
  messageId: string,
  emailAlert: { offer: Record<string, unknown> | null; booking: Record<string, unknown> | null },
): Promise<void> {
  await db.database.insert(schema.proactiveCandidates).values({
    familyId: family.familyId,
    parentUserId: family.parentUserId,
    kind: 'email_alert',
    category: 'email_alert',
    templateKey: 'connector:email_alert',
    what: '',
    why: 'email_alert',
    dedupeKey: `email_alert:${randomUUID()}`,
    status: 'sent',
    payload: {
      auditVerb: 'email_alert_sent',
      emailAlert: {
        integrationId,
        messageId,
        offer: emailAlert.offer,
        booking: emailAlert.booking,
      },
    },
  });
}

/** One inbound turn, with the open-question list the router would have read. Defaults to
 * the SHIPPED reader over this family's real rows. */
async function turn(
  body: string,
  over: { resolved?: ResolvedAnswer; open?: 'real' | 'none' } = {},
): Promise<HandlerContext> {
  const open =
    over.open === 'none'
      ? []
      : await defaultOpenQuestionReader().open(db.database, {
          familyId: family.familyId,
          parentUserId: family.parentUserId,
          now: NOW,
        });
  return {
    familyId: family.familyId,
    parentUserId: family.parentUserId,
    conversationId: randomUUID(),
    body,
    send: async () => ({ providerMessageId: 'prov-1', channel: 'sms' as const }),
    now: NOW,
    resolved: over.resolved ?? null,
    openQuestions: async () => open,
    inboundChannelMessageId: randomUUID(),
  };
}

/** The receipt echoes the facts. The test reads the title and the instant, never a template. */
function handler() {
  return emailAlertAddHandler({
    writeReceipt: {
      write: async (facts) => `${facts.happened}|${facts.title}|${facts.when}`,
    },
  });
}

function reading(offerId: string, polarity: 'yes' | 'no'): ResolvedAnswer {
  return { kind: 'email_alert_add', questionId: offerId, polarity, confidence: 'high' };
}

function reply(body: string, over?: Parameters<typeof turn>[1]): Promise<HandlerVerdict> {
  return turn(body, over).then((ctx) => handler().handle(db.database, ctx));
}

/** A drafted change waiting for this family's approval — the other open question. */
async function seedDraftedAction(
  over: {
    title?: string;
    startsAt?: string;
    reviewerVerdict?: 'approved' | 'pending';
    draftedAt?: Date;
  } = {},
): Promise<string> {
  const [event] = await db.database
    .insert(schema.events)
    .values({
      familyId: family.familyId,
      source: 'channel_sms',
      eventType: 'channel_sms.calendar_intent',
      dedupHash: randomUUID(),
    })
    .returning({ id: schema.events.id });
  if (!event) throw new Error('no event row');
  const [action] = await db.database
    .insert(schema.actions)
    .values({
      familyId: family.familyId,
      eventId: event.id,
      actionType: 'calendar_add',
      payload: {
        title: over.title ?? 'Swim lessons',
        ...(over.startsAt ? { startsAt: over.startsAt } : {}),
      },
      userVisibleState: 'drafted_for_approval',
      reviewerVerdict: over.reviewerVerdict ?? 'approved',
      ...(over.draftedAt ? { draftedAt: over.draftedAt } : {}),
    })
    .returning({ id: schema.actions.id });
  if (!action) throw new Error('no action row');
  return action.id;
}

function events() {
  return db.database
    .select()
    .from(schema.familyEvents)
    .where(eq(schema.familyEvents.familyId, family.familyId));
}

function offers() {
  return db.database
    .select()
    .from(schema.emailAlertOffers)
    .where(eq(schema.emailAlertOffers.familyId, family.familyId));
}

describe('a YES puts the occasion on the family week', () => {
  it('writes ONE family_events row at the offered instant, and answers with it', async () => {
    const offerId = await seedOffer();

    const verdict = await reply('yes', { resolved: reading(offerId, 'yes') });

    expect(verdict).toMatchObject({ claimed: true, outcome: 'added' });
    if (!verdict.claimed) throw new Error('unreachable');
    expect(verdict.reply).toBe('added|Picture day|Saturday, Sep 19 at 9:00 a.m.');

    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      title: TITLE,
      location: 'the gym',
      // The ONE source both the reminder scheduler and the weekly-plan composer read.
      source: 'parent',
      createdBy: family.parentUserId,
      // The extraction's childRef is suggestive, never a binding — so no child is named,
      // and the teen gate is never handed a guess (rule #1).
      childId: null,
      sensitive: false,
      deletedAt: null,
    });
    // The INSTANT, not a wall clock: the offer carried an ISO instant and no timezone
    // arithmetic happens on this path.
    expect(rows[0]?.startsAt.toISOString()).toBe(STARTS_AT.toISOString());
    expect(rows[0]?.endsAt?.getTime()).toBe(STARTS_AT.getTime() + EMAIL_ALERT_EVENT_DURATION_MS);

    const audit = await db.database
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, family.familyId));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor: family.parentUserId,
      actionTaken: 'email_alert_event_added',
      targetTable: 'family_events',
      targetId: rows[0]?.id,
      // Enums only — never the title, never the place (rule #1).
      after: { kind: 'new_event' },
    });
  });

  it('stamps the placed event onto the booking born from the same email', async () => {
    // Two rows from ONE email, so the (connection, message) pair addresses both and no
    // third id crosses the router. This is what turns "the parent said yes" into "the
    // follow-up reader will defer to the placement reader, or not".
    const integrationId = randomUUID();
    const messageId = randomUUID();
    const channelMessageId = await sentAlert();
    const offerId = await seedOffer({
      integrationId,
      messageId,
      kind: 'booking_confirmation',
      channelMessageId,
    });
    await db.database.insert(schema.activityBookings).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId,
      messageId,
      providerHost: 'recreation.brookfield.example.ca',
      title: TITLE,
      firstSessionAt: STARTS_AT,
      channelMessageId,
    });

    await expect(reply('yes', { resolved: reading(offerId, 'yes') })).resolves.toMatchObject({
      claimed: true,
      outcome: 'added',
    });

    const [placed] = await events();
    const [booking] = await db.database
      .select()
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.familyId, family.familyId));
    expect(placed?.id).toBeDefined();
    expect(booking?.eventId).toBe(placed?.id);
  });

  it('stamps the same-message booking and leaves a second class row alone', async () => {
    // The (connection, message) stamp runs first. A second live row of the class
    // does not turn a hit into the ambiguous class lookup.
    const integrationId = randomUUID();
    const messageId = randomUUID();
    const offerId = await seedOffer({
      integrationId,
      messageId,
      kind: 'booking_confirmation',
    });
    await seedBooking({ integrationId, messageId });
    const otherMessageId = randomUUID();
    await seedBooking({ integrationId, messageId: otherMessageId });

    await expect(reply('yes', { resolved: reading(offerId, 'yes') })).resolves.toMatchObject({
      claimed: true,
      outcome: 'added',
    });

    const [placed] = await events();
    const rows = await db.database
      .select({
        messageId: schema.activityBookings.messageId,
        eventId: schema.activityBookings.eventId,
      })
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.familyId, family.familyId));
    expect(rows.find((row) => row.messageId === messageId)?.eventId).toBe(placed?.id);
    expect(rows.find((row) => row.messageId === otherMessageId)?.eventId).toBeNull();
  });

  it('stamps the live class when a later email holds the booking', async () => {
    // The offer keeps the queued message id. The booking was written by the later
    // email, under that email's id, while the alert sat queued (already_sent, quiet
    // path). Same class: the sender's domain, the canonical title, the UTC date.
    // A weekday abbreviation and a clock half an hour off are still that class.
    // A cancelled copy, and another family's copy, are not.
    const logged = vi.spyOn(console, 'error');
    const integrationId = randomUUID();
    const offerMessageId = randomUUID();
    const bookingMessageId = randomUUID();
    const offerId = await seedOffer({
      integrationId,
      messageId: offerMessageId,
      kind: 'booking_confirmation',
      title: 'Tadpole Swim Tuesday',
    });
    await seedBooking({
      integrationId,
      messageId: bookingMessageId,
      providerHost: 'Recreation.Brookfield.Example.ca',
      title: 'Tadpole Swim (Tues)',
      firstSessionAt: new Date(STARTS_AT.getTime() + 30 * 60 * 1000),
    });
    await seedBooking({
      integrationId,
      messageId: randomUUID(),
      title: 'Tadpole Swim Tuesday',
      cancelledAt: NOW,
    });
    const other = await seedFamily(db.database, 'Other Family');
    await db.database.insert(schema.activityBookings).values({
      familyId: other.familyId,
      parentUserId: other.parentUserId,
      integrationId,
      messageId: randomUUID(),
      providerHost: 'recreation.brookfield.example.ca',
      title: 'Tadpole Swim Tuesday',
      firstSessionAt: STARTS_AT,
    });

    await expect(reply('yes', { resolved: reading(offerId, 'yes') })).resolves.toMatchObject({
      claimed: true,
      outcome: 'added',
    });

    const [placed] = await events();
    const [booking] = await db.database
      .select()
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.messageId, bookingMessageId));
    expect(placed?.id).toBeDefined();
    expect(booking?.eventId).toBe(placed?.id);
    const cancelled = await db.database
      .select({ eventId: schema.activityBookings.eventId })
      .from(schema.activityBookings)
      .where(
        and(
          eq(schema.activityBookings.familyId, family.familyId),
          eq(schema.activityBookings.cancelledAt, NOW),
        ),
      );
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]?.eventId).toBeNull();
    const [theirs] = await db.database
      .select({ eventId: schema.activityBookings.eventId })
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.familyId, other.familyId));
    expect(theirs?.eventId).toBeNull();
    await expect(reply('yes', { resolved: reading(offerId, 'yes') })).resolves.toMatchObject({
      claimed: true,
      outcome: 'added',
    });
    await expect(events()).resolves.toHaveLength(1);
    expect(logged).not.toHaveBeenCalled();
  });

  it('does not stamp when two live rows share the class', async () => {
    // Two rows, one class. Guessing which one the follow-up should ask about is the
    // inconsistency the log names. Neither event id moves.
    const logged = vi.spyOn(console, 'error');
    const integrationId = randomUUID();
    const offerId = await seedOffer({
      integrationId,
      messageId: randomUUID(),
      kind: 'booking_confirmation',
      title: 'Tadpole Swim Tuesday',
    });
    await seedBooking({
      integrationId,
      messageId: randomUUID(),
      title: 'Tadpole Swim (Tues)',
    });
    await seedBooking({
      integrationId,
      messageId: randomUUID(),
      title: 'Tadpole Swim Tuesday',
      firstSessionAt: new Date(STARTS_AT.getTime() + 5 * 60 * 1000),
    });

    await expect(reply('yes', { resolved: reading(offerId, 'yes') })).resolves.toMatchObject({
      claimed: true,
      outcome: 'added',
    });

    await expect(events()).resolves.toHaveLength(1);
    const rows = await db.database
      .select({ eventId: schema.activityBookings.eventId })
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.familyId, family.familyId));
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.eventId === null)).toBe(true);
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ familyId: family.familyId }),
      expect.stringContaining('no booking row to stamp'),
    );
  });

  it('does not stamp the only live booking when the class date differs', async () => {
    // One row is not the class. The UTC date is part of the key, so the next day
    // stays unstamped and the log still fires.
    const logged = vi.spyOn(console, 'error');
    const integrationId = randomUUID();
    const offerId = await seedOffer({
      integrationId,
      messageId: randomUUID(),
      kind: 'booking_confirmation',
    });
    await seedBooking({
      integrationId,
      messageId: randomUUID(),
      firstSessionAt: new Date('2026-09-20T13:00:00.000Z'),
    });

    await expect(reply('yes', { resolved: reading(offerId, 'yes') })).resolves.toMatchObject({
      claimed: true,
      outcome: 'added',
    });

    const rows = await db.database
      .select({ eventId: schema.activityBookings.eventId })
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.familyId, family.familyId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.eventId).toBeNull();
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ familyId: family.familyId }),
      expect.stringContaining('no booking row to stamp'),
    );
  });

  it('stamps the provider the queued offer names, and not another class that day', async () => {
    // The offer payload carries the sender domain. A second provider's class with
    // the same title and date is not this one.
    const logged = vi.spyOn(console, 'error');
    const integrationId = randomUUID();
    const messageId = randomUUID();
    const offerId = await seedOffer({
      integrationId,
      messageId,
      kind: 'booking_confirmation',
      title: 'Tadpole Swim Tuesday',
    });
    const named = randomUUID();
    await seedQueuedOffer(integrationId, messageId, {
      offer: { providerHost: 'SeaLife.Example' },
      booking: null,
    });
    await seedBooking({
      integrationId,
      messageId: named,
      providerHost: 'sealife.example',
      title: 'Tadpole Swim (Tues)',
    });
    await seedBooking({
      integrationId,
      messageId: randomUUID(),
      providerHost: 'pool.example',
      title: 'Tadpole Swim Tuesday',
    });

    await expect(reply('yes', { resolved: reading(offerId, 'yes') })).resolves.toMatchObject({
      claimed: true,
      outcome: 'added',
    });

    const [placed] = await events();
    const rows = await db.database
      .select({
        messageId: schema.activityBookings.messageId,
        eventId: schema.activityBookings.eventId,
      })
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.familyId, family.familyId));
    expect(rows).toEqual(
      expect.arrayContaining([expect.objectContaining({ messageId: named, eventId: placed?.id })]),
    );
    expect(rows.find((row) => row.messageId !== named)?.eventId).toBeNull();
    expect(logged).not.toHaveBeenCalled();
  });

  it('derives the provider from the booking draft when the offer payload has no host', async () => {
    // Payloads queued before the offer carried a domain still have it on the
    // booking draft. That is the host the class key uses.
    const integrationId = randomUUID();
    const messageId = randomUUID();
    const offerId = await seedOffer({
      integrationId,
      messageId,
      kind: 'booking_confirmation',
      title: 'Tadpole Swim Tuesday',
    });
    const named = randomUUID();
    await seedQueuedOffer(integrationId, messageId, {
      offer: { kind: 'booking_confirmation', title: 'Tadpole Swim Tuesday' },
      booking: { providerHost: 'sealife.example' },
    });
    await seedBooking({
      integrationId,
      messageId: named,
      providerHost: 'sealife.example',
      title: 'Tadpole Swim Tuesday',
    });
    await seedBooking({
      integrationId,
      messageId: randomUUID(),
      providerHost: 'pool.example',
      title: 'Tadpole Swim Tuesday',
    });

    await expect(reply('yes', { resolved: reading(offerId, 'yes') })).resolves.toMatchObject({
      claimed: true,
      outcome: 'added',
    });

    const [placed] = await events();
    const rows = await db.database
      .select({
        messageId: schema.activityBookings.messageId,
        eventId: schema.activityBookings.eventId,
      })
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.familyId, family.familyId));
    expect(rows.find((row) => row.messageId === named)?.eventId).toBe(placed?.id);
    expect(rows.find((row) => row.messageId !== named)?.eventId).toBeNull();
  });

  it('leaves the booking alive with a NULL event when the parent says no', async () => {
    // A parent who keeps their own calendar is still booked. The absence of a stamp is
    // the absence of a calendar row, never the absence of the class.
    const integrationId = randomUUID();
    const messageId = randomUUID();
    const channelMessageId = await sentAlert();
    const offerId = await seedOffer({
      integrationId,
      messageId,
      kind: 'booking_confirmation',
      channelMessageId,
    });
    await db.database.insert(schema.activityBookings).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId,
      messageId,
      providerHost: 'recreation.brookfield.example.ca',
      title: TITLE,
      firstSessionAt: STARTS_AT,
      channelMessageId,
    });

    await expect(reply('no', { resolved: reading(offerId, 'no') })).resolves.toMatchObject({
      claimed: true,
      outcome: 'declined',
    });

    await expect(events()).resolves.toHaveLength(0);
    const rows = await db.database
      .select()
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.familyId, family.familyId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.eventId).toBeNull();
  });

  it('logs rather than swallows a booking offer that placed with no booking to stamp', async () => {
    // `no_booking` is the ordinary answer for the other five kinds. For a
    // `booking_confirmation` it is an inconsistency - the same post-send stretch wrote
    // both rows - and the consequence is that the follow-up ask will never happen, which
    // is exactly the kind of silence rule #11 forbids. Never a throw: the parent's event
    // is already placed and the receipt is already owed.
    const logged = vi.spyOn(console, 'error');
    const offerId = await seedOffer({ kind: 'booking_confirmation' });

    await expect(reply('yes', { resolved: reading(offerId, 'yes') })).resolves.toMatchObject({
      claimed: true,
      outcome: 'added',
    });

    await expect(events()).resolves.toHaveLength(1);
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ familyId: family.familyId }),
      expect.stringContaining('no booking row to stamp'),
    );
  });

  it('says nothing for a new_event offer with no booking - the CONTROL for the log above', async () => {
    // Without this, the assertion above passes on an implementation that logs for every
    // placement, which would make the inconsistency invisible in the noise.
    const logged = vi.spyOn(console, 'error');
    const offerId = await seedOffer();

    await expect(reply('yes', { resolved: reading(offerId, 'yes') })).resolves.toMatchObject({
      claimed: true,
      outcome: 'added',
    });

    expect(logged).not.toHaveBeenCalled();
  });

  it('closes the offer only once the receipt has actually gone', async () => {
    // The MEM-10 discipline. A turn that placed the event and then failed to answer must
    // leave the question standing, so the redrive finds it.
    const offerId = await seedOffer();

    const verdict = await reply('yes', { resolved: reading(offerId, 'yes') });
    if (!verdict.claimed) throw new Error('unreachable');
    await expect(offers()).resolves.toMatchObject([{ resolvedAt: null, resolution: null }]);

    await verdict.afterSend?.(await receipt());
    const [closed] = await offers();
    expect(closed?.resolution).toBe('added');
    expect(closed?.resolvedAt).not.toBeNull();
  });

  it('places nothing twice when the turn is re-driven before the receipt landed', async () => {
    // The event insert is CLAIMED against the offer, so the second pass conflicts on the
    // primary key instead of putting a second Saturday on the week.
    const offerId = await seedOffer();

    await reply('yes', { resolved: reading(offerId, 'yes') });
    const secondPass = await reply('yes', { resolved: reading(offerId, 'yes') });

    expect(secondPass).toMatchObject({ claimed: true, outcome: 'added' });
    await expect(events()).resolves.toHaveLength(1);
    // And the append-only audit carries ONE claim that a calendar entry was created.
    const audit = await db.database
      .select({ id: schema.auditLog.id })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, family.familyId));
    expect(audit).toHaveLength(1);
  });

  describe('VIL-719 a receipt the model could not write', () => {
    function silentHandler(pages: unknown[]) {
      return emailAlertAddHandler({
        writeReceipt: { write: async () => null },
        pager: {
          page: async (page) => {
            pages.push(page);
            return 'paged';
          },
        },
      });
    }

    it('policy on: the event stands, nothing is sent, the offer stays open, and #ops is paged', async () => {
      vi.stubEnv('ASK_POLICY_TIERS_ENABLED', 'true');
      const offerId = await seedOffer();
      const pages: unknown[] = [];
      const verdict = await silentHandler(pages).handle(
        db.database,
        await turn('yes', { resolved: reading(offerId, 'yes') }),
      );
      expect(verdict).toMatchObject({ claimed: true, outcome: 'added', reply: null });
      await expect(events()).resolves.toHaveLength(1);
      await expect(offers()).resolves.toMatchObject([{ resolvedAt: null, resolution: null }]);
      expect(pages).toEqual([{ site: 'offer_receipt_unwritten', facts: {}, ref: offerId }]);
    });

    it('policy off: the same unwritten receipt pages no one', async () => {
      vi.stubEnv('ASK_POLICY_TIERS_ENABLED', 'false');
      const offerId = await seedOffer();
      const pages: unknown[] = [];
      await silentHandler(pages).handle(
        db.database,
        await turn('yes', { resolved: reading(offerId, 'yes') }),
      );
      expect(pages).toEqual([]);
    });

    it('policy on: a declined offer placed nothing, so its unwritten receipt pages no one', async () => {
      vi.stubEnv('ASK_POLICY_TIERS_ENABLED', 'true');
      const offerId = await seedOffer();
      const pages: unknown[] = [];
      await silentHandler(pages).handle(
        db.database,
        await turn('no', { resolved: reading(offerId, 'no') }),
      );
      expect(pages).toEqual([]);
    });
  });

  it('answers a NO by resolving the offer as declined, and writes no event', async () => {
    const offerId = await seedOffer();

    const verdict = await reply('no', { resolved: reading(offerId, 'no') });

    expect(verdict).toMatchObject({ claimed: true, outcome: 'declined' });
    if (!verdict.claimed) throw new Error('unreachable');
    expect(verdict.reply).toBe('declined|Picture day|Saturday, Sep 19 at 9:00 a.m.');
    await expect(events()).resolves.toHaveLength(0);

    await verdict.afterSend?.(await receipt());
    await expect(offers()).resolves.toMatchObject([{ resolution: 'declined', eventId: null }]);
  });

  it('does not claim a second yes once the offer is closed', async () => {
    const offerId = await seedOffer();
    const first = await reply('yes', { resolved: reading(offerId, 'yes') });
    if (!first.claimed) throw new Error('unreachable');
    await first.afterSend?.(await receipt());

    // The offer is closed. A reading of that same id is not an invitation to place it
    // again, and there is no repeat-window phrase that answers for the parent.
    const repeat = await reply('yes', { resolved: reading(offerId, 'yes') });

    expect(repeat).toEqual({ claimed: false });
    await expect(events()).resolves.toHaveLength(1);
  });

  it('does not read a bare yes while the offer is still open', async () => {
    // The keyword path is gone. A word with no reading places nothing, even when this
    // family has exactly one offer and the word is "yes".
    await seedOffer();

    await expect(reply('yes')).resolves.toEqual({ claimed: false });
    await expect(events()).resolves.toHaveLength(0);
  });

  it('does not claim a yes for an EXPIRED offer', async () => {
    const offerId = await seedOffer({ expiresAt: new Date(NOW.getTime() - 1000) });

    await expect(reply('yes', { resolved: reading(offerId, 'yes') })).resolves.toEqual({
      claimed: false,
    });
    await expect(events()).resolves.toHaveLength(0);
  });

  it('does not claim a yes for a CO-PARENT who never saw the text', async () => {
    const offerId = await seedOffer();
    const [coParent] = await db.database
      .insert(schema.users)
      .values({ email: `${randomUUID()}@example.test`, name: 'Co Parent' })
      .returning({ id: schema.users.id });
    if (!coParent) throw new Error('no co-parent');
    const ctx = await turn('yes', { resolved: reading(offerId, 'yes') });

    const verdict = await handler().handle(db.database, {
      ...ctx,
      parentUserId: coParent.id,
    });

    expect(verdict).toEqual({ claimed: false });
    await expect(events()).resolves.toHaveLength(0);
  });

  it('claims nothing at all when this family has no offer', async () => {
    await expect(reply('yes', { open: 'none' })).resolves.toEqual({ claimed: false });
  });
});

describe('an occasion already on the week is not placed again (VIL-836)', () => {
  /** What the executor leaves behind an approval: the placement, and the draft closed. */
  async function approvedElsewhere(over: { startsAt?: Date; deletedAt?: Date } = {}) {
    const startsAt = over.startsAt ?? STARTS_AT;
    const actionId = await seedDraftedAction({ title: TITLE, startsAt: startsAt.toISOString() });
    const [placed] = await db.database
      .insert(schema.familyEvents)
      .values({
        familyId: family.familyId,
        title: ` ${TITLE.toUpperCase()}`,
        startsAt,
        source: 'placement',
        placedByActionId: actionId,
        ...(over.deletedAt ? { deletedAt: over.deletedAt } : {}),
      })
      .returning({ id: schema.familyEvents.id });
    await db.database
      .update(schema.actions)
      .set({ userVisibleState: 'autonomous' })
      .where(eq(schema.actions.id, actionId));
    return placed?.id as string;
  }

  async function seedCoParent() {
    const [user] = await db.database
      .insert(schema.users)
      .values({ email: `${randomUUID()}@example.test`, timezone: 'America/Toronto' })
      .returning({ id: schema.users.id });
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId: family.familyId, userId: user?.id as string, role: 'co_parent' });
    return user?.id as string;
  }

  const audits = async () =>
    (
      await db.database
        .select({ verb: schema.auditLog.actionTaken })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.familyId, family.familyId))
    ).map(({ verb }) => verb);
  const yes = (offerId: string) => reply('yes', { resolved: reading(offerId, 'yes') });

  it.each([
    ['at the same minute', 0],
    ['a minute earlier', -60_000],
    ['two minutes later', 120_000],
  ])(
    'the app’s Approve placed it %s: the yes uses that row, and is told it is added',
    async (_label, off) => {
      const offerId = await seedOffer();
      const placedId = await approvedElsewhere({ startsAt: new Date(STARTS_AT.getTime() + off) });

      const verdict = await yes(offerId);

      expect(verdict).toMatchObject({ claimed: true, outcome: 'added' });
      expect((await events()).map(({ id }) => id)).toEqual([placedId]);
      await expect(audits()).resolves.toEqual([]);
      await expect(offers()).resolves.toMatchObject([{ eventId: null }]);
      if (!verdict.claimed) throw new Error('unreachable');
      await verdict.afterSend?.(await receipt());
      await expect(offers()).resolves.toMatchObject([{ resolution: 'added', eventId: null }]);
    },
  );

  it('both parents hold an offer of it and both say yes: one row, each told it is added', async () => {
    const coParent = await seedCoParent();
    const mine = await seedOffer();
    const theirs = await seedOffer({ parentUserId: coParent });
    const asCoParent = async () => {
      const ctx = await turn('yes', { resolved: reading(theirs, 'yes') });
      return handler().handle(db.database, { ...ctx, parentUserId: coParent });
    };

    const verdicts = await Promise.all([yes(mine), asCoParent()]);

    expect(verdicts).toMatchObject([
      { claimed: true, outcome: 'added' },
      { claimed: true, outcome: 'added' },
    ]);
    await expect(events()).resolves.toHaveLength(1);
    await expect(audits()).resolves.toEqual(['email_alert_event_added']);
  });

  const PROVIDER = 'recreation.brookfield.example.ca';

  async function bookedOffer() {
    const [integrationId, messageId] = [randomUUID(), randomUUID()];
    const channelMessageId = await sentAlert();
    const offerId = await seedOffer({
      integrationId,
      messageId,
      kind: 'booking_confirmation',
      channelMessageId,
    });
    await db.database.insert(schema.activityBookings).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId,
      messageId,
      providerHost: PROVIDER,
      title: TITLE,
      firstSessionAt: STARTS_AT,
      channelMessageId,
    });
    return offerId;
  }

  const bookedEvent = async () => {
    const [booking] = await db.database
      .select({ eventId: schema.activityBookings.eventId })
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.familyId, family.familyId));
    return booking?.eventId;
  };

  it('the booking of that email points at the row the week holds', async () => {
    const offerId = await bookedOffer();
    const placedId = await approvedElsewhere();
    await yes(offerId);
    expect(await bookedEvent()).toBe(placedId);
  });

  it('a row a parent made by hand stays theirs: that sender’s later email records nothing on it', async () => {
    const offerId = await bookedOffer();
    const [own] = await db.database
      .insert(schema.familyEvents)
      .values({
        familyId: family.familyId,
        title: TITLE,
        startsAt: STARTS_AT,
        source: 'parent',
        createdBy: family.parentUserId,
      })
      .returning();
    const later = (eventId: string) =>
      applyProviderChange(db.database, {
        familyId: family.familyId,
        eventId,
        providerHost: PROVIDER,
        source: { startsAt: new Date(STARTS_AT.getTime() + 3_600_000), location: null },
        timeZone: 'America/Toronto',
        now: NOW,
        move: false,
      });

    await yes(offerId);

    expect(await bookedEvent()).toBe(own?.id);
    await expect(later(own?.id as string)).resolves.toBeNull();
    await expect(events()).resolves.toEqual([own]);
    // Positive control: a row Hale placed is that provider's to report on.
    await db.database
      .update(schema.familyEvents)
      .set({ source: 'placement', createdBy: null })
      .where(eq(schema.familyEvents.id, own?.id as string));
    await expect(later(own?.id as string)).resolves.toMatchObject({ field: 'time' });
  });

  it('untracking that email afterwards leaves the placement the family approved', async () => {
    const integrationId = await seedIntegration(db.database, family.familyId, family.parentUserId);
    const messageId = 'mail-836';
    const sent = await sentAlert();
    await db.database
      .update(schema.channelMessages)
      .set({ dedupeKey: `email_alert:${integrationId}:${messageId}` })
      .where(eq(schema.channelMessages.id, sent));
    const offerId = await seedOffer({ integrationId, messageId, channelMessageId: sent });
    const placedId = await approvedElsewhere();
    await yes(offerId);

    await expect(
      untrackItem(db.database, {
        familyId: family.familyId,
        actorUserId: family.parentUserId,
        target: { kind: 'channel_message', id: sent },
        now: NOW,
        kind: null,
      }),
    ).resolves.toMatchObject({ outcome: 'untracked', removedEvents: 0 });
    expect((await events()).map(({ id, deletedAt }) => [id, deletedAt])).toEqual([
      [placedId, null],
    ]);
  });

  describe('and what is not on it still is placed', () => {
    it.each([
      ['the same title that afternoon', 7 * 60 * 60 * 1000],
      ['three minutes off', 180_000],
    ])('%s', async (_label, off) => {
      const offerId = await seedOffer();
      await approvedElsewhere({ startsAt: new Date(STARTS_AT.getTime() + off) });
      await yes(offerId);
      await expect(events()).resolves.toHaveLength(2);
      await expect(audits()).resolves.toEqual(['email_alert_event_added']);
    });

    it('a placement that was taken off the week', async () => {
      const offerId = await seedOffer();
      await approvedElsewhere({ deletedAt: NOW });
      await yes(offerId);
      expect((await events()).filter(({ deletedAt }) => deletedAt === null)).toHaveLength(1);
      await expect(audits()).resolves.toEqual(['email_alert_event_added']);
    });

    it('a class that is only in one parent’s own Google calendar', async () => {
      const integrationId = await seedIntegration(
        db.database,
        family.familyId,
        family.parentUserId,
      );
      await db.database.insert(schema.familyEvents).values({
        familyId: family.familyId,
        title: TITLE,
        startsAt: STARTS_AT,
        source: 'parent',
        googleEventId: 'gcal-836',
        integrationId,
      });
      const offerId = await seedOffer();
      await yes(offerId);
      await expect(events()).resolves.toHaveLength(2);
      await expect(audits()).resolves.toEqual(['email_alert_event_added']);
    });

    it('another family’s row of the same name and time', async () => {
      const offerId = await seedOffer();
      const mine = family;
      family = await seedFamily(db.database);
      await approvedElsewhere();
      family = mine;
      await yes(offerId);
      await expect(events()).resolves.toHaveLength(1);
      await expect(audits()).resolves.toEqual(['email_alert_event_added']);
    });

    it('a turn that died after its own claim, driven again: its own row, once', async () => {
      const eventId = randomUUID();
      const offerId = await seedOffer({ eventId });
      await yes(offerId);
      await yes(offerId);
      expect((await events()).map(({ id }) => id)).toEqual([eventId]);
      await expect(audits()).resolves.toEqual(['email_alert_event_added']);
    });
  });
});

describe('a bare YES is never stolen from another open question', () => {
  it('declines while a drafted action is also waiting', async () => {
    // The shape #649 removed the sentence over: with one unrelated action pending, a bare
    // YES used to approve THAT one. Built out of real rows and read by the SHIPPED reader.
    await seedOffer();
    await seedDraftedAction();

    const ctx = await turn('yes');
    // The POSITIVE CONTROL for the arbitration: both questions really are listed.
    expect((await ctx.openQuestions()).map((q) => q.kind).sort()).toEqual([
      'approval',
      'email_alert_add',
    ]);

    await expect(handler().handle(db.database, ctx)).resolves.toEqual({
      claimed: false,
    });
    await expect(events()).resolves.toHaveLength(0);
    await expect(offers()).resolves.toMatchObject([{ resolvedAt: null }]);
  });

  it('treats a reviewer-approved draft of the same occasion as the offer, not a second question', async () => {
    const offerId = await seedOffer();
    const actionId = await seedDraftedAction({
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      reviewerVerdict: 'approved',
    });

    const questions = await (await turn('YES')).openQuestions();

    expect(questions.filter((question) => question.kind === 'approval')).toEqual([]);
    expect(questions.find((question) => question.id === offerId)?.approvesActionId).toBe(actionId);
  });

  it('a later YES does not place an add the parent already declined', async () => {
    const offerId = await seedOffer();
    const actionId = await seedDraftedAction({
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      reviewerVerdict: 'approved',
    });
    await declineDraftedAction(db.database, {
      actionId,
      familyId: family.familyId,
      declinedBy: family.parentUserId,
    });

    const verdict = await reply('YES', { resolved: reading(offerId, 'yes') });

    expect(verdict).toMatchObject({ claimed: true, outcome: 'declined' });
    await expect(events()).resolves.toHaveLength(0);
    const ofAPage = await db.database
      .select({ id: schema.auditLog.id })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.familyId, family.familyId),
          eq(schema.auditLog.actionTaken, 'photo_date_declined'),
        ),
      );
    expect(ofAPage).toEqual([]);
  });

  it('a YES still places an afternoon add after a morning refusal of the same title', async () => {
    const afternoon = new Date('2026-09-19T20:00:00.000Z');
    const offerId = await seedOffer({ startsAt: afternoon });
    const actionId = await seedDraftedAction({
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      reviewerVerdict: 'approved',
    });
    await declineDraftedAction(db.database, {
      actionId,
      familyId: family.familyId,
      declinedBy: family.parentUserId,
    });

    const verdict = await reply('YES', { resolved: reading(offerId, 'yes') });

    expect(verdict).toMatchObject({ claimed: true, outcome: 'added' });
    await expect(events()).resolves.toHaveLength(1);
  });

  it('a YES that places the offer retires the unapproved draft of the same add', async () => {
    const offerId = await seedOffer();
    const actionId = await seedDraftedAction({
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      reviewerVerdict: 'pending',
    });

    const verdict = await reply('YES', { resolved: reading(offerId, 'yes') });

    expect(verdict).toMatchObject({ claimed: true, outcome: 'added' });
    await expect(events()).resolves.toHaveLength(1);
    const [action] = await db.database
      .select({ state: schema.actions.userVisibleState, reason: schema.actions.revertedReason })
      .from(schema.actions)
      .where(eq(schema.actions.id, actionId));
    expect(action).toEqual({
      state: 'reverted',
      reason: 'superseded_by_calendar_offer',
    });
    const audits = await db.database
      .select({ actionTaken: schema.auditLog.actionTaken })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.targetId, actionId));
    expect(audits.map((row) => row.actionTaken)).toContain('action.superseded_by_calendar_offer');
  });

  it('a YES retires the newest unapproved draft of the same add behind a page of older drafts', async () => {
    const offerId = await seedOffer();
    for (let i = 0; i < 20; i += 1) {
      await seedDraftedAction({
        title: `Other class ${i}`,
        startsAt: STARTS_AT.toISOString(),
        reviewerVerdict: 'pending',
        draftedAt: new Date(NOW.getTime() - (60 - i) * 60_000),
      });
    }
    const actionId = await seedDraftedAction({
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      reviewerVerdict: 'pending',
      draftedAt: new Date(NOW.getTime() - 60_000),
    });

    const verdict = await reply('YES', { resolved: reading(offerId, 'yes') });

    expect(verdict).toMatchObject({ claimed: true, outcome: 'added' });
    const [action] = await db.database
      .select({ state: schema.actions.userVisibleState })
      .from(schema.actions)
      .where(eq(schema.actions.id, actionId));
    expect(action).toEqual({ state: 'reverted' });
  });

  it('acts on a RESOLVED answer even with another question open', async () => {
    // The other half: the resolver named which question this is, which is what the wait
    // exists to establish, so the handler acts.
    const offerId = await seedOffer();
    await seedDraftedAction();

    const verdict = await reply('go ahead and put that on my week', {
      resolved: {
        kind: 'email_alert_add',
        questionId: offerId,
        polarity: 'yes',
        confidence: 'high',
      },
    });

    expect(verdict).toMatchObject({ claimed: true, outcome: 'added' });
    await expect(events()).resolves.toHaveLength(1);
  });
});

/**
 * TWO ALERTS IN A DAY IS THE ORDINARY CASE — the outbound gate permits three — so which
 * offer an answer is FOR is a question this path has to be able to answer, not a corner.
 */
describe('two standing offers', () => {
  const OLDER_TITLE = 'Swim class';
  const AN_HOUR = 60 * 60 * 1000;

  /** The older of the two, an hour back, about something else. */
  function seedOlderOffer(
    over: Partial<typeof schema.emailAlertOffers.$inferInsert> = {},
  ): Promise<string> {
    return seedOffer({
      title: OLDER_TITLE,
      location: 'the pool',
      createdAt: new Date(NOW.getTime() - AN_HOUR),
      ...over,
    });
  }

  function resolvedAs(offerId: string, polarity: 'yes' | 'no'): ResolvedAnswer {
    return { kind: 'email_alert_add', questionId: offerId, polarity, confidence: 'high' };
  }

  it('acts on the offer the resolver NAMED, never the newest one', async () => {
    const older = await seedOlderOffer();
    const newer = await seedOffer();

    const verdict = await reply('yes, the swim one', { resolved: resolvedAs(older, 'yes') });

    expect(verdict).toMatchObject({ claimed: true, outcome: 'added' });
    if (!verdict.claimed) throw new Error('unreachable');
    expect(verdict.reply).toContain(OLDER_TITLE);
    await expect(events()).resolves.toMatchObject([{ title: OLDER_TITLE }]);
    // And the one they did not name is untouched: still open, still unplaced.
    const rows = await offers();
    expect(rows.find((row) => row.id === newer)).toMatchObject({
      resolvedAt: null,
      eventId: null,
    });
    expect(rows.find((row) => row.id === older)?.eventId).not.toBeNull();
  });

  it('declines the offer the resolver named, and leaves the other standing', async () => {
    const older = await seedOlderOffer();
    const newer = await seedOffer();

    const verdict = await reply('not the swim one', { resolved: resolvedAs(older, 'no') });

    expect(verdict).toMatchObject({ claimed: true, outcome: 'declined' });
    if (!verdict.claimed) throw new Error('unreachable');
    await verdict.afterSend?.(await receipt());
    const rows = await offers();
    expect(rows.find((row) => row.id === older)?.resolution).toBe('declined');
    expect(rows.find((row) => row.id === newer)?.resolvedAt).toBeNull();
  });

  it('declines to act when the offer the resolver named has stopped being open', async () => {
    // The menu was minted against a text that is a day old now. Acting on "the one they
    // named" by falling back to the newest would add an occasion they never answered.
    const lapsed = await seedOlderOffer({ expiresAt: new Date(NOW.getTime() - 1000) });
    await seedOffer();

    const verdict = await reply('yes', { resolved: resolvedAs(lapsed, 'yes') });

    expect(verdict).toEqual({ claimed: false });
    await expect(events()).resolves.toHaveLength(0);
  });

  it('names them distinctly enough for a parent to pick between them', async () => {
    // What the clarifying sentence is built from. Two questions carrying ONE phrase print
    // "Which one - X, or X?" and no word a parent could send tells them apart.
    await seedOlderOffer();
    await seedOffer();

    const questions = (await (await turn('yes')).openQuestions()).filter(
      (question) => question.kind === 'email_alert_add',
    );

    expect(questions).toHaveLength(2);
    const subjects = questions.map((question) => question.subject);
    expect(new Set(subjects).size).toBe(2);
    expect(subjects.some((subject) => subject.includes(TITLE))).toBe(true);
    expect(subjects.some((subject) => subject.includes(OLDER_TITLE))).toBe(true);
  });

  it('falls back to a position when two of them carry the SAME title', async () => {
    // A school that sends a notice and then a correction about the same occasion. The
    // title cannot separate them, and with the bare YES going to the clarifier this is the
    // only route left — an unpickable menu would strand BOTH offers for the whole day.
    // The position runs oldest-first, so "the first" is the first text they got.
    await seedOlderOffer({ title: TITLE });
    await seedOffer();

    const subjects = (await (await turn('yes')).openQuestions())
      .filter((question) => question.kind === 'email_alert_add')
      .map((question) => question.subject);

    expect(subjects).toEqual([
      `putting ${TITLE} on your week (the first)`,
      `putting ${TITLE} on your week (the second)`,
    ]);
  });

  it('sends a bare YES to the clarifier rather than binding it to the newest', async () => {
    // `soleOpenKind` is about KINDS and is vacuously true for two of one kind, so the
    // ambiguity between them has to be read here. A parent answering the swim text with
    // "yes" must not get picture day on their week.
    await seedOlderOffer();
    await seedOffer();

    const verdict = await reply('yes');

    expect(verdict).toEqual({ claimed: false });
    await expect(events()).resolves.toHaveLength(0);
    await expect(offers()).resolves.toMatchObject([{ resolvedAt: null }, { resolvedAt: null }]);
  });
});

/**
 * VIL-410: a bare YES after a calendar offer put an event that had ALREADY HAPPENED on a
 * real family's week, because the offer stood for a flat day whatever the occasion's own
 * time. An offer is a question about a future occasion; once that occasion has started
 * there is nothing left to put on the week.
 */
describe('an offer never outlives the occasion it is about (VIL-410)', () => {
  const AN_HOUR = 60 * 60 * 1000;

  function record(startsAt: Date, channelMessageId: string) {
    return recordEmailAlertOffer(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      integrationId: randomUUID(),
      messageId: randomUUID(),
      channelMessageId,
      draft: { kind: 'new_event', title: TITLE, startsAt, location: null },
      now: NOW,
    });
  }

  it('expires at the start of an occasion that begins inside the day', async () => {
    const startsAt = new Date(NOW.getTime() + 2 * AN_HOUR);

    await expect(record(startsAt, await sentAlert())).resolves.toBe('recorded');

    const [offer] = await offers();
    expect(offer?.expiresAt.toISOString()).toBe(startsAt.toISOString());
  });

  it('keeps the full day for an occasion further out - the CONTROL for the cap', async () => {
    await expect(record(STARTS_AT, await sentAlert())).resolves.toBe('recorded');

    const [offer] = await offers();
    expect(offer?.expiresAt.getTime()).toBe(NOW.getTime() + EMAIL_ALERT_OFFER_TTL_MS);
  });

  it('writes no offer for an occasion that has already started', async () => {
    const startedAt = new Date(NOW.getTime() - AN_HOUR);

    await expect(record(startedAt, await sentAlert())).resolves.toBe('event_started');
    await expect(record(NOW, await sentAlert())).resolves.toBe('event_started');

    await expect(offers()).resolves.toEqual([]);
  });

  it('stops listing an offer once its occasion starts, even inside its expiry', async () => {
    // Rows written before the cap carried a flat day. The reader is the one place every
    // answer passes through, so it has to refuse them too.
    await seedOffer({
      title: 'Gymnastics',
      startsAt: new Date(NOW.getTime() - AN_HOUR),
      expiresAt: new Date(NOW.getTime() + 20 * AN_HOUR),
    });
    await seedOffer();

    const open = await loadOpenEmailAlertOffers(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      now: NOW,
    });

    expect(open.map((offer) => offer.title)).toEqual([TITLE]);
  });

  it('stops offering the add once Hale has said something else, and keeps the row', async () => {
    await seedOffer();
    const later = new Date(NOW.getTime() + 60_000);
    await sentOut(later);

    const questions = await defaultOpenQuestionReader().open(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      now: new Date(later.getTime() + 1_000),
    });
    expect(questions.filter((question) => question.kind === 'email_alert_add')).toEqual([]);

    const open = await loadOpenEmailAlertOffers(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      now: new Date(later.getTime() + 1_000),
    });
    expect(open.map((offer) => offer.title)).toEqual([TITLE]);
  });

  it('does not offer the add when the parent already said something Hale has not answered', async () => {
    await seedOffer();
    const earlierAt = new Date(NOW.getTime() + 30_000);
    const currentAt = new Date(NOW.getTime() + 60_000);
    await sentIn(earlierAt);
    const currentId = await sentIn(currentAt);
    const asked = {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      now: new Date(currentAt.getTime() + 1_000),
    };

    const questions = await defaultOpenQuestionReader().open(db.database, {
      ...asked,
      channelMessageId: currentId,
    });
    expect(questions.filter((question) => question.kind === 'email_alert_add')).toEqual([]);

    const open = await loadOpenEmailAlertOffers(db.database, asked);
    expect(open.map((offer) => offer.title)).toEqual([TITLE]);
  });

  it('keeps the offer when the only other inbound arrived after this reply', async () => {
    await seedOffer();
    const currentAt = new Date(NOW.getTime() + 30_000);
    const laterAt = new Date(NOW.getTime() + 60_000);
    const currentId = await sentIn(currentAt);
    await sentIn(laterAt);

    const questions = await defaultOpenQuestionReader().open(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      now: new Date(laterAt.getTime() + 1_000),
      channelMessageId: currentId,
    });
    expect(questions.filter((question) => question.kind === 'email_alert_add')).toHaveLength(1);
  });

  it('answers a named yes after the start with no_open_offer, and places nothing', async () => {
    const offerId = await seedOffer({
      startsAt: new Date(NOW.getTime() - AN_HOUR),
      expiresAt: new Date(NOW.getTime() + 20 * AN_HOUR),
    });

    await expect(
      handleEmailAlertOfferReply(db.database, {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        offerId,
        polarity: 'yes',
        parentReply: 'yes',
        now: NOW,
      }),
    ).resolves.toEqual({ status: 'no_open_offer' });
    await expect(events()).resolves.toEqual([]);
  });
});

describe('what the week does with it', () => {
  it('is picked up by the reminder scheduler, through the shipped deps', async () => {
    // The whole point of `source = 'parent'`: a text the day before something the parent
    // only ever saw in an email. Driven through `defaultReminderRunDeps`, because the gate
    // is a source filter inside `loadHorizonEvents` and no fake of it can be asked
    // whether the real filter admits this row.
    const offerId = await seedOffer();
    await reply('yes', { resolved: reading(offerId, 'yes') });
    const [event] = await events();
    if (!event) throw new Error('no event');

    const result = await runReminderCron(db.database, defaultReminderRunDeps(), NOW);

    expect(result.converged).toBeGreaterThan(0);
    const reminders = await db.database
      .select()
      .from(schema.eventReminders)
      .where(
        and(
          eq(schema.eventReminders.eventRef, event.id),
          eq(schema.eventReminders.parentUserId, family.parentUserId),
        ),
      );
    expect(reminders.map((row) => row.offset).sort()).toEqual(['-P1D', '-PT1H']);
    expect(reminders.every((row) => row.status === 'scheduled')).toBe(true);
  });

  it('is in the weekly-plan composer window too, unlike a placement', async () => {
    // The composer excludes `placement`, the scheduler admits only `placement` and
    // `parent`. `parent` is the intersection, and this pins it: change the source and one
    // of these two tests goes red.
    const offerId = await seedOffer();
    await reply('yes', { resolved: reading(offerId, 'yes') });

    const { listFamilyEventsInWindow } = await import('~/lib/loop/queries');
    const inWindow = await listFamilyEventsInWindow(
      db.database,
      family.familyId,
      new Date(NOW.getTime() - 86_400_000),
      new Date(NOW.getTime() + 8 * 86_400_000),
    );
    expect(inWindow.map((row) => row.title)).toEqual([TITLE]);
  });
});

/**
 * A coach sentence is not parsed here. The model names a title and an instant; this
 * recorder refuses a start that has passed and an occasion the calendar already holds.
 */
describe('a coach offer is the calendar, not the sentence', () => {
  const SUNDAY = new Date('2026-10-04T13:00:00.000Z');

  // The group drafts below are stamped for 'chat-family', which only the household group
  // ever gets, so that chat is this family's household group (VIL-525).
  beforeEach(async () => {
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: null })
      .where(eq(schema.families.linqGroupChatId, 'chat-family'));
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: 'chat-family' })
      .where(eq(schema.families.id, family.familyId));
  });
  const THURSDAY = new Date('2026-10-01T20:15:00.000Z');
  const OCTOBER_SECOND = new Date('2026-10-02T15:00:00.000Z');

  function coach(over: {
    title: string;
    startsAt: Date;
    channelMessageId: string;
    now?: Date;
    location?: string | null;
  }) {
    return recordCoachCalendarOffer(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      location: null,
      now: NOW,
      ...over,
    });
  }

  it('writes no row when the occasion has already started', async () => {
    await expect(
      coach({
        title: 'Gymnastics',
        startsAt: new Date(NOW.getTime() - 60 * 60 * 1000),
        channelMessageId: await sentOut(NOW),
      }),
    ).resolves.toBe('event_started');
    await expect(offers()).resolves.toEqual([]);
  });

  it('writes no row for an empty title', async () => {
    await expect(
      coach({
        title: '   ',
        startsAt: SUNDAY,
        channelMessageId: await sentOut(NOW),
      }),
    ).resolves.toBe('unreadable');
    await expect(offers()).resolves.toEqual([]);
  });

  it('refuses an occasion the household week already holds', async () => {
    await db.database.insert(schema.familyEvents).values({
      familyId: family.familyId,
      title: '  gymnastics ',
      startsAt: SUNDAY,
      source: 'parent',
      createdBy: family.parentUserId,
    });

    await expect(
      coach({
        title: 'Gymnastics',
        startsAt: SUNDAY,
        channelMessageId: await sentOut(NOW),
      }),
    ).resolves.toBe('already_held');
    await expect(offers()).resolves.toEqual([]);
  });

  it('does not treat one parent Google mirror as the household holding it', async () => {
    const integrationId = await seedIntegration(db.database, family.familyId, family.parentUserId);
    await db.database.insert(schema.familyEvents).values({
      familyId: family.familyId,
      title: 'Gymnastics',
      startsAt: SUNDAY,
      source: 'parent',
      googleEventId: 'gcal-gymnastics',
      integrationId,
    });

    await expect(
      coach({
        title: 'Gymnastics',
        startsAt: SUNDAY,
        channelMessageId: await sentOut(NOW),
      }),
    ).resolves.toBe('recorded');
  });

  it('refuses an occasion already on this parent kid-related calendar', async () => {
    const integrationId = await seedIntegration(db.database, family.familyId, family.parentUserId);
    await db.database.insert(schema.parentCalendarBlocks).values({
      integrationId,
      eventId: 'evt-gymnastics',
      familyId: family.familyId,
      userId: family.parentUserId,
      startAt: SUNDAY,
      kidRelated: true,
      title: 'Gymnastics',
      status: 'confirmed',
      updatedStamp: '1',
    });

    await expect(
      coach({
        title: 'Gymnastics',
        startsAt: SUNDAY,
        channelMessageId: await sentOut(NOW),
      }),
    ).resolves.toBe('already_held');
    await expect(offers()).resolves.toEqual([]);
  });

  it('does not ask a pending add again once that ask has been sent', async () => {
    const actionId = await seedDraftedAction({
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      reviewerVerdict: 'pending',
    });
    const minuteOff = new Date(STARTS_AT.getTime() + 60_000);

    expect(
      await findPendingIdenticalCalendarAdd(db.database, {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        title: TITLE,
        startsAt: minuteOff.toISOString(),
        childId: null,
        now: NOW,
        origin: PRIVATE,
      }),
    ).toEqual({ outcome: 'already_pending', id: actionId });

    const channelMessageId = await sentOut(NOW);
    await expect(coach({ title: TITLE, startsAt: minuteOff, channelMessageId })).resolves.toBe(
      'recorded',
    );

    const questions = await defaultOpenQuestionReader().open(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      now: NOW,
    });
    expect(questions.filter((question) => question.kind === 'approval')).toEqual([]);
    expect(questions.map((question) => question.kind)).toContain('email_alert_add');

    const again = await sentOut(new Date(NOW.getTime() + 60_000));
    await expect(
      coach({ title: TITLE, startsAt: STARTS_AT, channelMessageId: again }),
    ).resolves.toBe('already_asked');
    const open = await loadOpenEmailAlertOffers(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      now: NOW,
    });
    expect(open).toHaveLength(1);
    expect(
      await findPendingIdenticalCalendarAdd(db.database, {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        title: TITLE,
        startsAt: STARTS_AT.toISOString(),
        childId: null,
        now: NOW,
        origin: PRIVATE,
      }),
    ).toEqual({ outcome: 'already_pending', id: actionId });
  });

  it('does not treat Saturday afternoon as the Saturday morning offer', async () => {
    const morning = new Date('2026-10-10T13:00:00.000Z');
    const afternoon = new Date('2026-10-10T20:00:00.000Z');
    const morningDraft = await seedDraftedAction({
      title: 'Gymnastics',
      startsAt: morning.toISOString(),
      reviewerVerdict: 'pending',
    });
    await seedOffer({ title: 'Gymnastics', startsAt: morning });

    await expect(
      coach({
        title: 'Gymnastics',
        startsAt: afternoon,
        channelMessageId: await sentOut(NOW),
      }),
    ).resolves.toBe('recorded');

    const open = await loadOpenEmailAlertOffers(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      now: NOW,
    });
    expect(open.map((row) => row.startsAt.toISOString())).toEqual([afternoon.toISOString()]);
    const afternoonId = open[0]?.id;
    if (!afternoonId) throw new Error('no afternoon offer');

    const verdict = await reply('yes', { resolved: reading(afternoonId, 'yes') });
    expect(verdict).toMatchObject({ claimed: true, outcome: 'added' });
    const placed = await events();
    expect(placed).toHaveLength(1);
    expect(placed[0]?.startsAt.toISOString()).toBe(afternoon.toISOString());

    const [draft] = await db.database
      .select({ state: schema.actions.userVisibleState })
      .from(schema.actions)
      .where(eq(schema.actions.id, morningDraft));
    expect(draft?.state).toBe('drafted_for_approval');
  });

  it('a morning offer is not the ask for the same title that afternoon, so that ask drafts', async () => {
    const morning = new Date('2026-10-10T13:00:00.000Z');
    const offerId = await seedOffer({ title: 'Gymnastics', startsAt: morning });
    const ask = {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      title: 'Gymnastics',
      childId: null,
      now: NOW,
      origin: PRIVATE,
    };

    await expect(
      findPendingIdenticalCalendarAdd(db.database, {
        ...ask,
        startsAt: new Date(morning.getTime() + 60_000).toISOString(),
      }),
    ).resolves.toEqual({ outcome: 'already_asked', id: offerId });
    await expect(
      findPendingIdenticalCalendarAdd(db.database, {
        ...ask,
        startsAt: new Date(morning.getTime() + 7 * 3_600_000).toISOString(),
      }),
    ).resolves.toEqual({ outcome: 'none' });
  });

  it('a NO declines the hidden unapproved add, so the next turn does not list it', async () => {
    const actionId = await seedDraftedAction({
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      reviewerVerdict: 'pending',
    });
    const offerId = await seedOffer({ title: TITLE, startsAt: STARTS_AT });

    const open = async () =>
      defaultOpenQuestionReader().open(db.database, {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        now: NOW,
      });
    const first = await open();
    const offer = first.find((question) => question.id === offerId);
    expect(offer?.declinesActionId).toBe(actionId);
    expect(offer?.approvesActionId).toBeUndefined();
    expect(first.filter((question) => question.kind === 'approval')).toEqual([]);

    const verdict = await reply('no', { resolved: reading(offerId, 'no') });
    expect(verdict).toMatchObject({ claimed: true, outcome: 'declined' });
    if (!verdict.claimed) throw new Error('unreachable');
    await declineDraftedAction(db.database, {
      actionId,
      familyId: family.familyId,
      declinedBy: family.parentUserId,
    });
    await verdict.afterSend?.(await receipt());

    const next = await open();
    expect(next.filter((question) => question.kind === 'approval')).toEqual([]);
    expect(next.find((question) => question.id === offerId)).toBeUndefined();
  });

  it("a private YES retires only the private draft of that add, never the household group's", async () => {
    const offerId = await seedOffer({ title: TITLE, startsAt: STARTS_AT });
    const privateId = await seedDraftedAction({
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      reviewerVerdict: 'pending',
    });
    const groupId = await seedDraftedAction({
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      reviewerVerdict: 'pending',
    });
    await db.database.insert(schema.auditLog).values({
      familyId: family.familyId,
      actor: family.parentUserId,
      actionTaken: 'group_plan.drafted',
      targetTable: 'actions',
      targetId: groupId,
      after: { chatId: 'chat-family' },
    });

    const verdict = await reply('YES', { resolved: reading(offerId, 'yes') });

    expect(verdict).toMatchObject({ claimed: true, outcome: 'added' });
    const states = await db.database
      .select({ id: schema.actions.id, state: schema.actions.userVisibleState })
      .from(schema.actions)
      .where(eq(schema.actions.familyId, family.familyId));
    expect(new Map(states.map((row) => [row.id, row.state]))).toEqual(
      new Map([
        [privateId, 'reverted'],
        [groupId, 'drafted_for_approval'],
      ]),
    );
  });

  it('a private offer does not stop a group ask from drafting', async () => {
    const offerId = await seedOffer({ title: TITLE, startsAt: STARTS_AT });
    const ask = {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      childId: null,
      now: NOW,
    };
    expect(
      await findPendingIdenticalCalendarAdd(db.database, {
        ...ask,
        origin: { surface: 'group', chatId: 'chat-family' },
      }),
    ).toEqual({ outcome: 'none' });
    expect(await findPendingIdenticalCalendarAdd(db.database, { ...ask, origin: PRIVATE })).toEqual(
      { outcome: 'already_asked', id: offerId },
    );
  });

  it('reuses the group draft when a private draft matches the same occasion', async () => {
    const privateId = await seedDraftedAction({
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      reviewerVerdict: 'pending',
    });
    const groupId = await seedDraftedAction({
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      reviewerVerdict: 'pending',
    });
    await db.database.insert(schema.auditLog).values({
      familyId: family.familyId,
      actor: family.parentUserId,
      actionTaken: 'group_plan.drafted',
      targetTable: 'actions',
      targetId: groupId,
      after: { chatId: 'chat-family' },
    });

    let minted = 0;
    const port = groupPlanDraftPort(
      {
        pendingIdentical: (input) =>
          findPendingIdenticalCalendarAdd(db.database, {
            ...input,
            parentUserId: family.parentUserId,
            now: NOW,
            origin: { surface: 'group', chatId: 'chat-family' },
          }),
        draft: async () => {
          minted += 1;
          return { actionId: 'third' };
        },
      },
      { audience: 'group', conversationId: 'c-group' },
      async () => 'recorded',
    );
    const tools = buildChannelCoachTools({
      familyId: family.familyId,
      familyCountry: 'CA',
      parentUserId: family.parentUserId,
      reader: {
        timeZone: async () => 'America/Chicago',
        weekPlanSummary: async () => null,
        eventsInWeek: async () => [],
        resolveEvent: async () => null,
        connectedWeek: async () => ({
          calendarSync: 'not_connected',
          blocks: [],
          mailSync: 'not_connected',
          processedCount: 0,
          since: null,
          activities: [],
          trips: [],
        }),
      },
      draftPort: port,
      villageTool: null,
      activity: null,
      spots: null,
      now: NOW,
    });
    const tool = tools.find((candidate) => candidate.name === 'propose_calendar_add');
    if (!tool) throw new Error('no propose_calendar_add');
    const guard: GuardDeps = {
      writeAudit: async () => {},
      checkChildContentAccess: async () => ({ ok: true, reason: 'ok' }),
    };
    const result = await invokeTool(
      tool,
      { title: TITLE, date: '2026-09-19', time: '08:00', weekday: 'sat' },
      { familyId: family.familyId, actor: family.parentUserId },
      guard,
    );

    expect(result).toMatchObject({ alreadyPending: true, actionId: groupId });
    expect(result).not.toMatchObject({ actionId: privateId });
    expect(minted).toBe(0);
  });

  it('a private ask beside a group-only draft drafts its own, and the private thread lists only that one', async () => {
    const groupId = await seedDraftedAction({
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      reviewerVerdict: 'pending',
    });
    await db.database.insert(schema.auditLog).values({
      familyId: family.familyId,
      actor: family.parentUserId,
      actionTaken: 'group_plan.drafted',
      targetTable: 'actions',
      targetId: groupId,
      after: { chatId: 'chat-family' },
    });
    const privateAsk = {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      childId: null,
      now: NOW,
      origin: PRIVATE,
    };
    const approvalIds = async (surface: 'direct' | 'group') =>
      (
        await defaultOpenQuestionReader().open(db.database, {
          familyId: family.familyId,
          parentUserId: family.parentUserId,
          now: NOW,
          surface,
        })
      )
        .filter((question) => question.kind === 'approval')
        .map((question) => question.id);

    expect(await findPendingIdenticalCalendarAdd(db.database, privateAsk)).toEqual({
      outcome: 'none',
    });
    expect(
      await findPendingIdenticalCalendarAdd(db.database, {
        ...privateAsk,
        origin: { surface: 'group', chatId: 'chat-family' },
      }),
    ).toEqual({ outcome: 'already_pending', id: groupId });
    expect(await approvalIds('direct')).toEqual([]);
    expect(await approvalIds('group')).toEqual([groupId]);

    const privateId = await seedDraftedAction({
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      reviewerVerdict: 'pending',
    });
    expect(await approvalIds('direct')).toEqual([privateId]);
    expect(await findPendingIdenticalCalendarAdd(db.database, privateAsk)).toEqual({
      outcome: 'already_pending',
      id: privateId,
    });
  });

  describe('through the production coach ports', () => {
    async function proposeAdd(turn: { audience: 'direct' | 'group'; groupChatId?: string }) {
      // Built, never called: a draft that reaches the reviewer stops at a closed local
      // port. A stubbed global fetch does not reach the SDK's transport.
      vi.stubEnv('ANTHROPIC_API_KEY', 'not-used-by-this-test');
      vi.stubEnv('ANTHROPIC_BASE_URL', 'http://127.0.0.1:9');
      await db.database
        .update(schema.users)
        .set({ timezone: 'America/Chicago' })
        .where(eq(schema.users.id, family.parentUserId));
      const noop = () => {};
      const tool = productionChannelCoachPorts(db.database)
        .buildTools(
          {
            familyId: family.familyId,
            parentUserId: family.parentUserId,
            conversationId: randomUUID(),
            body: 'add picture day',
            now: NOW,
            standingQuestions: [],
            ...turn,
          },
          noop,
          noop,
          noop,
          noop,
          noop,
          createTurnOfferLedger(),
          undefined,
          undefined,
          'CA',
          noop,
        )
        .find((candidate) => candidate.name === 'propose_calendar_add');
      if (!tool) throw new Error('production buildTools registers no propose_calendar_add');
      const guard: GuardDeps = {
        writeAudit: async () => {},
        checkChildContentAccess: async () => ({ ok: true, reason: 'ok' }),
      };
      return invokeTool(
        tool,
        { title: TITLE, date: '2026-09-19', time: '08:00', weekday: 'sat' },
        { familyId: family.familyId, actor: family.parentUserId },
        guard,
      );
    }

    it("a private ask finds the parent's standing offer", async () => {
      const offerId = await seedOffer({ title: TITLE, startsAt: STARTS_AT });
      await expect(proposeAdd({ audience: 'direct' })).resolves.toMatchObject({
        alreadyPending: true,
        actionId: offerId,
      });
    });

    it("a group ask reuses that chat's draft, not the parent's private offer", async () => {
      await seedOffer({ title: TITLE, startsAt: STARTS_AT });
      const groupId = await seedDraftedAction({
        title: TITLE,
        startsAt: STARTS_AT.toISOString(),
        reviewerVerdict: 'pending',
      });
      await db.database.insert(schema.auditLog).values({
        familyId: family.familyId,
        actor: family.parentUserId,
        actionTaken: 'group_plan.drafted',
        targetTable: 'actions',
        targetId: groupId,
        after: { chatId: 'chat-family' },
      });
      await expect(
        proposeAdd({ audience: 'group', groupChatId: 'chat-family' }),
      ).resolves.toMatchObject({ alreadyPending: true, actionId: groupId });
    });
  });

  it('a NO clears every private draft of that offer', async () => {
    const privateId = await seedDraftedAction({
      title: TITLE,
      startsAt: STARTS_AT.toISOString(),
      reviewerVerdict: 'pending',
    });
    const secondId = await seedDraftedAction({
      title: TITLE,
      startsAt: new Date(STARTS_AT.getTime() + 60_000).toISOString(),
      reviewerVerdict: 'pending',
    });
    const offerId = await seedOffer({ title: TITLE, startsAt: STARTS_AT });
    const read = () =>
      defaultOpenQuestionReader().open(db.database, {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        now: NOW,
      });

    const first = await read();
    expect(first.filter((question) => question.kind === 'approval')).toEqual([]);
    const declined = pairedDraftsForCalendarNo(first, {
      status: 'resolved',
      questionId: offerId,
      kind: 'email_alert_add',
      polarity: 'no',
      confidence: 'high',
    });
    expect(declined).toEqual(expect.arrayContaining([privateId, secondId]));

    const verdict = await reply('no', { resolved: reading(offerId, 'no') });
    expect(verdict.claimed).toBe(true);
    for (const actionId of declined) {
      await declineDraftedAction(db.database, {
        actionId,
        familyId: family.familyId,
        declinedBy: family.parentUserId,
      });
    }
    if (verdict.claimed) await verdict.afterSend?.(await receipt());

    const next = await read();
    expect(next.filter((question) => question.kind === 'approval')).toEqual([]);
    expect(next.find((question) => question.id === offerId)).toBeUndefined();
  });

  it('records a future offer, expires the older one, and stops at the start', async () => {
    const older = await seedOffer();
    const channelMessageId = await sentOut(NOW);

    await expect(coach({ title: 'Gymnastics', startsAt: SUNDAY, channelMessageId })).resolves.toBe(
      'recorded',
    );

    const rows = await offers();
    expect(rows.find((row) => row.id === older)?.expiresAt.toISOString()).toBe(NOW.toISOString());
    const created = rows.find((row) => row.id !== older);
    expect(created).toMatchObject({
      title: 'Gymnastics',
      integrationId: COACH_CALENDAR_INTEGRATION_ID,
      messageId: `coach:${channelMessageId}`,
      resolution: null,
    });
    expect(created?.startsAt.toISOString()).toBe(SUNDAY.toISOString());
    expect(created?.expiresAt.toISOString()).toBe(
      new Date(Math.min(NOW.getTime() + EMAIL_ALERT_OFFER_TTL_MS, SUNDAY.getTime())).toISOString(),
    );
  });

  it('a bare yes on Oct 2 does not add the Thursday gymnastics that already started', async () => {
    // VIL-410. The Thursday offer is still inside a flat day, which is how a bare yes
    // placed Gymnastics Thu Oct 1 4:15pm. It is not an open offer on Oct 2, and a bare
    // yes has no reading to bind.
    await seedOffer({
      title: 'Gymnastics',
      startsAt: THURSDAY,
      expiresAt: new Date(OCTOBER_SECOND.getTime() + EMAIL_ALERT_OFFER_TTL_MS),
    });
    const sundayId = await seedOffer({
      title: 'Gymnastics',
      startsAt: SUNDAY,
      expiresAt: new Date(OCTOBER_SECOND.getTime() + EMAIL_ALERT_OFFER_TTL_MS),
    });

    const open = await loadOpenEmailAlertOffers(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      now: OCTOBER_SECOND,
    });
    expect(open.map((offer) => offer.id)).toEqual([sundayId]);

    const ctx = await turn('yes');
    const verdict = await handler().handle(db.database, { ...ctx, now: OCTOBER_SECOND });

    expect(verdict).toEqual({ claimed: false });
    await expect(events()).resolves.toEqual([]);
  });

  it('places the Sunday the reading named, not the Thursday that already started', async () => {
    await seedOffer({
      title: 'Gymnastics',
      startsAt: THURSDAY,
      expiresAt: new Date(OCTOBER_SECOND.getTime() + EMAIL_ALERT_OFFER_TTL_MS),
    });
    const sundayId = await seedOffer({
      title: 'Gymnastics',
      startsAt: SUNDAY,
      expiresAt: new Date(OCTOBER_SECOND.getTime() + EMAIL_ALERT_OFFER_TTL_MS),
    });

    const open = await loadOpenEmailAlertOffers(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      now: OCTOBER_SECOND,
    });
    expect(open.map((offer) => offer.id)).toEqual([sundayId]);

    const ctx = await turn('好的，就周日的体操', { resolved: reading(sundayId, 'yes') });
    const verdict = await handler().handle(db.database, { ...ctx, now: OCTOBER_SECOND });

    expect(verdict).toMatchObject({ claimed: true, outcome: 'added' });
    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.startsAt.toISOString()).toBe(SUNDAY.toISOString());
  });
});

/**
 * VIL-596. An answer approves only the add it was asked about. A calendar offer pairs
 * with the reviewer-approved draft of ITS occasion: the same title and a close clock.
 * The same title on the same day at another hour is another occasion. Read by the
 * shipped reader over real rows, then through the router's own YES and NO pairing.
 */
describe('an offer pairs only with the draft of its own occasion', () => {
  const GYM = 'Gymnastics';
  const MORNING = STARTS_AT;
  const AFTERNOON = new Date(STARTS_AT.getTime() + 7 * 60 * 60 * 1000);

  const open = () =>
    defaultOpenQuestionReader().open(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      now: NOW,
    });

  function calendarReading(offerId: string, polarity: 'yes' | 'no') {
    return {
      status: 'resolved' as const,
      questionId: offerId,
      kind: 'email_alert_add' as const,
      polarity,
      confidence: 'high' as const,
    };
  }

  async function draftState(actionId: string) {
    const [row] = await db.database
      .select({ state: schema.actions.userVisibleState })
      .from(schema.actions)
      .where(eq(schema.actions.id, actionId));
    return row?.state;
  }

  it('a YES to the morning offer never approves the afternoon add of the same title', async () => {
    const afternoonOffer = await seedOffer({
      title: GYM,
      startsAt: AFTERNOON,
      createdAt: new Date(NOW.getTime() - 60 * 60 * 1000),
    });
    const afternoonDraft = await seedDraftedAction({
      title: GYM,
      startsAt: AFTERNOON.toISOString(),
      reviewerVerdict: 'approved',
    });
    // Newer, so the reader meets it first: the order that let it take the afternoon draft.
    const morningOffer = await seedOffer({ title: GYM, startsAt: MORNING, createdAt: NOW });

    const questions = await open();
    const morning = questions.find((question) => question.id === morningOffer);
    const afternoon = questions.find((question) => question.id === afternoonOffer);
    expect(morning?.approvesActionId).toBeUndefined();
    expect(afternoon?.approvesActionId).toBe(afternoonDraft);
    expect(questions.filter((question) => question.kind === 'approval')).toEqual([]);

    expect(approvalForCalendarYes(questions, calendarReading(morningOffer, 'yes'))).toEqual(
      calendarReading(morningOffer, 'yes'),
    );
    expect(pairedDraftsForCalendarNo(questions, calendarReading(morningOffer, 'no'))).toEqual([]);
    // POSITIVE CONTROL: the afternoon offer is the afternoon add's own question.
    expect(approvalForCalendarYes(questions, calendarReading(afternoonOffer, 'yes'))).toEqual({
      ...calendarReading(afternoonDraft, 'yes'),
      kind: 'approval',
    });
    expect(pairedDraftsForCalendarNo(questions, calendarReading(afternoonOffer, 'no'))).toEqual([
      afternoonDraft,
    ]);

    const verdict = await reply('yes', { resolved: reading(morningOffer, 'yes') });
    expect(verdict).toMatchObject({ claimed: true, outcome: 'added' });
    const placed = await events();
    expect(placed.map((row) => row.startsAt.toISOString())).toEqual([MORNING.toISOString()]);
    await expect(draftState(afternoonDraft)).resolves.toBe('drafted_for_approval');
  });

  it('a morning offer leaves an approved afternoon add listed as its own question', async () => {
    const morningOffer = await seedOffer({ title: GYM, startsAt: MORNING });
    const afternoonDraft = await seedDraftedAction({
      title: GYM,
      startsAt: AFTERNOON.toISOString(),
      reviewerVerdict: 'approved',
    });

    const questions = await open();

    expect(questions.find((question) => question.id === morningOffer)?.approvesActionId).toBe(
      undefined,
    );
    expect(
      questions.filter((question) => question.kind === 'approval').map((question) => question.id),
    ).toEqual([afternoonDraft]);
  });

  it('pairs the only approved add of the occasion when its clock reads a minute off (control)', async () => {
    const offerId = await seedOffer({ title: GYM, startsAt: MORNING });
    const actionId = await seedDraftedAction({
      title: GYM,
      startsAt: new Date(MORNING.getTime() + 60_000).toISOString(),
      reviewerVerdict: 'approved',
    });

    const questions = await open();

    expect(questions.find((question) => question.id === offerId)?.approvesActionId).toBe(actionId);
    expect(questions.filter((question) => question.kind === 'approval')).toEqual([]);
  });

  it('names two approved adds of the occasion as ambiguous and pairs with neither', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const offerId = await seedOffer({ title: GYM, startsAt: MORNING });
    const exact = await seedDraftedAction({
      title: GYM,
      startsAt: MORNING.toISOString(),
      reviewerVerdict: 'approved',
    });
    const minuteOff = await seedDraftedAction({
      title: GYM,
      startsAt: new Date(MORNING.getTime() + 60_000).toISOString(),
      reviewerVerdict: 'approved',
    });

    const questions = await open();

    expect(questions.find((question) => question.id === offerId)?.approvesActionId).toBe(undefined);
    expect(
      questions
        .filter((question) => question.kind === 'approval')
        .map((question) => question.id)
        .sort(),
    ).toEqual([exact, minuteOff].sort());
    expect(info).toHaveBeenCalledWith(
      { offerId, actionIds: expect.arrayContaining([exact, minuteOff]), outcome: 'ambiguous' },
      expect.any(String),
    );
  });
});
