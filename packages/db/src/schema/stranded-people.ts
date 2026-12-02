import { pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from './users.js';

/**
 * VIL-820 · the people a household's erasure left without one, until they are closed.
 *
 * `parent_channels` cascades from `families`, so the DELETE that erases a household removes
 * the only record that its parents held a number, and with it the only thing the account
 * sweep (apps/web/lib/rights/orphan-users.ts) finds a person by. One row per number of
 * theirs is written in the transaction of that DELETE, so a person the sweep keeps, or
 * never reached, is tried again on the next run. A member with no channel there is written
 * by the number they sign in with.
 *
 * It holds the account id, the keyed blind index of the number (never the number), when
 * they let it go, when the deletion was asked for, and when the row was made: no name, no
 * family id (rule #1). The rows of a person go in the transaction that closes their account,
 * when they hold a seat again, or with their `users` row; while the sweep is off they go a
 * fixed time after the deletion was asked for.
 */
export const strandedPeople = pgTable(
  'stranded_people',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The blind index `parent_channels.phone_e164_hash` held for them. */
    phoneHash: text('phone_hash').notNull(),
    /** When they revoked the number, or when the erasure took it from them. */
    letGoAt: timestamp('let_go_at', { withTimezone: true }).notNull(),
    /** When the household's deletion was asked for: the day the site's promise counts from. */
    askedAt: timestamp('asked_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.userId, table.phoneHash] }),
  }),
);

export type StrandedPerson = typeof strandedPeople.$inferSelect;
