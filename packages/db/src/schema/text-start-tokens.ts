import { index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { smsIntakeSessions } from './sms-intake-sessions.js';

/**
 * VIL-918 · one opaque token per click on a text-start link.
 *
 * The browser visit and the phone's first text are different people until this
 * row joins them. The raw token rides in the composer body and is never stored:
 * `token_hash` is its SHA-256, the same rule as a join invite. `distinct_id` is
 * a shape-checked PostHog id, not an email and not a phone. `phone_hash` is the
 * blind index, written only once the first hello has gone out.
 *
 * No family exists at mint time, and `audit_log.family_id` is required, so this
 * row is the record. Erasure deletes it with the intake session it resolved to.
 * A token that never resolved holds only the distinct id until `expires_at`.
 */
export const textStartTokens = pgTable(
  'text_start_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** SHA-256 hex of the lowercase `t_` token. Never the token itself. */
    tokenHash: text('token_hash').notNull(),
    /** PostHog distinct id from the browser that minted the token. */
    distinctId: text('distinct_id').notNull(),
    /** The `?s=` code on the click, when it had source shape. Not a venue claim. */
    sourceCode: text('source_code'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** Set when the first hello that carried this token actually went out. */
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    /** The intake session of that hello. Set null if the session row is removed. */
    sessionId: uuid('session_id').references(() => smsIntakeSessions.id, {
      onDelete: 'set null',
    }),
    /** Blind index of the number that texted. Null until the hello goes out. */
    phoneHash: text('phone_hash'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tokenHashUnique: uniqueIndex('text_start_tokens_token_hash_unique').on(table.tokenHash),
    sessionIdx: index('text_start_tokens_session_idx').on(table.sessionId),
  }),
);

export type TextStartToken = typeof textStartTokens.$inferSelect;
export type NewTextStartToken = typeof textStartTokens.$inferInsert;
