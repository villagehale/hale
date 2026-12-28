import { jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

/**
 * Which provider served each onboarding turn, after routing and failover.
 *
 * Pre-family intake has no `agent_runs` row (that table requires a family). This
 * table is the same proof a SELECT can read for coach turns: Gemini versus
 * Bedrock. Family-agnostic ops data: a provider message id is an opaque handle,
 * and the row holds no phone, name, or reply text. Rule #1.
 */
export const smsIntakeTurnServes = pgTable(
  'sms_intake_turn_serves',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The inbound provider message id. One serve record per text. */
    providerMessageId: text('provider_message_id').notNull(),
    /** Provider that served the last model call on this turn. */
    servedProvider: text('served_provider').notNull(),
    /** Model id that served the last call. Pair with served_provider. */
    servedModel: text('served_model').notNull(),
    /** Every served call on the turn, in order. Failover entries also carry the Gemini miss. */
    servedCalls: jsonb('served_calls').$type<
      | {
          provider: string;
          model: string;
          latencyMs?: number;
          outcome?: 'ok' | 'failed' | 'failover';
          httpStatus?: number | null;
          errorKind?: string | null;
          timeoutReason?: string | null;
          geminiRetry?: boolean;
        }[]
      | null
    >(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    providerMsgIdx: uniqueIndex('sms_intake_turn_serves_provider_msg_uniq').on(
      table.providerMessageId,
    ),
  }),
);

export type SmsIntakeTurnServe = typeof smsIntakeTurnServes.$inferSelect;
export type NewSmsIntakeTurnServe = typeof smsIntakeTurnServes.$inferInsert;
