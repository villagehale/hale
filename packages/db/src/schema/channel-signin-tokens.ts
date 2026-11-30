import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { families } from './families.js';
import { users } from './users.js';

/**
 * Single-use, expiring sign-in tokens for accounts that arrived by PHONE — the
 * retired magic-link lifecycle, keyed on `user_id` instead of `email`.
 *
 * WHY NOT the retired magic_link_tokens table (dropped in 0163). That table keyed
 * off an email address because a magic link doubled as sign-up, and redemption
 * find-or-created a credential. An SMS-onboarded parent has `email` NULL and
 * `external_auth_id = 'sms:<blind index>'` (channel/intake/provision.ts), so an
 * email token cannot reach them — and redeeming one would find-or-create a
 * SECOND, empty account beside the family the number already owns. This table's
 * whole design is that redemption resolves the identity the account ALREADY has
 * and can create nothing.
 *
 * WHY ONLY THE HASH (rule #1). The token grants a signed-in session — account
 * takeover if leaked — so only its SHA-256 digest is stored, exactly as the
 * retired magic-link rows and the join-invite rows do: a DB read can never
 * reconstruct a usable link. The raw token exists only in the SMS that carried it.
 *
 * SINGLE USE, FIFTEEN MINUTES. `consumed_at` burns it via an atomic conditional
 * UPDATE; `expires_at` bounds the window; a fresh mint invalidates the user's prior
 * unconsumed tokens (the retired magic-link convention, not the join link's — a
 * stale sign-in link is pure risk and nobody has forwarded it anywhere).
 */
export const channelSigninTokens = pgTable(
  'channel_signin_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The family the link was minted for. Null only on a link older than the column. */
    familyId: uuid('family_id').references(() => families.id, { onDelete: 'cascade' }),
    /** SHA-256 (hex) of the raw token. Never the token itself. */
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** Set when consent succeeds, or when a newer ask replaces the link. Not set
     * on the Redeem click: closing Google's screen must leave the URL usable. */
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    /** Set when the code texted to the parent's own number is typed for this link, with
     * CONNECT_LINK_FAMILY_ENABLED on. Google's consent does not start without it. */
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    /** Google's answer, encrypted and never exchanged, while it waits for this parent's own
     * word in their 1:1 thread (integrations/held-connect.ts). Null once settled. */
    heldCodeEncrypted: text('held_code_encrypted'),
    heldProvider: text('held_provider').$type<'gmail' | 'gcal' | 'google'>(),
    heldAt: timestamp('held_at', { withTimezone: true }),
    /** The text that asked, by its channel_messages id, and its words, encrypted: a reply is
     * read against exactly that question. No foreign key: the row outlives its message. */
    heldAskId: uuid('held_ask_id'),
    heldAskEncrypted: text('held_ask_encrypted'),
    /** The provider's id of the first text this parent sent since it waited: the only one
     * that may answer it (integrations/held-reply.ts). */
    heldReplyId: text('held_reply_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userIdx: index('channel_signin_tokens_user_idx').on(table.userId),
    familyIdx: index('channel_signin_tokens_family_idx').on(table.familyId),
  }),
);

export type ChannelSigninToken = typeof channelSigninTokens.$inferSelect;
export type NewChannelSigninToken = typeof channelSigninTokens.$inferInsert;
