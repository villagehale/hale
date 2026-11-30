import { type Database, schema } from '@hale/db';
import { and, eq, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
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

/** A stop, unless a start sent after it has been heard. A stop of a handle already stopped
 * leaves the confirmation of the first as it is, sent or being written. */
export async function stopHandle(
  database: Database,
  input: { handleHash: string; saidAt: Date; now: Date },
): Promise<void> {
  const { handleHash, saidAt, now } = input;
  const stopped = { state: 'stopped' as const, stateSaidAt: saidAt };
  await database
    .insert(links)
    .values({ handleHash, lastInboundAt: now, ...stopped })
    .onConflictDoUpdate({
      target: links.handleHash,
      set: {
        ...stopped,
        owedProviderId: sql`case when ${links.state} = 'stopped' then ${links.owedProviderId} end`,
        owedClaimedAt: sql`case when ${links.state} = 'stopped' then ${links.owedClaimedAt} end`,
        askSentAt: null,
      },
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
    .set({
      state: 'pending',
      stateSaidAt: saidAt,
      lastInboundAt: now,
      owedProviderId: null,
      owedClaimedAt: null,
      stopConfirmedAt: null,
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

/**
 * Claim this stop's confirmation: nobody else is writing one, and none was sent since the
 * last thing it would report (`changedAt`, when a phone of this chat last stopped).
 */
export async function claimStopConfirmation(
  database: Database,
  input: {
    handleHash: string;
    providerId: string;
    now: Date;
    staleBefore: Date;
    changedAt: Date | null;
  },
): Promise<boolean> {
  const { handleHash, providerId, now, staleBefore, changedAt } = input;
  const claimed = await database
    .update(links)
    .set({ owedProviderId: providerId, owedClaimedAt: now })
    .where(
      and(
        eq(links.handleHash, handleHash),
        eq(links.state, 'stopped'),
        or(isNull(links.owedClaimedAt), lt(links.owedClaimedAt, staleBefore)),
        or(
          isNull(links.stopConfirmedAt),
          changedAt ? lt(links.stopConfirmedAt, changedAt) : undefined,
        ),
      ),
    )
    .returning({ id: links.id });
  return claimed.length > 0;
}

/** Linq took the confirmation. */
export async function settleStopConfirmation(
  database: Database,
  input: { handleHash: string; providerId: string; now: Date },
): Promise<void> {
  await database
    .update(links)
    .set({ stopConfirmedAt: input.now, owedProviderId: null, owedClaimedAt: null })
    .where(and(eq(links.handleHash, input.handleHash), eq(links.owedProviderId, input.providerId)));
}

/** A number of a parent this chat is bound to. */
export interface ChatPhone {
  userId: string;
  familyId: string;
  phoneE164Encrypted: string;
  phoneE164Hash: string;
  verifiedAt: Date | null;
  revokedAt: Date | null;
  /** The number the chat was held with, and not another of the same parent. */
  held: boolean;
  /** Its parent has a seat in that family today, so the family may keep a record of it. */
  seated: boolean;
}

/**
 * The numbers of the parent whose 1:1 this chat is. A chat is a parent's only where a text
 * from their own verified phone was taken in it as a 1:1 text.
 *
 * Every writer of an inbound iMessage `reply` row that says `in_group = false` takes its
 * parent from the sender's number, through that parent's one live channel
 * (email-handle-phone.guard.test.ts lists them). That lookup happened between the text's
 * `sent_at` and the row's `created_at`, so the one channel live for all of that time is the
 * number that wrote. A row Hale sent, a row of an unknown chat and a row an onboarding
 * session wrote prove nothing. Anyone holding the number now is read too, and only so that
 * a chat a new holder may have is not taken for a stopped one.
 *
 * It decides what a stop reaches. No reply may say whose chat it is.
 */
export function phonesOfChat(database: Database, chatId: string): Promise<ChatPhone[]> {
  const messages = schema.channelMessages;
  const channels = schema.parentChannels;
  const members = schema.familyMembers;
  const wrote = alias(channels, 'wrote');
  return database
    .selectDistinct({
      userId: channels.userId,
      familyId: channels.familyId,
      phoneE164Encrypted: channels.phoneE164Encrypted,
      phoneE164Hash: channels.phoneE164Hash,
      verifiedAt: channels.verifiedAt,
      revokedAt: channels.revokedAt,
      held: sql<boolean>`${channels.userId} = ${wrote.userId} and ${channels.phoneE164Hash} = ${wrote.phoneE164Hash}`,
      seated: sql<boolean>`${members.userId} is not null`,
    })
    .from(messages)
    .innerJoin(
      wrote,
      and(
        eq(wrote.userId, messages.parentUserId),
        eq(wrote.kind, 'sms'),
        lte(wrote.verifiedAt, messages.sentAt),
        or(isNull(wrote.revokedAt), lt(messages.createdAt, wrote.revokedAt)),
      ),
    )
    .innerJoin(
      channels,
      and(
        eq(channels.kind, 'sms'),
        or(eq(channels.userId, wrote.userId), eq(channels.phoneE164Hash, wrote.phoneE164Hash)),
      ),
    )
    .leftJoin(
      members,
      and(eq(members.userId, channels.userId), eq(members.familyId, channels.familyId)),
    )
    .where(
      and(
        eq(messages.providerChatId, chatId),
        eq(messages.direction, 'in'),
        eq(messages.channel, 'imessage'),
        eq(messages.category, 'reply'),
        eq(messages.inGroup, false),
      ),
    );
}

/** The parent this chat belongs to said stop, and has no live number anywhere. */
export function chatIsStopped(phones: readonly ChatPhone[]): boolean {
  return phones.length > 0 && phones.every(({ revokedAt }) => revokedAt !== null);
}

/** When a number this chat was held with was last given up. Null: never. */
export function heldLastStoppedAt(phones: readonly ChatPhone[]): Date | null {
  const times = phones.flatMap(({ held, revokedAt }) => (held && revokedAt ? [+revokedAt] : []));
  return times.length > 0 ? new Date(Math.max(...times)) : null;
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
