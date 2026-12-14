import { type Database, schema } from '@hale/db';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { type InboundMediaPart, inboundMediaFromStored } from '~/lib/channel/inbound-media';
import type { ChannelMessageReceivedJob } from '~/lib/channel/inbound-route';
import { urlOnlyBubble } from '~/lib/channel/intake/url-only';
import { resolveNoteConversation } from '~/lib/coach/conversation';
import { channelSmsNoteKey } from '~/lib/coach/note-key';
import { decryptString } from '~/lib/crypto/string-cipher';
import { withoutLiveViewLinks } from '~/lib/signup/browser-use/live-view';
import type { BurstReading, InboundBurstReader } from './burst-reader';
import { DeadlineError, withTimeout } from './deadline';
import type { InboundContext } from './route';
import {
  TURN_ANSWERED_ACTION,
  TURN_DEFERRED_ACTION,
  TURN_FAILED_ACTION,
  TURN_FOLDED_ACTION,
  TURN_LEDGER_LOOKBACK_MS,
  TURN_LEDGER_TARGET,
} from './turn-ledger';

/**
 * BACK-TO-BACK TEXTS ARE ONE TURN (phase 1: settle, read, fold).
 *
 * A parent who types "$600 budget for a fall program", then "$900", gets one answer
 * threaded under the $900, not a $600 answer followed by a correction. Two unrelated asks
 * still get two answers, each under its own text. Nothing is dropped: a text is either
 * read into this turn or left for its own job, which runs next under the same per-parent
 * key.
 *
 * Everything happens at the top of the FIRST attempt of the turn that holds the parent's
 * key, before any gate reads a word. The merged words then go through every gate — the
 * opt-out reader, the smoke alarm, the resolver, the handlers, the flood limiter (counted
 * once), the off-domain screen and the coach — so a STOP or a crisis inside a burst
 * cannot skip one. Folding a text into a turn that is already RUNNING is phase 2: by then
 * those gates have run on the old words and the drafts are written.
 *
 *   SETTLE. Poll this text plus every newer, untouched text from the same parent in the
 *   same 1:1 chat until the newest is {@link BURST_QUIET_MS} old, or
 *   {@link BURST_MAX_HOLD_MS} has passed. A lone text whose Linq delivery has a sibling
 *   still in intake (another `linq_inbound_events` row for the same sender, with no
 *   `channel_messages` row yet) writes that row from the stored webhook only when the
 *   bubble is one link. A link is not a stop. Anything else stays unread until intake's
 *   own opt-out read writes the row, or writes nothing because it was a stop. A sibling
 *   whose body cannot be read, and one whose intake has already finished without a row,
 *   does not hold the turn. A lone text with no such sibling returns at once. These are
 *   reading-latency settings, never a send rule.
 *   READ. Two or more texts: the model groups them by ask (burst-reader.ts).
 *   FOLD. Each other text in THIS text's group is claimed (the answer-claims table is the
 *   arbiter) and gets an `sms_turn_folded` row naming this turn. Its own job then reads
 *   `folded` at GATE 0 and stops. Texts in other groups are untouched; their own jobs
 *   come next and run this same plan over themselves.
 *
 * Group chats are out of phase 1: each sender has their own key, and other families read
 * the group.
 */

export const BURST_QUIET_MS = 1_000;
export const BURST_MAX_HOLD_MS = 8_000;
export const BURST_POLL_MS = 400;
export const BURST_MAX_MEMBERS = 6;
export const BURST_READ_BUDGET_MS = 6_000;

/** The reader outlived {@link BURST_READ_BUDGET_MS}; the texts are read as one turn. */
const BURST_READ_TIMEOUT = 'burst_read_timeout';

export { TURN_FOLDED_ACTION };

export interface BurstMember {
  channelMessageId: string;
  providerMessageId: string | null;
  body: string;
  media: readonly InboundMediaPart[];
  createdAt: Date;
  /** The door's opt-out read could not read this text (its row's `opt_out_unread`). */
  optOutUnread: boolean;
}

/** How the grouping was decided: by the reader, or — when it could not answer — by
 * reading everything as one turn so nothing is dropped. */
export type BurstReadOutcome = 'read' | 'reader_unavailable';

export type BurstPlan =
  | {
      kind: 'lone';
      waitedMs: number;
      why: 'flag_off' | 'not_direct' | 're_driven' | 'alone' | 'kept_apart';
    }
  | {
      kind: 'anchor';
      /** The anchor first, then the folded texts, in the order they were sent. */
      members: readonly BurstMember[];
      /** The latest member: where the answer threads. */
      replyTo: BurstMember;
      waitedMs: number;
      read: BurstReadOutcome | 'decided_earlier';
    };

export interface BurstPorts {
  enabled(familyId: string): boolean;
  /** Non-nullable (rule #11): a reader that cannot run says so in its reading. */
  reader: InboundBurstReader;
  now(): Date;
  sleep(ms: number): Promise<void>;
  log: Pick<Console, 'info' | 'warn' | 'error'>;
  /**
   * Test seam. Runs after a stale "intake has not finished" check and before the
   * locked delete, so a test can finish intake in that window.
   */
  beforeUnclaimedDelete?: () => Promise<void>;
}

/** The router's seam: one plan per attempt. */
export interface InboundBurst {
  plan(job: ChannelMessageReceivedJob, stage: 'fresh' | 'deferred'): Promise<BurstPlan>;
}

export function createInboundBurst(database: Database, ports: BurstPorts): InboundBurst {
  return { plan: (job, stage) => planBurst(database, ports, job, stage) };
}

/** Every ledger verb that means a turn has already touched a text. */
const TOUCHED_ACTIONS = [
  TURN_ANSWERED_ACTION,
  TURN_DEFERRED_ACTION,
  TURN_FAILED_ACTION,
  TURN_FOLDED_ACTION,
  'sms_turn_unanswered',
];

const memberColumns = {
  channelMessageId: schema.channelMessages.id,
  providerMessageId: schema.channelMessages.providerMessageId,
  body: schema.channelMessages.body,
  inboundMedia: schema.channelMessages.inboundMedia,
  createdAt: schema.channelMessages.createdAt,
  optOutUnread: schema.channelMessages.optOutUnread,
};

function toMember(row: {
  channelMessageId: string;
  providerMessageId: string | null;
  body: string | null;
  inboundMedia: unknown;
  createdAt: Date;
  optOutUnread: boolean | null;
}): BurstMember {
  return {
    channelMessageId: row.channelMessageId,
    providerMessageId: row.providerMessageId,
    // At the source, so the reader, the merged body and each threaded row all start
    // from words that cannot carry a live-view link.
    body: withoutLiveViewLinks(row.body ?? ''),
    media: inboundMediaFromStored(row.inboundMedia),
    createdAt: row.createdAt,
    optOutUnread: row.optOutUnread === true,
  };
}

/** A row with neither words nor a part is not routable, so it is never a member. */
function routable(member: BurstMember): boolean {
  return member.body !== '' || member.media.length > 0;
}

/**
 * This text, then every NEWER text from the same parent, in the same family, channel
 * and 1:1 chat, that no turn has touched — no answer claim and no turn-ledger row —
 * oldest first, at most `limit` in all. Empty when the anchor row is not this family's.
 */
export async function pendingBurst(
  database: Database,
  anchor: { familyId: string; parentUserId: string; channelMessageId: string },
  limit: number,
): Promise<readonly BurstMember[]> {
  const [row] = await database
    .select({
      ...memberColumns,
      familyId: schema.channelMessages.familyId,
      channel: schema.channelMessages.channel,
      providerChatId: schema.channelMessages.providerChatId,
    })
    .from(schema.channelMessages)
    .where(eq(schema.channelMessages.id, anchor.channelMessageId))
    .limit(1);
  if (!row || row.familyId !== anchor.familyId) return [];

  const lookback = new Date(Date.now() - TURN_LEDGER_LOOKBACK_MS);
  const anchorRow = alias(schema.channelMessages, 'anchor');
  const newer = await database
    .select(memberColumns)
    .from(schema.channelMessages)
    .where(
      and(
        // Leads with the cap index's columns (parent_user_id, category, created_at).
        eq(schema.channelMessages.parentUserId, anchor.parentUserId),
        eq(schema.channelMessages.category, 'reply'),
        // Against the anchor's stored time, never `row.createdAt`: created_at keeps
        // microseconds and a JS Date keeps milliseconds, so a time read back and sent
        // again matched the anchor itself, and every lone text folded into itself.
        gt(
          schema.channelMessages.createdAt,
          database
            .select({ createdAt: anchorRow.createdAt })
            .from(anchorRow)
            .where(eq(anchorRow.id, anchor.channelMessageId)),
        ),
        eq(schema.channelMessages.familyId, anchor.familyId),
        eq(schema.channelMessages.direction, 'in'),
        eq(schema.channelMessages.channel, row.channel),
        row.providerChatId === null
          ? isNull(schema.channelMessages.providerChatId)
          : eq(schema.channelMessages.providerChatId, row.providerChatId),
        eq(schema.channelMessages.inGroup, false),
        notExists(
          database
            .select({ one: sql`1` })
            .from(schema.channelTurnAnswerClaims)
            .where(eq(schema.channelTurnAnswerClaims.channelMessageId, schema.channelMessages.id)),
        ),
        notExists(
          database
            .select({ one: sql`1` })
            .from(schema.auditLog)
            .where(
              and(
                eq(schema.auditLog.familyId, anchor.familyId),
                gte(schema.auditLog.occurredAt, lookback),
                eq(schema.auditLog.targetTable, TURN_LEDGER_TARGET),
                eq(schema.auditLog.targetId, sql`${schema.channelMessages.id}::text`),
                inArray(schema.auditLog.actionTaken, TOUCHED_ACTIONS),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(schema.channelMessages.createdAt), asc(schema.channelMessages.id))
    .limit(Math.max(0, limit - 1));

  return [toMember(row), ...newer.map(toMember).filter(routable)];
}

/**
 * Claim each member for the anchor's turn. One transaction per member: the claim row
 * (ON CONFLICT DO NOTHING — the arbiter, the same table an answer claims) and an
 * `sms_turn_folded` row naming the anchor. A member another attempt already claimed is
 * left out. Returns the ids this call won.
 *
 * The fold row is about one parent's texts, so it is tagged to that parent (VIL-635):
 * ids and enums only, never a body.
 */
export async function foldIntoAnchor(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    anchorId: string;
    memberIds: readonly string[];
    read: BurstReadOutcome;
  },
): Promise<readonly string[]> {
  const won: string[] = [];
  for (const memberId of input.memberIds) {
    const claimed = await database.transaction(async (tx) => {
      const rows = await tx
        .insert(schema.channelTurnAnswerClaims)
        .values({ channelMessageId: memberId })
        .onConflictDoNothing({ target: schema.channelTurnAnswerClaims.channelMessageId })
        .returning({ id: schema.channelTurnAnswerClaims.id });
      if (rows.length === 0) return false;
      await tx.insert(schema.auditLog).values({
        familyId: input.familyId,
        actor: input.parentUserId,
        actionTaken: TURN_FOLDED_ACTION,
        audience: input.parentUserId,
        targetTable: TURN_LEDGER_TARGET,
        targetId: memberId,
        after: { into: input.anchorId, read: input.read },
      });
      // A sibling landed from its webhook was never queued. Marking it handed off
      // here is what keeps the reconciler from starting a second turn for it.
      await tx
        .update(schema.channelMessages)
        .set({ handedOffAt: new Date() })
        .where(eq(schema.channelMessages.id, memberId));
      return true;
    });
    if (claimed) won.push(memberId);
  }
  return won;
}

/** The ids of the texts folded into an anchor's turn, from the fold rows alone: ids, never
 * a body, so a dead letter can name them (drain.ts). */
export async function foldedMemberIds(
  database: Database,
  input: { familyId: string; anchorId: string },
): Promise<readonly string[]> {
  const folded = await database
    .select({ targetId: schema.auditLog.targetId })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, input.familyId),
        gte(schema.auditLog.occurredAt, new Date(Date.now() - TURN_LEDGER_LOOKBACK_MS)),
        eq(schema.auditLog.actionTaken, TURN_FOLDED_ACTION),
        eq(schema.auditLog.targetTable, TURN_LEDGER_TARGET),
        sql`${schema.auditLog.after}->>'into' = ${input.anchorId}`,
      ),
    );
  return folded.flatMap((row) => (row.targetId ? [row.targetId] : []));
}

/** The anchor and the texts an earlier attempt folded into it, oldest first. Only the
 * anchor (no fold rows) is returned as an empty list: there is no burst to rebuild. */
export async function membersFoldedInto(
  database: Database,
  input: { familyId: string; anchorId: string },
): Promise<readonly BurstMember[]> {
  const ids = await foldedMemberIds(database, input);
  if (ids.length === 0) return [];
  const rows = await database
    .select(memberColumns)
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, input.familyId),
        inArray(schema.channelMessages.id, [input.anchorId, ...ids]),
      ),
    )
    .orderBy(asc(schema.channelMessages.createdAt), asc(schema.channelMessages.id));
  return rows.map(toMember);
}

/** The last thing Hale said in this parent's 1:1 thread, or null. The one piece of the
 * thread the reader sees: a "yes" is only placeable against the question it answers. */
async function lastHaleLine(
  database: Database,
  input: { familyId: string; parentUserId: string },
): Promise<string | null> {
  const conversationId = await resolveNoteConversation(
    input.familyId,
    channelSmsNoteKey(input.parentUserId),
    database,
  );
  if (!conversationId) return null;
  const [row] = await database
    .select({ content: schema.messages.content })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.conversationId, conversationId),
        eq(schema.messages.role, 'assistant'),
        isNull(schema.messages.deletedAt),
      ),
    )
    .orderBy(desc(schema.messages.createdAt))
    .limit(1);
  return row?.content ?? null;
}

/**
 * Another Linq text from this sender is still in intake: its event row landed, and
 * its `channel_messages` row has not. The phone hash stays in the query. It is not
 * logged. A text with no Linq row (SMS) has no sibling, so a lone turn waits nothing.
 */
async function inFlightLinqSibling(
  database: Database,
  anchor: { channelMessageId: string },
  since: Date,
): Promise<boolean> {
  const [message] = await database
    .select({ providerMessageId: schema.channelMessages.providerMessageId })
    .from(schema.channelMessages)
    .where(eq(schema.channelMessages.id, anchor.channelMessageId))
    .limit(1);
  const providerMessageId = message?.providerMessageId;
  if (!providerMessageId) return false;
  const [anchorEvent] = await database
    .select({ senderPhoneHash: schema.linqInboundEvents.senderPhoneHash })
    .from(schema.linqInboundEvents)
    .where(eq(schema.linqInboundEvents.providerMessageId, providerMessageId))
    .limit(1);
  const senderPhoneHash = anchorEvent?.senderPhoneHash;
  if (!senderPhoneHash) return false;
  const landed = alias(schema.channelMessages, 'landed_sibling');
  const [sibling] = await database
    .select({ id: schema.linqInboundEvents.id })
    .from(schema.linqInboundEvents)
    .where(
      and(
        eq(schema.linqInboundEvents.senderPhoneHash, senderPhoneHash),
        gte(schema.linqInboundEvents.createdAt, since),
        isNull(schema.linqInboundEvents.finishedAt),
        isNotNull(schema.linqInboundEvents.providerMessageId),
        ne(schema.linqInboundEvents.providerMessageId, providerMessageId),
        notExists(
          database
            .select({ id: landed.id })
            .from(landed)
            .where(eq(landed.providerMessageId, schema.linqInboundEvents.providerMessageId)),
        ),
      ),
    )
    .limit(1);
  return sibling !== undefined;
}

/** Text and link parts. A link is the bubble even when rich-link cards are off. */
function siblingBubble(payload: unknown): { text: string; chatId: string } | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = (payload as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return null;
  const message = data as { chat?: { id?: unknown; is_group?: unknown }; parts?: unknown };
  if (message.chat?.is_group === true) return null;
  const chatId = typeof message.chat?.id === 'string' ? message.chat.id : '';
  if (!chatId) return null;
  const parts = Array.isArray(message.parts) ? message.parts : [];
  const lines: string[] = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const value = (part as { type?: unknown; value?: unknown }).value;
    const type = (part as { type?: unknown }).type;
    if ((type === 'text' || type === 'link') && typeof value === 'string' && value.trim()) {
      lines.push(value.trim());
    }
  }
  const text = lines.join('\n').trim();
  if (!text) return null;
  return { text, chatId };
}

/**
 * Write the channel row for a sibling Linq event that is still in intake, from the
 * webhook stored on that event, when the bubble is one link.
 *
 * A link is not a stop, so the row can be a reply before intake's opt-out read. Any
 * other bubble is not written here: a STOP writes no channel row, and a reply row
 * landed first would be folded into this turn or left for the unhanded reconciler.
 * A body that is gone or cannot be read leaves the event in flight. Nothing here is
 * logged but the count (rule #1).
 */
async function landInFlightLinqSiblings(
  database: Database,
  anchorId: string,
  since: Date,
): Promise<readonly { channelMessageId: string; providerMessageId: string }[]> {
  const [anchor] = await database
    .select({
      providerMessageId: schema.channelMessages.providerMessageId,
      familyId: schema.channelMessages.familyId,
      parentUserId: schema.channelMessages.parentUserId,
      channel: schema.channelMessages.channel,
      providerChatId: schema.channelMessages.providerChatId,
      createdAt: schema.channelMessages.createdAt,
    })
    .from(schema.channelMessages)
    .where(eq(schema.channelMessages.id, anchorId))
    .limit(1);
  const providerMessageId = anchor?.providerMessageId;
  if (!anchor || !providerMessageId) return [];
  const [anchorEvent] = await database
    .select({ senderPhoneHash: schema.linqInboundEvents.senderPhoneHash })
    .from(schema.linqInboundEvents)
    .where(eq(schema.linqInboundEvents.providerMessageId, providerMessageId))
    .limit(1);
  const senderPhoneHash = anchorEvent?.senderPhoneHash;
  if (!senderPhoneHash) return [];
  const landed = alias(schema.channelMessages, 'landed_sibling_body');
  const siblings = await database
    .select({
      providerMessageId: schema.linqInboundEvents.providerMessageId,
      bodyEncrypted: schema.linqInboundEvents.bodyEncrypted,
      createdAt: schema.linqInboundEvents.createdAt,
    })
    .from(schema.linqInboundEvents)
    .where(
      and(
        eq(schema.linqInboundEvents.senderPhoneHash, senderPhoneHash),
        gte(schema.linqInboundEvents.createdAt, since),
        isNull(schema.linqInboundEvents.finishedAt),
        isNotNull(schema.linqInboundEvents.providerMessageId),
        ne(schema.linqInboundEvents.providerMessageId, providerMessageId),
        notExists(
          database
            .select({ id: landed.id })
            .from(landed)
            .where(eq(landed.providerMessageId, schema.linqInboundEvents.providerMessageId)),
        ),
      ),
    );
  const wrote: { channelMessageId: string; providerMessageId: string }[] = [];
  for (const sibling of siblings) {
    if (!sibling.bodyEncrypted || !sibling.providerMessageId) continue;
    let bubble: { text: string; chatId: string } | null = null;
    try {
      bubble = siblingBubble(JSON.parse(decryptString(sibling.bodyEncrypted)));
    } catch {
      continue;
    }
    if (!bubble) continue;
    if (anchor.providerChatId && bubble.chatId !== anchor.providerChatId) continue;
    if (!urlOnlyBubble(bubble.text)) continue;
    // The event can land while the anchor's own intake is still running, so its
    // created_at is older than the anchor row. The burst only sees newer rows.
    const createdAt = new Date(
      Math.max(sibling.createdAt.getTime(), anchor.createdAt.getTime() + 1),
    );
    const rows = await database
      .insert(schema.channelMessages)
      .values({
        familyId: anchor.familyId,
        parentUserId: anchor.parentUserId,
        channel: anchor.channel,
        direction: 'in',
        category: 'reply',
        providerMessageId: sibling.providerMessageId,
        providerChatId: anchor.providerChatId,
        status: 'delivered',
        body: bubble.text,
        inGroup: false,
        sentAt: sibling.createdAt,
        createdAt,
      })
      .onConflictDoNothing({
        target: schema.channelMessages.providerMessageId,
        where: sql`${schema.channelMessages.direction} = 'in' AND ${schema.channelMessages.providerMessageId} IS NOT NULL`,
      })
      .returning({ id: schema.channelMessages.id });
    const id = rows[0]?.id;
    if (id && sibling.providerMessageId) {
      wrote.push({ channelMessageId: id, providerMessageId: sibling.providerMessageId });
    }
  }
  return wrote;
}

/**
 * A sibling this turn did not fold has to stay its own reply. Drop the row only
 * while its intake is still running and has not already claimed it, so that intake
 * can record it and queue it. The check and the delete are not one read: intake can
 * finish in between, return duplicate, and the delete would be the only copy. The
 * delete re-reads under a row lock and does nothing once intake has finished, queued
 * the row, or recorded that it received the text.
 */
async function releaseUnclaimedLandings(
  database: Database,
  ports: BurstPorts,
  landed: readonly { channelMessageId: string; providerMessageId: string }[],
  won: ReadonlySet<string>,
): Promise<void> {
  for (const row of landed) {
    if (won.has(row.channelMessageId)) continue;
    const [event] = await database
      .select({ finishedAt: schema.linqInboundEvents.finishedAt })
      .from(schema.linqInboundEvents)
      .where(eq(schema.linqInboundEvents.providerMessageId, row.providerMessageId))
      .limit(1);
    if (event?.finishedAt) continue;
    await ports.beforeUnclaimedDelete?.();
    await database.transaction(async (tx) => {
      const [locked] = await tx
        .select({ handedOffAt: schema.channelMessages.handedOffAt })
        .from(schema.channelMessages)
        .where(eq(schema.channelMessages.id, row.channelMessageId))
        .for('update');
      if (!locked || locked.handedOffAt) return;
      const [again] = await tx
        .select({ finishedAt: schema.linqInboundEvents.finishedAt })
        .from(schema.linqInboundEvents)
        .where(eq(schema.linqInboundEvents.providerMessageId, row.providerMessageId))
        .limit(1);
      if (again?.finishedAt) return;
      const [received] = await tx
        .select({ id: schema.auditLog.id })
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.targetId, row.channelMessageId),
            eq(schema.auditLog.actionTaken, 'sms_reply_received'),
          ),
        )
        .limit(1);
      if (received) return;
      const [claim] = await tx
        .select({ id: schema.channelTurnAnswerClaims.id })
        .from(schema.channelTurnAnswerClaims)
        .where(eq(schema.channelTurnAnswerClaims.channelMessageId, row.channelMessageId))
        .limit(1);
      if (claim) return;
      await tx
        .delete(schema.channelMessages)
        .where(
          and(
            eq(schema.channelMessages.id, row.channelMessageId),
            isNull(schema.channelMessages.handedOffAt),
          ),
        );
    });
  }
}

async function settle(
  database: Database,
  ports: BurstPorts,
  anchor: { familyId: string; parentUserId: string; channelMessageId: string },
): Promise<{
  members: readonly BurstMember[];
  waitedMs: number;
  landed: readonly { channelMessageId: string; providerMessageId: string }[];
}> {
  const startedMs = ports.now().getTime();
  const landed: { channelMessageId: string; providerMessageId: string }[] = [];
  // Fixed at the start. A sliding "last 8s" drops the sibling while we are still
  // waiting for its row: intake of the first text already used most of that window.
  const since = new Date(startedMs - BURST_MAX_HOLD_MS);
  let members = await pendingBurst(database, anchor, BURST_MAX_MEMBERS);
  for (;;) {
    const nowMs = ports.now().getTime();
    const waitedMs = nowMs - startedMs;
    const newest = members.at(-1);
    if (!newest) return { members, waitedMs, landed };
    const quietMs = nowMs - newest.createdAt.getTime();
    const full = members.length >= BURST_MAX_MEMBERS;
    const ceiling = waitedMs >= BURST_MAX_HOLD_MS;
    // Ask only when this pass would otherwise close. A quiet wait that is still
    // collecting texts already in hand does not query on every poll.
    const holding =
      (full || ceiling || members.length < 2 || quietMs >= BURST_QUIET_MS) && !full && !ceiling
        ? await inFlightLinqSibling(database, anchor, since)
        : false;
    if (holding) {
      const wrote = await landInFlightLinqSiblings(database, anchor.channelMessageId, since);
      if (wrote.length > 0) {
        landed.push(...wrote);
        ports.log.info(
          { channelMessageId: anchor.channelMessageId, landed: wrote.length },
          'inbound burst: landed a linq sibling still in intake',
        );
        members = await pendingBurst(database, anchor, BURST_MAX_MEMBERS);
        continue;
      }
    }
    // A lone text with nothing still in intake is the whole turn. Waiting out the
    // quiet window for a second text that was never sent is the wait the parent feels.
    if (members.length < 2 && !holding) return { members, waitedMs, landed };
    if (full || ceiling || (quietMs >= BURST_QUIET_MS && !holding)) {
      return { members, waitedMs, landed };
    }
    const untilQuiet = quietMs >= BURST_QUIET_MS ? BURST_POLL_MS : BURST_QUIET_MS - quietMs;
    const remaining = BURST_MAX_HOLD_MS - waitedMs;
    await ports.sleep(Math.min(BURST_POLL_MS, Math.max(0, untilQuiet), Math.max(0, remaining)));
    members = await pendingBurst(database, anchor, BURST_MAX_MEMBERS);
  }
}

async function readWithin(
  reader: InboundBurstReader,
  input: Parameters<InboundBurstReader['read']>[0],
): Promise<BurstReading> {
  try {
    return await withTimeout(reader.read(input), BURST_READ_BUDGET_MS, BURST_READ_TIMEOUT);
  } catch (err) {
    if (err instanceof DeadlineError) return { status: 'unavailable', reason: 'timeout' };
    throw err;
  }
}

export async function planBurst(
  database: Database,
  ports: BurstPorts,
  job: ChannelMessageReceivedJob,
  stage: 'fresh' | 'deferred',
): Promise<BurstPlan> {
  if (job.in_group !== false) return { kind: 'lone', waitedMs: 0, why: 'not_direct' };
  const anchorRef = {
    familyId: job.family_id,
    parentUserId: job.parent_user_id,
    channelMessageId: job.channel_message_id,
  };
  const rebuild = async (): Promise<BurstPlan | null> => {
    const members = await membersFoldedInto(database, {
      familyId: job.family_id,
      anchorId: job.channel_message_id,
    });
    const replyTo = members.at(-1);
    if (!replyTo || members.length < 2) return null;
    return { kind: 'anchor', members, replyTo, waitedMs: 0, read: 'decided_earlier' };
  };

  // Whatever an earlier attempt folded is kept, flag or no flag: those texts' own jobs
  // already stopped at `folded`, so this turn is the only one that answers them. That
  // holds for a re-drive and for an attempt that crashed after folding and left no defer
  // row, which comes back `fresh`. Only planning a NEW burst depends on the flag.
  const earlier = await rebuild();
  if (earlier) return earlier;
  if (stage === 'deferred') return { kind: 'lone', waitedMs: 0, why: 're_driven' };
  if (!ports.enabled(job.family_id)) return { kind: 'lone', waitedMs: 0, why: 'flag_off' };

  const { members, waitedMs, landed } = await settle(database, ports, anchorRef);
  const [anchor] = members;
  if (!anchor || members.length < 2) {
    await releaseUnclaimedLandings(database, ports, landed, new Set());
    return { kind: 'lone', waitedMs, why: 'alone' };
  }

  const refs = members.map((_, index) => `m${index + 1}`);
  const reading = await readWithin(ports.reader, {
    messages: members.map((member, index) => ({
      ref: refs[index] ?? '',
      text: member.body,
      attachments: member.media.map((part) => part.kind),
    })),
    previousHaleLine: await lastHaleLine(database, anchorRef),
  });
  const group =
    reading.status === 'read' ? reading.groups.find((g) => g.includes(refs[0] ?? '')) : undefined;
  const read: BurstReadOutcome = group ? 'read' : 'reader_unavailable';
  if (!group) {
    ports.log.warn(
      {
        channelMessageId: job.channel_message_id,
        familyId: job.family_id,
        outcome: 'reader_unavailable',
        reason: reading.status === 'unavailable' ? reading.reason : 'anchor_ungrouped',
        burstSize: members.length,
      },
      'inbound burst: reader could not group the texts, reading them as one turn',
    );
  }
  const together = members.filter((_, index) => (group ?? refs).includes(refs[index] ?? ''));
  const others = together.filter((member) => member !== anchor);
  if (others.length === 0) {
    await releaseUnclaimedLandings(database, ports, landed, new Set());
    return { kind: 'lone', waitedMs, why: 'kept_apart' };
  }

  const won = new Set(
    await foldIntoAnchor(database, {
      familyId: job.family_id,
      parentUserId: job.parent_user_id,
      anchorId: anchor.channelMessageId,
      memberIds: others.map((member) => member.channelMessageId),
      read,
    }),
  );
  await releaseUnclaimedLandings(database, ports, landed, won);
  const folded = [anchor, ...others.filter((member) => won.has(member.channelMessageId))];
  const replyTo = folded.at(-1);
  if (!replyTo || folded.length < 2) return { kind: 'lone', waitedMs, why: 'alone' };
  return { kind: 'anchor', members: folded, replyTo, waitedMs, read };
}

/**
 * The anchor's context, carrying the whole burst: the members' words joined by a line
 * break (the Linq door's precedent for a multi-part text), every member's media, and —
 * on iMessage — the answer threaded under the latest member. Built before any gate, so
 * every gate reads all of it.
 */
export function mergeBurstContext(
  context: InboundContext,
  plan: Extract<BurstPlan, { kind: 'anchor' }>,
): InboundContext {
  const body = plan.members
    .map((member) => member.body)
    .filter((words) => words !== '')
    .join('\n');
  const media = plan.members.flatMap((member) => member.media);
  const reply =
    context.reply?.channel === 'imessage'
      ? { ...context.reply, replyToMessageId: plan.replyTo.providerMessageId }
      : context.reply;
  return { ...context, body, reply, ...(media.length > 0 ? { media } : {}) };
}
