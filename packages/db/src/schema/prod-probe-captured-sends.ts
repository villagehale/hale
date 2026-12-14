import { index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * What the production probe door recorded instead of sending.
 *
 * Written only for the fictional +1 437-555 range. A real number is refused
 * before the insert. Production replies, proactive alerts, and digests to a
 * probe number land here and nowhere else: a failed write must not fall
 * through to Linq or any other provider.
 */
export const prodProbeCapturedSends = pgTable(
  'prod_probe_captured_sends',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    toE164: text('to_e164').notNull(),
    body: text('body').notNull(),
    mediaUrls: jsonb('media_urls').$type<string[]>(),
    decorations:
      jsonb('decorations').$type<
        { range: readonly [number, number]; style?: string; animation?: string }[]
      >(),
    providerMessageId: text('provider_message_id').notNull(),
    capturedAt: timestamp('captured_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    toIdx: index('prod_probe_captured_sends_to_idx').on(t.toE164, t.capturedAt),
  }),
);

export type ProdProbeCapturedSendRow = typeof prodProbeCapturedSends.$inferSelect;
