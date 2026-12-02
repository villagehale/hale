import { bigint, index, numeric, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { authorizedSignupOffers } from './authorized-signup-offers.js';

/** `registration`: a run that reserved, in either signup lane. `probe`: a Browser Use probe. */
export type BrowserUseSpendKind = 'registration' | 'probe';

/**
 * VIL-870 · what Browser Use registrations cost or hold, one row per reservation. A row is
 * written with the run's full allowance before the run starts and counts in the Toronto month
 * of `reserved_at`, whenever the run ends. The session's real cost replaces the allowance; a
 * run nobody saw end keeps it for good. A later run of the same offer gets its own row.
 *
 * An ops ledger, so no family id (rule #1). `offer_id` is only for finding the row to settle:
 * an erasure clears it and leaves what was spent. A probe has no offer and is one row of its
 * own: `insert into browser_use_spend (kind, cost_usd) values ('probe', <what it cost>)`.
 */
export const browserUseSpend = pgTable(
  'browser_use_spend',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    kind: text('kind').$type<BrowserUseSpendKind>().notNull(),
    offerId: uuid('offer_id').references(() => authorizedSignupOffers.id, { onDelete: 'set null' }),
    reservedAt: timestamp('reserved_at', { withTimezone: true }).notNull().defaultNow(),
    /** The allowance until `settled_at`, then the session's real cost. */
    costUsd: numeric('cost_usd', { precision: 12, scale: 6 }).notNull(),
    /** The session of a run that ended with its cost unread. Kept only until it is read. */
    sessionId: text('session_id'),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    settledAt: timestamp('settled_at', { withTimezone: true }),
  },
  (table) => ({
    reservedAtIdx: index('browser_use_spend_reserved_at_idx').on(table.reservedAt),
    offerIdx: index('browser_use_spend_offer_idx').on(table.offerId),
  }),
);

export type BrowserUseSpend = typeof browserUseSpend.$inferSelect;
