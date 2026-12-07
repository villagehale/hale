import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * A previous opt-out reading of the same words. The key is a hash of the text, the
 * language, and the region. The words themselves are not stored. A later text with
 * the same hash is one primary-key read instead of another model call.
 */
export const optOutTextReadings = pgTable('opt_out_text_readings', {
  textHash: text('text_hash').primaryKey(),
  intent: text('intent').notNull(),
  language: text('language'),
  situation: text('situation'),
  who: text('who'),
  /** Stop/start confirmation, encrypted. Null when the reading has nothing to send. */
  confirmationEncrypted: text('confirmation_encrypted'),
  readAt: timestamp('read_at', { withTimezone: true }).defaultNow().notNull(),
});

export type OptOutTextReading = typeof optOutTextReadings.$inferSelect;
