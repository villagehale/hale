import { type Database, schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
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

export async function stopHandle(database: Database, handleHash: string, now: Date): Promise<void> {
  const stopped = { state: 'stopped' as const, stoppedAt: now, owedProviderId: null };
  await database
    .insert(links)
    .values({ handleHash, lastInboundAt: now, ...stopped })
    .onConflictDoUpdate({
      target: links.handleHash,
      set: { ...stopped, owedClaimedAt: null, askSentAt: null },
    });
}

/** A handle that said stop asked to start again. The next reply asks for the number anew. */
export async function reopenHandle(
  database: Database,
  handleHash: string,
  now: Date,
): Promise<boolean> {
  const reopened = await database
    .update(links)
    .set({ state: 'pending', stoppedAt: null, lastInboundAt: now })
    .where(and(eq(links.handleHash, handleHash), eq(links.state, 'stopped')))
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
