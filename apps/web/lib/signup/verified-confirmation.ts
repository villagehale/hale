import { type Database, schema } from '@hale/db';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { type BookingDraft, bookingDedupeKey } from '~/lib/integrations/booking';
import { sessionKey } from '~/lib/integrations/going';
import {
  CALENDAR_EVENTS_SCOPE,
  googleWriteScopesEnabledFor,
  grantIncludesScope,
} from '~/lib/integrations/google-write-flag';
import { signupProviderHost, signupProviderHostAliases } from './activenet-host';
import {
  type RemoteProfileDeleter,
  deleteProviderSession,
  portalLoginStillNeeded,
} from './browser-use/vault';
import { signupVerifiedConfirmationEnabled } from './flag';
import type { SignupSession } from './types';

/** A connection id that is not a Gmail row. The city's email replaces it when it matches. */
export const SIGNUP_BOOKING_INTEGRATION_ID = '00000000-0000-4000-8000-000000000001';

export function signupBookingMessageId(offerId: string): string {
  return `signup:${offerId}`;
}

export interface VerifiedRegistrationInput {
  offerId: string;
  familyId: string;
  parentUserId: string;
  childId: string;
  registrationUrl: string;
  sessions: readonly SignupSession[];
  choiceIds: readonly string[];
  choiceIndex: number | null;
  now: Date;
}

export type VerifiedRegistrationResult =
  | { recorded: false; reason: 'flag_off' | 'no_session' | 'url_refused' }
  | {
      recorded: true;
      bookingId: string;
      eventId: string | null;
      calendar: 'written' | 'not_connected';
      session: 'deleted' | 'not_found' | 'remote_pending' | 'remote_failed' | 'kept';
    };

function chosenSession(
  sessions: readonly SignupSession[],
  choiceIds: readonly string[],
  choiceIndex: number | null,
): SignupSession | null {
  const choiceId =
    choiceIndex !== null && choiceIds[choiceIndex] ? choiceIds[choiceIndex] : choiceIds[0];
  if (choiceId) {
    const match = sessions.find((session) => session.id === choiceId);
    if (match) return match;
  }
  return sessions[0] ?? null;
}

async function calendarWriteAllowed(database: Database, parentUserId: string): Promise<boolean> {
  if (!googleWriteScopesEnabledFor(parentUserId)) return false;
  const rows = await database
    .select({ scopes: schema.integrations.scopes })
    .from(schema.integrations)
    .where(
      and(
        eq(schema.integrations.userId, parentUserId),
        eq(schema.integrations.provider, 'gcal'),
        eq(schema.integrations.status, 'active'),
      ),
    );
  return rows.some((row) => grantIncludesScope(row.scopes, CALENDAR_EVENTS_SCOPE));
}

/**
 * VIL-873. The page showed the confirmation. Write the one booking, the calendar row when
 * the parent has allowed calendar writes, and delete the provider session once no
 * other offer for that host still needs the login. No parent text:
 * the caller sends that, in the model's words, only after this returns recorded.
 */
export async function recordVerifiedRegistration(
  database: Database,
  input: VerifiedRegistrationInput,
  remote: RemoteProfileDeleter,
): Promise<VerifiedRegistrationResult> {
  if (!signupVerifiedConfirmationEnabled()) return { recorded: false, reason: 'flag_off' };
  const session = chosenSession(input.sessions, input.choiceIds, input.choiceIndex);
  if (!session) return { recorded: false, reason: 'no_session' };
  let providerHost: string;
  try {
    providerHost = signupProviderHost(new URL(input.registrationUrl).hostname);
  } catch {
    return { recorded: false, reason: 'url_refused' };
  }
  const firstSessionAt = new Date(session.startsAt);
  const title = session.label;
  const dedupeKey = bookingDedupeKey({ providerHost, title, firstSessionAt });
  const [existing] = await database
    .select({ id: schema.activityBookings.id, eventId: schema.activityBookings.eventId })
    .from(schema.activityBookings)
    .where(eq(schema.activityBookings.signupOfferId, input.offerId))
    .limit(1);
  let bookingId = existing?.id ?? null;
  let eventId = existing?.eventId ?? null;
  if (!bookingId) {
    const [row] = await database
      .insert(schema.activityBookings)
      .values({
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        integrationId: SIGNUP_BOOKING_INTEGRATION_ID,
        messageId: signupBookingMessageId(input.offerId),
        providerHost,
        title,
        firstSessionAt,
        sessionKey: sessionKey({
          providerHost,
          title,
          titleIsFallback: false,
          firstSessionAt,
        }),
        dedupeKey,
        signupOfferId: input.offerId,
        channelMessageId: null,
      })
      .returning({ id: schema.activityBookings.id });
    bookingId = row?.id ?? null;
  }
  if (!bookingId) return { recorded: false, reason: 'no_session' };

  let calendar: 'written' | 'not_connected' = 'not_connected';
  if (!eventId && (await calendarWriteAllowed(database, input.parentUserId))) {
    const [event] = await database
      .insert(schema.familyEvents)
      .values({
        familyId: input.familyId,
        childId: input.childId,
        title,
        startsAt: firstSessionAt,
        source: 'parent',
        createdBy: input.parentUserId,
      })
      .returning({ id: schema.familyEvents.id });
    if (event) {
      eventId = event.id;
      calendar = 'written';
      await database
        .update(schema.activityBookings)
        .set({ eventId })
        .where(eq(schema.activityBookings.id, bookingId));
    }
  } else if (eventId) {
    calendar = 'written';
  }

  const sessionResult = (await portalLoginStillNeeded(database, {
    familyId: input.familyId,
    providerHost,
  }))
    ? 'kept'
    : await deleteProviderSession(database, { familyId: input.familyId, providerHost }, remote);
  console.info(
    { offerId: input.offerId, calendar, session: sessionResult },
    'signup: verified registration recorded',
  );
  return { recorded: true, bookingId, eventId, calendar, session: sessionResult };
}

export type SignupEmailAttach = 'attached' | 'different_child' | 'none';

/**
 * The city's confirmation email for a registration already told. Links the email to that
 * booking and returns `attached` so the caller sends no second text. A different child
 * does not attach. A different class is `none` (its own booking, today's path).
 */
export async function attachSignupConfirmationEmail(
  database: Database,
  input: {
    familyId: string;
    integrationId: string;
    messageId: string;
    childId: string | null;
    draft: BookingDraft;
    receivedAt: Date;
  },
): Promise<SignupEmailAttach> {
  const [sameEmail] = await database
    .select({
      id: schema.activityBookings.id,
      signupOfferId: schema.activityBookings.signupOfferId,
    })
    .from(schema.activityBookings)
    .where(
      and(
        eq(schema.activityBookings.integrationId, input.integrationId),
        eq(schema.activityBookings.messageId, input.messageId),
      ),
    )
    .limit(1);
  if (sameEmail?.signupOfferId) return 'attached';

  const wanted = bookingDedupeKey({
    providerHost: input.draft.providerHost,
    title: input.draft.title,
    firstSessionAt: input.draft.firstSessionAt,
  });
  if (!wanted) return 'none';
  const rows = await database
    .select({
      id: schema.activityBookings.id,
      providerHost: schema.activityBookings.providerHost,
      title: schema.activityBookings.title,
      firstSessionAt: schema.activityBookings.firstSessionAt,
      signupOfferId: schema.activityBookings.signupOfferId,
    })
    .from(schema.activityBookings)
    .where(
      and(
        eq(schema.activityBookings.familyId, input.familyId),
        inArray(
          schema.activityBookings.providerHost,
          signupProviderHostAliases(input.draft.providerHost),
        ),
        isNull(schema.activityBookings.cancelledAt),
      ),
    );
  const match = rows.find(
    (row) =>
      row.signupOfferId !== null &&
      bookingDedupeKey({
        providerHost: signupProviderHost(row.providerHost),
        title: row.title,
        firstSessionAt: row.firstSessionAt,
      }) === wanted,
  );
  if (!match?.signupOfferId) return 'none';
  if (input.childId) {
    const [offer] = await database
      .select({ childId: schema.authorizedSignupOffers.childId })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, match.signupOfferId))
      .limit(1);
    if (offer && offer.childId !== input.childId) return 'different_child';
  }
  await database
    .update(schema.activityBookings)
    .set({
      integrationId: input.integrationId,
      messageId: input.messageId,
      location: input.draft.location,
      address: input.draft.address,
      sourceReceivedAt: input.receivedAt,
    })
    .where(eq(schema.activityBookings.id, match.id));
  return 'attached';
}
