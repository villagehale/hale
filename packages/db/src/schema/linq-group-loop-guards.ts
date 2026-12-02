import { integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * VIL-728 · the group loop guard's state, one row per Linq group chat while a run is open.
 *
 * A run opens at the first group message from someone not seated in that chat after the
 * last message from someone who is. Hale's replies to unseated senders since then are
 * counted on the row (`hale_replies`, VIL-767); at the cap the chat goes quiet
 * (`quiet_since`) and Hale answers no unseated sender there until a seated person speaks,
 * which deletes the row. So a row exists only while such a run is open.
 *
 * No phone number, no name, no message text and no family id (rule #1): the chat id, a count
 * and the clocks are the whole row. Read and written only by `apps/web/lib/channel/linq/group-loop-guard.ts`.
 */
export const linqGroupLoopGuards = pgTable('linq_group_loop_guards', {
  chatId: text('chat_id').primaryKey(),
  /** The first unseated-sender message since the last seated person spoke. */
  runStartedAt: timestamp('run_started_at', { withTimezone: true }).notNull(),
  /** When the guard tripped. Null while Hale may still answer in this run. */
  quietSince: timestamp('quiet_since', { withTimezone: true }),
  /** Hale's replies to unseated senders in this run. No time window, and no reminders. */
  haleReplies: integer('hale_replies').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type LinqGroupLoopGuard = typeof linqGroupLoopGuards.$inferSelect;
export type NewLinqGroupLoopGuard = typeof linqGroupLoopGuards.$inferInsert;
