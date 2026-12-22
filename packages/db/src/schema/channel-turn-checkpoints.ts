import { pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { families } from './families.js';

/**
 * Finished steps of one inbound turn, so a timed-out retry can reuse them
 * instead of running the find, the search, or the context read again.
 *
 * The payload is family data (tool results, transcript, context) and is stored
 * encrypted (rule #1). The step key names the step, never the parent's words.
 * One row per inbound message and step. Family erasure cascades.
 */
export const channelTurnCheckpoints = pgTable(
  'channel_turn_checkpoints',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    familyId: uuid('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    /** The inbound `channel_messages` row this turn is answering. */
    channelMessageId: uuid('channel_message_id').notNull(),
    /** `tool:<name>:<input hash>` or `context:<loader>`. */
    stepKey: text('step_key').notNull(),
    /** AES-256-GCM blob of the JSON result. */
    payloadCiphertext: text('payload_ciphertext').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    messageStepUniq: uniqueIndex('channel_turn_checkpoints_message_step_uniq').on(
      table.channelMessageId,
      table.stepKey,
    ),
  }),
);

export type ChannelTurnCheckpoint = typeof channelTurnCheckpoints.$inferSelect;
export type NewChannelTurnCheckpoint = typeof channelTurnCheckpoints.$inferInsert;
