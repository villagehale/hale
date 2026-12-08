import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { families } from './families.js';
import { kidRelevanceVerdicts } from './kid-relevance-verdicts.js';

/**
 * One row per hybrid first-pass decision (flag on). Ids, the label, the model and
 * the confidence only: never a title, a place, a sender or a body (rule #1).
 * `item_key` is the connector id already stored on `kid_relevance_verdicts`.
 * Append-only. A daily review reads the newest rows.
 */
export const kidRelevanceFirstPassDecisions = pgTable(
  'kid_relevance_first_pass_decisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    familyId: uuid('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    verdictId: uuid('verdict_id').references(() => kidRelevanceVerdicts.id, {
      onDelete: 'set null',
    }),
    source: text('source').$type<'google_calendar' | 'gmail' | 'group'>().notNull(),
    itemKey: text('item_key').notNull(),
    label: text('label').$type<'kid' | 'adult' | 'unsure'>().notNull(),
    model: text('model').notNull(),
    confidenceMillis: integer('confidence_millis').notNull(),
    escalated: boolean('escalated').notNull(),
    latencyMs: integer('latency_ms').notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true }).notNull(),
  },
  (table) => ({
    sourceCheck: check(
      'kid_relevance_first_pass_decisions_source_chk',
      sql`${table.source} IN ('google_calendar', 'gmail', 'group')`,
    ),
    labelCheck: check(
      'kid_relevance_first_pass_decisions_label_chk',
      sql`${table.label} IN ('kid', 'adult', 'unsure')`,
    ),
    confidenceCheck: check(
      'kid_relevance_first_pass_decisions_confidence_chk',
      sql`${table.confidenceMillis} BETWEEN 0 AND 1000`,
    ),
    latencyCheck: check(
      'kid_relevance_first_pass_decisions_latency_chk',
      sql`${table.latencyMs} >= 0`,
    ),
    decidedIdx: index('kid_relevance_first_pass_decisions_decided_idx').on(table.decidedAt),
  }),
);

export type KidRelevanceFirstPassDecision = typeof kidRelevanceFirstPassDecisions.$inferSelect;
export type NewKidRelevanceFirstPassDecision = typeof kidRelevanceFirstPassDecisions.$inferInsert;
