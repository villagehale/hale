import { type Database, schema } from '@hale/db';
import { and, eq, isNull, lt, lte, ne, or } from 'drizzle-orm';
import { linqHandleBlindIndex } from '~/lib/crypto/blind-index';

/**
 * VIL-777 · the one row Hale keeps for an Apple ID email that texted it 1:1
 * (`linq_handle_links`). Every read and write is by the handle's blind index; the address,
 * a number typed in the thread and the words never reach a statement here.
 */

const links = schema.linqHandleLinks;

/** Until this long after the last ask, a later reply does not have to ask again. */
export const ASK_AGAIN_MS = 24 * 60 * 60 * 1000;

/** One Apple ID is one row however Linq spelled it. */
export function emailHandleHash(handle: string): string {
  return linqHandleBlindIndex(handle.trim().toLowerCase());
}

export async function handleIsStopped(database: Database, handleHash: string): Promise<boolean> {
  const rows = await database
    .select({ state: links.state })
    .from(links)
    .where(eq(links.handleHash, handleHash));
  return rows[0]?.state === 'stopped';
}

/** A stop, unless a start sent after it has been heard. */
export async function stopHandle(
  database: Database,
  input: { handleHash: string; saidAt: Date; now: Date },
): Promise<void> {
  const { handleHash, saidAt, now } = input;
  const stopped = { state: 'stopped' as const, stateSaidAt: saidAt, owedProviderId: null };
  await database
    .insert(links)
    .values({ handleHash, lastInboundAt: now, ...stopped })
    .onConflictDoUpdate({
      target: links.handleHash,
      set: { ...stopped, owedClaimedAt: null, askSentAt: null },
      setWhere: or(isNull(links.stateSaidAt), lte(links.stateSaidAt, saidAt)),
    });
}

/**
 * A handle that said stop asked to start again. The next reply asks for the number anew.
 * Only a start sent after that stop: a redelivered older one undoes nothing.
 */
export async function reopenHandle(
  database: Database,
  input: { handleHash: string; saidAt: Date; now: Date },
): Promise<boolean> {
  const { handleHash, saidAt, now } = input;
  const reopened = await database
    .update(links)
    .set({ state: 'pending', stateSaidAt: saidAt, lastInboundAt: now })
    .where(
      and(
        eq(links.handleHash, handleHash),
        eq(links.state, 'stopped'),
        lt(links.stateSaidAt, saidAt),
      ),
    )
    .returning({ id: links.id });
  return reopened.length > 0;
}

/** A parent whose 1:1 this chat is, by the rows Hale already holds for it. */
export interface ChatPhone {
  userId: string;
  familyId: string;
  phoneE164Encrypted: string;
  verifiedAt: Date | null;
  revokedAt: Date | null;
}

/**
 * The phones of whoever Hale already talks to in this chat. Linq gives one person's 1:1
 * one chat id whether they write from their phone or their Apple ID email, so this is the
 * thread a stop or a consent on that phone is about. It decides nothing but that: no
 * reply here may say whose chat it is.
 */
export function phonesOfChat(database: Database, chatId: string): Promise<ChatPhone[]> {
  const messages = schema.channelMessages;
  const channels = schema.parentChannels;
  return database
    .selectDistinct({
      userId: channels.userId,
      familyId: channels.familyId,
      phoneE164Encrypted: channels.phoneE164Encrypted,
      verifiedAt: channels.verifiedAt,
      revokedAt: channels.revokedAt,
    })
    .from(messages)
    .innerJoin(channels, and(eq(channels.userId, messages.parentUserId), eq(channels.kind, 'sms')))
    .where(
      and(
        eq(messages.providerChatId, chatId),
        or(isNull(messages.inGroup), ne(messages.inGroup, true)),
      ),
    );
}

/** The phone this chat belongs to said stop, and no one in it has consented since. */
export function chatIsStopped(phones: readonly ChatPhone[]): boolean {
  return phones.length > 0 && phones.every(({ revokedAt }) => revokedAt !== null);
}

export interface HandlePlan {
  /** This text's reply is the one that asks. */
  ask: boolean;
  /** No reply has asked before. */
  first: boolean;
}

/**
 * Plan one text's reply. One statement takes the row's lock, so of two texts at once only
 * one is given the ask. A turn that died holding it is as old as its claim, so whoever
 * takes that claim over may take the ask too and is planned the same reply.
 */
export async function planHandleReply(
  database: Database,
  input: { handleHash: string; providerId: string; now: Date; staleBefore: Date },
): Promise<HandlePlan> {
  const { handleHash, providerId, now, staleBefore } = input;
  return database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    const [row] = await tx
      .insert(links)
      .values({ handleHash, lastInboundAt: now })
      .onConflictDoUpdate({ target: links.handleHash, set: { lastInboundAt: now } })
      .returning();
    if (!row) throw new Error('linq_handle_links upsert returned no row');
    const free = row.owedClaimedAt === null || row.owedClaimedAt < staleBefore;
    const owed = row.askSentAt === null || row.askSentAt.getTime() < now.getTime() - ASK_AGAIN_MS;
    const ask = owed && free;
    if (ask) {
      await tx
        .update(links)
        .set({ owedProviderId: providerId, owedClaimedAt: now })
        .where(eq(links.handleHash, handleHash));
    }
    return { ask, first: row.askSentAt === null };
  });
}

/** Linq took the reply that asked. */
export async function settleAsk(
  database: Database,
  input: { handleHash: string; providerId: string; now: Date },
): Promise<void> {
  await database
    .update(links)
    .set({ askSentAt: input.now, owedProviderId: null, owedClaimedAt: null })
    .where(and(eq(links.handleHash, input.handleHash), eq(links.owedProviderId, input.providerId)));
}

/** The reply that would have asked did not go out, so the next one may. */
export async function releaseAsk(
  database: Database,
  input: { handleHash: string; providerId: string },
): Promise<void> {
  await database
    .update(links)
    .set({ owedProviderId: null, owedClaimedAt: null })
    .where(and(eq(links.handleHash, input.handleHash), eq(links.owedProviderId, input.providerId)));
}
