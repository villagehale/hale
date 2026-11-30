import { sql } from 'drizzle-orm';
import { check, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

/**
 * VIL-777 · what Hale remembers of a 1:1 iMessage sender that is an Apple ID email and
 * not a phone number: that it wrote, whether it was asked for a number, and whether it
 * said stop. Nothing else exists for that sender: no user, family, session, channel,
 * consent or message row.
 *
 * `handle_hash` is the blind index of the trimmed, lowercased handle. The handle itself,
 * a number typed in the thread and the words are not stored, so no row here names a person
 * or a household and no family or user erasure can reach one. Two clocks empty the table
 * instead (rights/record-retention.ts): a pending row a day after its last text, a stopped
 * row a year after the stop.
 */
export const LINQ_HANDLE_STATES = ['pending', 'stopped'] as const;
export type LinqHandleState = (typeof LINQ_HANDLE_STATES)[number];

export const linqHandleLinks = pgTable(
  'linq_handle_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    handleHash: text('handle_hash').notNull(),
    state: text('state').$type<LinqHandleState>().notNull().default('pending'),
    lastInboundAt: timestamp('last_inbound_at', { withTimezone: true }).notNull(),
    /** When Linq accepted the reply that asked for the number. */
    askSentAt: timestamp('ask_sent_at', { withTimezone: true }),
    /** The text whose reply carries the ask, while that reply is being written. One at a time. */
    owedProviderId: text('owed_provider_id'),
    owedClaimedAt: timestamp('owed_claimed_at', { withTimezone: true }),
    /** When the text that last set `state` (a stop, or the start that undid one) was sent.
     * An older text of the two changes nothing. Null: neither has been said. */
    stateSaidAt: timestamp('state_said_at', { withTimezone: true }),
  },
  (table) => ({
    handleUniq: uniqueIndex('linq_handle_links_handle_uniq').on(table.handleHash),
    stateChk: check('linq_handle_links_state_check', sql`${table.state} IN ('pending', 'stopped')`),
  }),
);
