import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { families } from './families.js';

/**
 * One row per Gmail sweep envelope outcome. Ids and the named alert/booking/going
 * result only: never a subject, sender, snippet, or body (rule #1). `item_key` is
 * the Gmail message id already stored on email-alert holds. Append-only. A later
 * SELECT can read `unclear` and `classifier_failed` after the 12-hour logs expire.
 */
export const emailAlertSweepOutcomes = pgTable(
  'email_alert_sweep_outcomes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    familyId: uuid('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    integrationId: uuid('integration_id').notNull(),
    itemKey: text('item_key').notNull(),
    pass: text('pass').$type<'incremental' | 'backfill'>().notNull(),
    alert: text('alert').notNull(),
    booking: text('booking'),
    going: text('going'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
  },
  (table) => ({
    passCheck: check(
      'email_alert_sweep_outcomes_pass_chk',
      sql`${table.pass} IN ('incremental', 'backfill')`,
    ),
    familyRecordedIdx: index('email_alert_sweep_outcomes_family_recorded_idx').on(
      table.familyId,
      table.recordedAt,
    ),
  }),
);

export type EmailAlertSweepOutcome = typeof emailAlertSweepOutcomes.$inferSelect;
export type NewEmailAlertSweepOutcome = typeof emailAlertSweepOutcomes.$inferInsert;
