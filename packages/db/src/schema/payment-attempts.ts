import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { activityBookings } from './activity-bookings.js';
import { authorizedSignupOffers } from './authorized-signup-offers.js';
import { children } from './children.js';
import { families } from './families.js';
import { familyEvents } from './family-events.js';
import { providerLoginLinks } from './provider-login-links.js';
import { users } from './users.js';

/** What the page or the provider's mail showed. Never a mail body and never a live-view URL. */
export interface PaymentAttemptDetection {
  outcome: 'paying' | 'paid' | 'declined' | 'sold_out' | 'expired' | 'unknown';
  confirmationNumber: string | null;
  amountCents: number | null;
  currency: 'cad' | 'usd' | null;
  source: 'page' | 'mail';
  at: string;
}

/**
 * The parent pays on the provider's page. Confirmation number, amount, child and status
 * are columns here because `activity_bookings` must not hold them.
 */
export const paymentAttempts = pgTable(
  'payment_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    familyId: uuid('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    parentUserId: uuid('parent_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    offerId: uuid('offer_id').references(() => authorizedSignupOffers.id, {
      onDelete: 'set null',
    }),
    childId: uuid('child_id').references(() => children.id, { onDelete: 'set null' }),
    lane: text('lane').$type<'dry_run' | 'plan'>().notNull(),
    providerHost: text('provider_host').notNull(),
    programLabel: text('program_label'),
    registrationUrl: text('registration_url'),
    status: text('status')
      .$type<'ready' | 'paying' | 'paid' | 'expired' | 'full' | 'failed'>()
      .notNull(),
    confirmationNumber: text('confirmation_number'),
    amountCents: integer('amount_cents'),
    currency: text('currency').$type<'cad' | 'usd' | null>(),
    quotedCents: integer('quoted_cents'),
    /** The parent-facing /l link, so a later nudge can repeat it. Never the live view. */
    payUrl: text('pay_url'),
    /** Municipality, when the family record has one. */
    city: text('city'),
    /** Class day and time, already formatted for the parent. */
    dayTime: text('day_time'),
    loginLinkId: uuid('login_link_id').references(() => providerLoginLinks.id, {
      onDelete: 'set null',
    }),
    browserId: text('browser_id'),
    sessionId: text('session_id'),
    runId: text('run_id'),
    holdExpiresAt: timestamp('hold_expires_at', { withTimezone: true }).notNull(),
    openedAt: timestamp('opened_at', { withTimezone: true }),
    engagedAt: timestamp('engaged_at', { withTimezone: true }),
    nudgeSentAt: timestamp('nudge_sent_at', { withTimezone: true }),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    /** Set once the confirmation text has gone out. Until then the poller retries. */
    paidToldAt: timestamp('paid_told_at', { withTimezone: true }),
    /** Tries to write the booking and send the confirmation. The poller pages after the cap. */
    paidFinishTries: smallint('paid_finish_tries').notNull().default(0),
    /** Set once #ops has been paged for a paid row that still has no booking or no text. */
    paidPagedAt: timestamp('paid_paged_at', { withTimezone: true }),
    /** A paid row with no booking on purpose: a teenager, or no session time. */
    paidBooking: text('paid_booking').$type<'teen' | 'no_session' | null>(),
    detectedAt: timestamp('detected_at', { withTimezone: true }),
    detection: jsonb('detection').$type<PaymentAttemptDetection | null>(),
    mailDueAt: timestamp('mail_due_at', { withTimezone: true }),
    mailChecks: smallint('mail_checks').notNull().default(0),
    lastMailMessageId: text('last_mail_message_id'),
    lastMailOutcome: text('last_mail_outcome'),
    familyEventId: uuid('family_event_id').references(() => familyEvents.id, {
      onDelete: 'set null',
    }),
    calendarUrl: text('calendar_url'),
    bookingId: uuid('booking_id').references(() => activityBookings.id, { onDelete: 'set null' }),
    sessionStartsAt: timestamp('session_starts_at', { withTimezone: true }),
    sessionEndsAt: timestamp('session_ends_at', { withTimezone: true }),
    rerunAt: timestamp('rerun_at', { withTimezone: true }),
    rerunResult: text('rerun_result'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    oneOpenOffer: uniqueIndex('payment_attempts_one_open_offer')
      .on(table.offerId)
      .where(sql`${table.offerId} is not null and ${table.status} in ('ready', 'paying')`),
    openHoldIdx: index('payment_attempts_open_hold_idx')
      .on(table.holdExpiresAt)
      .where(sql`${table.status} in ('ready', 'paying')`),
    mailDueIdx: index('payment_attempts_mail_due_idx')
      .on(table.mailDueAt)
      .where(sql`${table.mailDueAt} is not null and ${table.status} in ('ready', 'paying')`),
    familyParentIdx: index('payment_attempts_family_parent_idx').on(
      table.familyId,
      table.parentUserId,
      table.createdAt,
    ),
    paidFinishIdx: index('payment_attempts_paid_finish_idx')
      .on(table.paidAt)
      .where(sql`${table.status} = 'paid' and ${table.paidToldAt} is null`),
  }),
);

export type PaymentAttempt = typeof paymentAttempts.$inferSelect;
export type NewPaymentAttempt = typeof paymentAttempts.$inferInsert;
