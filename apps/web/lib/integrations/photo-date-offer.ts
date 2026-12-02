import { type Database, schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { calendarInstantsClose } from '~/lib/channel/calendar-ask';
import { type PhotoDateOffer, namesTheOccasion } from '~/lib/channel/inbound-photo-dates';
import type { CoachOfferExtraction } from './calendar-offer-read';
import {
  type CoachCalendarOfferOutcome,
  PHOTO_DATE_INTEGRATION_ID,
  recordCoachCalendarOffer,
} from './email-alert-offer';

export type PhotoDateOfferOutcome =
  | CoachCalendarOfferOutcome
  /** The text the parent got does not name the page's occasion. */
  | 'ask_did_not_name_it'
  /** The sentence that went out was not read as asking about that day and hour. */
  | 'not_asked';

/**
 * Write down the ask about a date read off a photo or a PDF, after the send.
 *
 * The row is the calendar offer every other ask of this kind is (one parent, a day to
 * answer, a yes bound to it by id), and it holds the page's own occasion. The sentence only
 * decides WHETHER there was an ask: it must name that occasion by its title and be read as
 * asking to add something at that instant. Otherwise the parent was never asked about what
 * a yes would place, so there is no row for a yes to find.
 */
export async function recordPhotoDateOffer(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    channelMessageId: string;
    offer: PhotoDateOffer;
    said: string;
    sentence: CoachOfferExtraction;
    now: Date;
  },
): Promise<PhotoDateOfferOutcome> {
  const { offer, sentence } = input;
  if (!namesTheOccasion(input.said, offer.title)) return 'ask_did_not_name_it';
  if (
    sentence.status !== 'offer' ||
    !calendarInstantsClose(sentence.startsAt.toISOString(), offer.startsAt.toISOString())
  ) {
    return 'not_asked';
  }
  return database.transaction(async (tx) => {
    const outcome = await recordCoachCalendarOffer(tx as unknown as Database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channelMessageId: input.channelMessageId,
      title: offer.title,
      startsAt: offer.startsAt,
      location: offer.location,
      now: input.now,
      integrationId: PHOTO_DATE_INTEGRATION_ID,
    });
    if (outcome !== 'recorded') return outcome;
    const [row] = await tx
      .select({ id: schema.emailAlertOffers.id })
      .from(schema.emailAlertOffers)
      .where(
        and(
          eq(schema.emailAlertOffers.channelMessageId, input.channelMessageId),
          eq(schema.emailAlertOffers.integrationId, PHOTO_DATE_INTEGRATION_ID),
        ),
      );
    if (!row) throw new Error('photo date offer: recorded with no row');
    await tx.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: 'system',
      actionTaken: 'photo_date_offered',
      targetTable: 'users',
      targetId: input.parentUserId,
      audience: input.parentUserId,
      after: { offer: row.id, readFrom: offer.readFrom },
    });
    return outcome;
  });
}
