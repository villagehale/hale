import { type Database, type PaymentAttempt, schema } from '@hale/db';
import { deriveStage } from '@hale/types';
import { and, eq } from 'drizzle-orm';
import { bookingDedupeKey } from '~/lib/integrations/booking';
import { createGoogleCalendarPlacement } from '~/lib/integrations/google-calendar-placement';
import { sessionKey } from '~/lib/integrations/going';
import { mintEventInviteLink } from '~/lib/loop/ics-invite';
import { signupProviderHost } from '../consent';
import {
  SIGNUP_BOOKING_INTEGRATION_ID,
  signupBookingMessageId,
} from '../verified-confirmation';
import { childStageFacts } from './store';

export type PaidBooking =
  | {
      booking: 'written';
      bookingId: string;
      eventId: string | null;
      calendarUrl: string | null;
      google: string;
    }
  | { booking: 'teen_redacted' | 'no_session' | 'already'; calendarUrl: string | null };

/**
 * The booking, the family event, the calendar invite, and Google when write scope
 * exists. A teenager gets none of the rows. No session time is named `no_session`.
 * Confirmation number and amount stay on the attempt, not the booking.
 */
export async function recordPaidBooking(
  database: Database,
  attempt: PaymentAttempt,
  now: Date,
): Promise<PaidBooking> {
  if (attempt.bookingId && attempt.familyEventId) {
    return {
      booking: 'already',
      calendarUrl: attempt.calendarUrl,
    };
  }
  if (!attempt.sessionStartsAt || !attempt.childId) {
    console.info({ attemptId: attempt.id, booking: 'no_session' }, 'payment handoff: paid');
    return { booking: 'no_session', calendarUrl: null };
  }
  const child = await childStageFacts(database, {
    familyId: attempt.familyId,
    childId: attempt.childId,
  });
  if (!child) return { booking: 'no_session', calendarUrl: null };
  if (deriveStage(child.dateOfBirth, now) === 'teenager') {
    console.info({ attemptId: attempt.id, booking: 'teen_redacted' }, 'payment handoff: paid');
    return { booking: 'teen_redacted', calendarUrl: null };
  }

  const host = signupProviderHost(attempt.providerHost);
  const named = attempt.programLabel?.trim() || '';
  const title = named || host;
  const starts = attempt.sessionStartsAt;
  const messageId = attempt.offerId
    ? signupBookingMessageId(attempt.offerId)
    : `payment:${attempt.id}`;
  const dedupe = bookingDedupeKey({ providerHost: host, title, firstSessionAt: starts });

  let bookingId = attempt.bookingId;
  if (!bookingId) {
    try {
      const [row] = await database
        .insert(schema.activityBookings)
        .values({
          familyId: attempt.familyId,
          parentUserId: attempt.parentUserId,
          integrationId: SIGNUP_BOOKING_INTEGRATION_ID,
          messageId,
          providerHost: host,
          title,
          firstSessionAt: starts,
          sessionKey: sessionKey({
            providerHost: host,
            title,
            titleIsFallback: named.length === 0,
            firstSessionAt: starts,
          }),
          dedupeKey: dedupe,
          signupOfferId: attempt.offerId,
          channelMessageId: null,
        })
        .returning({ id: schema.activityBookings.id });
      bookingId = row?.id ?? null;
    } catch (err) {
      const [existing] = await database
        .select({ id: schema.activityBookings.id })
        .from(schema.activityBookings)
        .where(
          and(
            eq(schema.activityBookings.familyId, attempt.familyId),
            eq(schema.activityBookings.messageId, messageId),
          ),
        )
        .limit(1);
      if (!existing) throw err;
      bookingId = existing.id;
    }
  }
  if (!bookingId) return { booking: 'no_session', calendarUrl: null };

  let eventId = attempt.familyEventId;
  if (!eventId) {
    const [event] = await database
      .insert(schema.familyEvents)
      .values({
        familyId: attempt.familyId,
        childId: attempt.childId,
        title,
        startsAt: starts,
        endsAt: attempt.sessionEndsAt,
        source: 'parent',
        createdBy: attempt.parentUserId,
      })
      .returning({ id: schema.familyEvents.id });
    eventId = event?.id ?? null;
    if (eventId) {
      await database
        .update(schema.activityBookings)
        .set({ eventId })
        .where(eq(schema.activityBookings.id, bookingId));
    }
  }

  let google = 'skipped';
  if (eventId) {
    try {
      const placed = await createGoogleCalendarPlacement(database).sync({
        familyId: attempt.familyId,
        familyEventId: eventId,
        op: 'create',
        actorUserId: attempt.parentUserId,
      });
      google = placed.status === 'skipped' ? placed.reason : placed.status;
    } catch (err) {
      google = 'failed';
      console.error(
        { attemptId: attempt.id, error: err instanceof Error ? err.name : 'unknown' },
        'payment handoff: calendar placement failed',
      );
    }
  }

  let calendarUrl: string | null = attempt.calendarUrl;
  if (eventId && !calendarUrl) {
    try {
      calendarUrl = await mintEventInviteLink(database, attempt.familyId, eventId);
    } catch (err) {
      console.error(
        { attemptId: attempt.id, error: err instanceof Error ? err.name : 'unknown' },
        'payment handoff: calendar link failed',
      );
    }
  }

  await database
    .update(schema.paymentAttempts)
    .set({
      bookingId,
      familyEventId: eventId,
      calendarUrl,
      updatedAt: now,
    })
    .where(eq(schema.paymentAttempts.id, attempt.id));

  console.info(
    { attemptId: attempt.id, booking: 'written', google },
    'payment handoff: paid',
  );
  return { booking: 'written', bookingId, eventId, calendarUrl, google };
}
