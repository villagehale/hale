import { sql } from 'drizzle-orm';
import { index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

/**
 * VIL-945 — one Linq delivery, stored so the webhook can ack before the turn.
 *
 * Linq gives the door 10 seconds (LINQ_WEBHOOK_TIMEOUT_MS). A first text's model
 * turn takes longer than that, and a retry of the same `event_id` must not
 * answer twice. The insert is the claim: the first delivery to land the id
 * owns the turn, and every later one reads the row and does not start another.
 *
 * The body is the parent's message. It is encrypted, and cleared when the turn
 * finishes. `sender_phone_hash` is the phone blind index, never the number.
 * `event_id` and `provider_message_id` are opaque provider handles. There is
 * no family yet, so this row is not an audit_log row. Rule #1.
 */
export const linqInboundEvents = pgTable(
  'linq_inbound_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Linq's event id. The dedupe key for a retried webhook. */
    eventId: text('event_id').notNull(),
    /** The inbound message id, when the event is a text. Opaque. */
    providerMessageId: text('provider_message_id'),
    /** HMAC blind index of the sender, when the handle is a phone. */
    senderPhoneHash: text('sender_phone_hash'),
    /** Encrypted raw webhook JSON. Nulled once the turn has finished. */
    bodyEncrypted: text('body_encrypted'),
    /** Set once `channel.message.received` has accepted the job. */
    enqueuedAt: timestamp('enqueued_at', { withTimezone: true }),
    /** Refreshed each time the drain starts the turn. */
    attemptedAt: timestamp('attempted_at', { withTimezone: true }),
    /** Set when the turn finished, or when its retries were exhausted. */
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    eventIdIdx: uniqueIndex('linq_inbound_events_event_id_unique').on(table.eventId),
    providerMsgIdx: index('linq_inbound_events_provider_msg_idx').on(table.providerMessageId),
    unqueuedIdx: index('linq_inbound_events_unqueued_idx')
      .on(table.createdAt)
      .where(sql`${table.enqueuedAt} IS NULL`),
  }),
);

export type LinqInboundEvent = typeof linqInboundEvents.$inferSelect;
export type NewLinqInboundEvent = typeof linqInboundEvents.$inferInsert;
