import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { families } from './families.js';

/**
 * One row per Gmail sweep envelope outcome. Ids and the named alert/booking/going
 * result only: never a subject, sender, snippet, or body (rule #1). `item_key` is
 * the Gmail message id already stored on email-alert holds. Append-only. A later
 * SELECT can read `unclear` and `classifier_failed` after the 12-hour logs expire.
 * `unclear_step` is `extraction` or `notice_writer` when the alert is `unclear`.
 * `stopped_step` names the pipeline step that ended an envelope with no alert.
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
    unclearStep: text('unclear_step').$type<'extraction' | 'notice_writer'>(),
    stoppedStep: text('stopped_step').$type<
      | 'family_screen'
      | 'extraction'
      | 'notice_writer'
      | 'calendar'
      | 'appointment'
      | 'schedule'
      | 'outbound_gate'
      | 'send'
      | 'dedupe'
      | 'mailbox'
      | 'lane'
      | 'hold'
      | 'alert_pass'
    >(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
  },
  (table) => ({
    passCheck: check(
      'email_alert_sweep_outcomes_pass_chk',
      sql`${table.pass} IN ('incremental', 'backfill')`,
    ),
    unclearStepCheck: check(
      'email_alert_sweep_outcomes_unclear_step_chk',
      sql`${table.unclearStep} IS NULL OR ${table.unclearStep} IN ('extraction', 'notice_writer')`,
    ),
    stoppedStepCheck: check(
      'email_alert_sweep_outcomes_stopped_step_chk',
      sql`${table.stoppedStep} IS NULL OR ${table.stoppedStep} IN ('family_screen', 'extraction', 'notice_writer', 'calendar', 'appointment', 'schedule', 'outbound_gate', 'send', 'dedupe', 'mailbox', 'lane', 'hold', 'alert_pass')`,
    ),
    familyRecordedIdx: index('email_alert_sweep_outcomes_family_recorded_idx').on(
      table.familyId,
      table.recordedAt,
    ),
  }),
);

export type EmailAlertSweepOutcome = typeof emailAlertSweepOutcomes.$inferSelect;
export type NewEmailAlertSweepOutcome = typeof emailAlertSweepOutcomes.$inferInsert;
