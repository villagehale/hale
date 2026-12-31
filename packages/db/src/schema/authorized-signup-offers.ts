import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgSequence,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { channelMessages } from './channel-messages.js';
import { children } from './children.js';
import { families } from './families.js';
import { users } from './users.js';

/** One session on a provider form. Labels are public slot names, never a child. */
export interface AuthorizedSignupSession {
  id: string;
  label: string;
  startsAt: string;
  endsAt: string;
  full: boolean;
  priceCents: number | null;
  partySize?: number | null;
  seatingNote?: string | null;
}

/** VIL-718 · the steps a takeover covers. The same list as `TAKEOVER_PURPOSES` in apps/web. */
export type AuthorizedSignupTakeoverPurpose = 'sign_in' | 'code' | 'passkey' | 'captcha';

/**
 * VIL-874. The ending a killed sweep still has to tell. Reason codes and amounts only.
 * `alreadyTold` is set when the parent was already told, or deliberately not: the next
 * sweep records the finish and does not text again.
 */
export interface SignupPlanPendingNotice {
  outcome: string;
  detail: string;
  charged: 'nothing' | 'unknown' | 'charged';
  confirmed: boolean;
  choiceIndex: number | null;
  cartTotalCents: number | null;
  amountChargedCents: number | null;
  holdExpiresAt: string | null;
  receiptOwed: boolean;
  alreadyTold: 'sent' | 'failed' | 'withheld' | null;
  /** Browser Use run of this attempt, so a resumed notice uses the same slot. */
  runId?: string | null;
}

/**
 * VIL-558 · where a plan's Browser Use run stands when a sweep ends before the run does.
 * Browser Use ids, the cart total and the choice rank only; never a person or a link.
 * `paying` is written before the payment run is created, so a resume that finds it with
 * no run id never creates a second one. `reviewStarted` is written before the checkout
 * review run is created: a resume that finds it cannot read what the review did, and the
 * review can place the order, so a charge may exist.
 *
 * VIL-718 · `takeover` is a run that stopped for a step only the parent can do. Its browser
 * stays open and the parent holds the takeover link (`loginLinkId`, a `provider_login_links`
 * row: never its code and never the live view). `doneAt` is stamped when the parent taps done,
 * and the next sweep queues the next turn of the same session. `lapsedAt` is stamped by the
 * sweep that finds the link ran out first: that plan ends, and nothing retries it. `queuedAt` is
 * stamped before the turn after a done is queued, so a sweep that finds it knows that turn may
 * exist with no run id stored. A `signup` token for a run picked back up after a takeover
 * carries `takeover`, so the plan never asks the parent for the same step twice and never asks
 * more than a set number of times.
 */
export type AuthorizedSignupPlanResume =
  | {
      phase: 'signup';
      runId: string | null;
      sessionId: string | null;
      browserId: string | null;
      reviewStarted?: true;
      takeover?: { purpose: AuthorizedSignupTakeoverPurpose; round: number };
      /**
       * Begun with the takeover link on and no saved password, under a hold that covers the turns
       * after a takeover: only such a run is handed to the parent by link.
       */
      takeoverAllowed?: true;
    }
  | {
      phase: 'takeover';
      /** The run that stopped for the parent. It is over; it is never waited on again. */
      runId: string;
      sessionId: string;
      browserId: string | null;
      purpose: AuthorizedSignupTakeoverPurpose;
      loginLinkId: string;
      /** When the link closes (ISO). The plan's lease runs to the same moment. */
      expiresAt: string;
      /** Takeovers this plan has asked for, this one included. */
      round: number;
      doneAt: string | null;
      lapsedAt: string | null;
      queuedAt?: string;
    }
  | {
      phase: 'paying';
      runId: string | null;
      sessionId: string;
      browserId: string | null;
      choiceIndex: number;
      cartTotalCents: number;
      holdExpiresAt: string | null;
      costUsd: string | null;
    };

/** Drawn once per delivered text about a sign-up ask: the order those texts reached a parent. */
export const authorizedSignupAskSeq = pgSequence('authorized_signup_ask_seq');

/**
 * VIL-375 — the activity a parent may authorize Hale to register, and nothing else.
 *
 * One pending row per family and provider host. The browser runner reads child and parent details
 * from the family record at fill time and does not copy them here. Audit rows
 * point at this id and carry reason codes, never those details.
 */
export const authorizedSignupOffers = pgTable(
  'authorized_signup_offers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    familyId: uuid('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    childId: uuid('child_id')
      .notNull()
      .references(() => children.id, { onDelete: 'cascade' }),
    parentUserId: uuid('parent_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Opaque public activity id. Not a sentence and not a child name. */
    activityKey: text('activity_key').notNull(),
    /**
     * The program's public name as the page or the parent gave it ("Little Kickers").
     * Lets a later message about another activity read as about another one. Never a child.
     */
    activityLabel: text('activity_label'),
    registrationUrl: text('registration_url').notNull(),
    sessions: jsonb('sessions').$type<AuthorizedSignupSession[]>().notNull(),
    /** The only price the parent has approved, in cents. Null means none. */
    approvedPriceCents: integer('approved_price_cents'),
    /** pending, planned, submitting, completed, or handed_back. */
    status: text('status').notNull().default('pending'),
    authorizedSessionId: text('authorized_session_id'),
    /** The inbound channel_messages id, never the body. */
    authorizingMessageId: text('authorizing_message_id'),
    /**
     * VIL-927 · who said yes. In a group that can be either seated parent, so it is not
     * always `parent_user_id` (the parent Hale asked). Null until a yes is recorded.
     */
    authorizingParentUserId: uuid('authorizing_parent_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    /**
     * Outbound Linq ids a like or love tapback may answer. The link-preview bubble is
     * not one of them. Empty: this ask has no tapback target (a row from before the column).
     */
    askProviderMessageIds: text('ask_provider_message_ids').array().notNull().default([]),
    /** The one session the ask proposed, when there was exactly one open. */
    proposedSessionId: text('proposed_session_id'),
    /**
     * The price the ask showed, in cents. Null on a row from before the column, and on
     * an ask whose open sessions do not share one price: a yes then binds the session's
     * own listed price. A mismatch with that session re-asks.
     */
    shownPriceCents: integer('shown_price_cents'),
    /** When a pending ask with no yes is handed back. Silence is not a yes. */
    replyBy: timestamp('reply_by', { withTimezone: true }),
    /** When the one reminder may go. Null: no reminder. */
    reminderAt: timestamp('reminder_at', { withTimezone: true }),
    /** Set once the reminder was attempted. A second reminder is not sent. */
    remindedAt: timestamp('reminded_at', { withTimezone: true }),
    /** The ask went to the household group, so a yes in that group can bind it. */
    askedInGroup: boolean('asked_in_group').notNull().default(false),
    /** Browser Use session cost in USD (model, search, browser, proxy), once its browser stopped. */
    browserUseCostUsd: numeric('browser_use_cost_usd', { precision: 12, scale: 6 }),
    /**
     * VIL-558 · the day-before plan (status `planned`). Session ids from `sessions`,
     * best first; the first one open at the open time is the one Hale registers.
     */
    planChoiceIds: text('plan_choice_ids').array(),
    /** The most the parent approved for this registration, in cents. */
    planMaxPriceCents: integer('plan_max_price_cents'),
    /** When registration opens. Hale joins the open from just before it. */
    planOpensAt: timestamp('plan_opens_at', { withTimezone: true }),
    /** True only when the parent said Hale may tick the provider's activity waiver. */
    planWaiverAccepted: boolean('plan_waiver_accepted'),
    planApprovedAt: timestamp('plan_approved_at', { withTimezone: true }),
    /** Set from the claim on: the plan's run resumes from here on a later sweep. */
    planResume: jsonb('plan_resume').$type<AuthorizedSignupPlanResume>(),
    /**
     * Auto-signup run: phase, parent action types, and captcha codes. No street,
     * phone, medical text, or password. Null on a plan that has not started one.
     */
    autoRegistration: jsonb('auto_registration').$type<Record<string, unknown> | null>(),
    /**
     * VIL-874. Written in the same transaction as the ending status, and cleared once
     * `plan_finished` is audited. A sweep that died between those two still owes the parent
     * this notice. Codes only: no name, no confirmation number, no live-view link.
     */
    planPendingNotice: jsonb('plan_pending_notice').$type<SignupPlanPendingNotice | null>(),
    /** A sweep is carrying the plan until then. Null once it checkpointed and let go. */
    planLeaseUntil: timestamp('plan_lease_until', { withTimezone: true }),
    /** The parent took the plan back while its run was going: no payment starts after it. */
    planCancelRequestedAt: timestamp('plan_cancel_requested_at', { withTimezone: true }),
    /**
     * Provider host of `registration_url`, normalized. Login, credentials,
     * seats, fees, register-now and waitlist all key on this, not a platform name.
     */
    providerHost: text('provider_host').notNull(),
    /** True when the program is already open: skip the timed-open countdown. */
    planAlreadyOpen: boolean('plan_already_open'),
    /** Live seat/fee read. Never a person. */
    planAvailability: jsonb('plan_availability').$type<Record<string, unknown>>(),
    planAvailabilityAt: timestamp('plan_availability_at', { withTimezone: true }),
    /**
     * Drawn from `authorized_signup_ask_seq` right before the transport call of each text
     * about the ask (the offer, a question back, a notice, a receipt), and kept here once the
     * transport took it. Higher started later, and no two are equal: a bare yes or no answers
     * the ask with the highest. Null: no text about it is known to have reached the parent,
     * and it never takes a bare answer.
     */
    lastAskedSeq: bigint('last_asked_seq', { mode: 'number' }),
    /**
     * The outbound `channel_messages` row that carried the text whose number is
     * `lastAskedSeq`, set in the same write (migration 0249). Its `send_recorded_at` is when
     * that text went, on the one clock every ask of every lane is ranked by (VIL-302,
     * `newestAsks`). Never an order among sign-up asks: `lastAskedSeq` is. Null: not known
     * (a text kept before the column existed), so it ranks against no other lane's ask.
     */
    lastAskedMessageId: uuid('last_asked_message_id').references(() => channelMessages.id, {
      onDelete: 'set null',
    }),
    /** That row's `send_recorded_at`, copied in the same write, for reading only. */
    lastAskedAt: timestamp('last_asked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    familyIdx: index('authorized_signup_offers_family_idx').on(table.familyId, table.createdAt),
    /** One pending offer per family and provider host (several plans, no collision). */
    onePending: uniqueIndex('authorized_signup_offers_one_pending_per_host')
      .on(table.familyId, table.providerHost)
      .where(sql`${table.status} = 'pending'`),
    /** One registration per family at a time, held under concurrent sweeps (VIL-558). */
    oneSubmitting: uniqueIndex('authorized_signup_offers_one_submitting')
      .on(table.familyId)
      .where(sql`${table.status} = 'submitting'`),
    plannedIdx: index('authorized_signup_offers_planned_idx')
      .on(table.planOpensAt)
      .where(sql`${table.status} = 'planned'`),
    askMessagesIdx: index('authorized_signup_offers_ask_messages_idx').using(
      'gin',
      table.askProviderMessageIds,
    ),
  }),
);

export type AuthorizedSignupOffer = typeof authorizedSignupOffers.$inferSelect;
export type NewAuthorizedSignupOffer = typeof authorizedSignupOffers.$inferInsert;

/**
 * Written before every send about one of this parent's sign-up asks, with the number that
 * send drew (`failedSeq` only rises), and deleted with the keep once the transport took the
 * text, unless a later send is marked. A send that failed in any way, or whose keep failed,
 * leaves it: the parent may have that text. While a row stands, no bare yes or no binds any
 * of the parent's asks. A number kept later, drawn at or after `failedSeq`, removes it.
 * `failures` counts keeps that missed before that; a repeat pages ops. A number and a count
 * only, never a person, a message body or a link.
 */
export const authorizedSignupAskOrderUncertain = pgTable(
  'authorized_signup_ask_order_uncertain',
  {
    familyId: uuid('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    parentUserId: uuid('parent_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    failedSeq: bigint('failed_seq', { mode: 'number' }).notNull(),
    failures: integer('failures').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.familyId, table.parentUserId] }),
  }),
);
