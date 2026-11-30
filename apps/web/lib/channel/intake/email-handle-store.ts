import { type Database, schema } from '@hale/db';
import { and, eq, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { linqHandleBlindIndex } from '~/lib/crypto/blind-index';

/**
 * VIL-777 · the one row Hale keeps for an Apple ID email that texted it 1:1
 * (`linq_handle_links`). Every read and write of it is by the handle's blind index; the
 * address, a number typed in the thread and the words never reach a statement here.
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

/**
 * Hale holds this chat already: some row of the ledger is in it, of any family, either way.
 * A text in it is not a parent's first, and the thread may be anyone's.
 */
export async function chatIsOnRecord(database: Database, chatId: string): Promise<boolean> {
  const messages = schema.channelMessages;
  const [row] = await database
    .select({ id: messages.id })
    .from(messages)
    .where(eq(messages.providerChatId, chatId))
    .limit(1);
  return row !== undefined;
}

export interface HandleStop {
  id: string;
  /** `pending`: a start sent after this stop has been heard. */
  state: (typeof links.$inferSelect)['state'];
  /** The confirmation is this text's to send: it is the one that stopped the row. */
  owed: boolean;
}

/** A stop, unless a start sent after it has been heard. The text that takes the row from
 * not stopped to stopped owes the one confirmation (none with a null `providerId`). */
export async function stopHandle(
  database: Database,
  input: { handleHash: string; providerId: string | null; saidAt: Date; now: Date },
): Promise<HandleStop> {
  const { handleHash, providerId, saidAt, now } = input;
  const stopped = { state: 'stopped' as const, stateSaidAt: saidAt, owedClaimedAt: null };
  await database
    .insert(links)
    .values({ handleHash, lastInboundAt: now, owedProviderId: providerId, ...stopped })
    .onConflictDoUpdate({
      target: links.handleHash,
      set: {
        ...stopped,
        owedProviderId: sql`case when ${links.state} = 'stopped' then ${links.owedProviderId} else ${providerId}::text end`,
        askSentAt: null,
      },
      setWhere: or(isNull(links.stateSaidAt), lte(links.stateSaidAt, saidAt)),
    });
  const [row] = await database
    .select({ id: links.id, state: links.state, owedProviderId: links.owedProviderId })
    .from(links)
    .where(eq(links.handleHash, handleHash));
  if (!row) throw new Error('linq_handle_links has no row for a recorded stop');
  const owed = row.state === 'stopped' && providerId !== null && row.owedProviderId === providerId;
  return { id: row.id, state: row.state, owed };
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
    .set({
      state: 'pending',
      stateSaidAt: saidAt,
      lastInboundAt: now,
      owedProviderId: null,
      owedClaimedAt: null,
    })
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
    const ask = row.state === 'pending' && owed && free;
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

/** This text owes nothing more: its ask did not go out, so the next reply may ask, or its
 * stop has had the one confirmation it will get. */
export async function releaseOwed(
  database: Database,
  input: { handleHash: string; providerId: string },
): Promise<void> {
  await database
    .update(links)
    .set({ owedProviderId: null, owedClaimedAt: null })
    .where(and(eq(links.handleHash, input.handleHash), eq(links.owedProviderId, input.providerId)));
}
