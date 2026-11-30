import { type Database, schema } from '@hale/db';
import { and, eq, exists, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { CONSENT_SETTLED } from '~/lib/auth/channel-signin';
import { connectLinkFamilyEnabled } from '~/lib/auth/connect-link-family';
import { normalizePhoneE164 } from '~/lib/channels/phone';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { db } from '~/lib/db';

/**
 * VIL-758. A waiting Google consent gets one reply: the first text its parent sends Hale
 * outside a group once it waits, whatever that text says. Only that text can be the yes
 * (held-connect.ts), so a later one, which may answer something Hale said in between,
 * cannot be, and no row about what Hale said has to exist for that to hold.
 *
 * Hale also speaks unasked. So its one door to Linq ends what waits for a parent before it
 * sends them anything else (outbound-transport.ts): while a consent waits, the question is the
 * last thing Hale said.
 */

/** On the question's own send (held-connect.ts) and no other: the one send that ends nothing. */
export const HELD_QUESTION = Symbol('held question');
export type HeldQuestion = typeof HELD_QUESTION;

const tokens = schema.channelSigninTokens;

function parentsAt(database: Database, phone: string) {
  return database
    .select({ userId: schema.parentChannels.userId })
    .from(schema.parentChannels)
    .where(eq(schema.parentChannels.phoneE164Hash, phoneBlindIndex(phone)));
}

/** Runs before anything answers the text. The same text delivered again takes nothing more. */
export async function takeHeldReply(
  database: Database,
  text: { from: string; providerId: string },
): Promise<void> {
  const phone = connectLinkFamilyEnabled() ? normalizePhoneE164(text.from) : null;
  if (!phone) return;
  await database
    .update(tokens)
    .set({ heldReplyId: text.providerId })
    .where(
      and(
        isNotNull(tokens.heldCodeEncrypted),
        isNull(tokens.heldReplyId),
        inArray(tokens.userId, parentsAt(database, phone)),
      ),
    );
}

/** Whether nothing waits for them any more. Never throws. */
export async function endHeldConsentsAt(address: {
  chatId?: string | null;
  to?: string;
  heldQuestion?: HeldQuestion;
}): Promise<boolean> {
  if (!connectLinkFamilyEnabled() || address.heldQuestion === HELD_QUESTION) return true;
  try {
    const database = db();
    const phone = address.to ? normalizePhoneE164(address.to) : null;
    const messages = schema.channelMessages;
    const theirs = address.chatId
      ? exists(
          database
            .select({ id: messages.id })
            .from(messages)
            .where(
              and(
                eq(messages.parentUserId, tokens.userId),
                eq(messages.providerChatId, address.chatId),
                or(eq(messages.inGroup, false), eq(messages.id, tokens.heldAskId)),
              ),
            ),
        )
      : phone
        ? inArray(tokens.userId, parentsAt(database, phone))
        : null;
    if (!theirs) return true;
    const ended = await database
      .update(tokens)
      .set(CONSENT_SETTLED)
      .where(and(isNotNull(tokens.heldCodeEncrypted), theirs))
      .returning({ id: tokens.id });
    if (ended.length > 0) {
      console.info(
        { ended: ended.map((row) => row.id) },
        'connector consent: ended - Hale sends that parent something else',
      );
    }
    return true;
  } catch (err) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'connector consent: could not be ended before another text - still held',
    );
    return false;
  }
}
