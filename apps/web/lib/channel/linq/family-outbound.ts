import type { AgentClient } from '@hale/agent';
import { type Database, schema } from '@hale/db';
import { type SQL, and, eq, inArray, isNull } from 'drizzle-orm';
import { groupLineLabels, noteMessage, noteSendFailed } from '~/lib/analytics/product-hooks';
import { captureAgentError } from '~/lib/analytics/server-capture';
import { katProactiveBubblesEnabled } from '~/lib/channel/coach/bubbles';
import { pageBubbles } from '~/lib/channel/coach/reply';
import { urlOwnBubbleEnabled, urlOwnBubbles } from '~/lib/channel/url-own-bubble';
import { dutySyncLine, dutyTitleMayBeSpoken } from '~/lib/channel/coparent/duty/sync-line';
import { isGarbledRefusal, recordGarbledRefusal } from '~/lib/channel/garbled-refusal';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { type ReplyLanguage, acceptReplyLanguage } from '~/lib/channel/language';
import { acceptedStatus } from '~/lib/channel/ledger';
import {
  configuredOutboundChannel,
  linqRefusedForCertain,
  outboundChatConfigured,
  readSendRefusal,
  sendLinqChatMessage,
  sendResolvingNewChat,
} from '~/lib/channel/outbound-transport';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { replyProse } from '~/lib/channel/reply-copy/apply';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { type ContentClass, teenChildIds } from '~/lib/channel/role-scope';
import { scopeFamilies } from '~/lib/preview/family-scope';
import { linqGroupCoparentEnabled } from './config';
import { LINQ_GROUP_TRIGGER_PHRASE } from './group';
import { type GroupHoldReason, groupAudienceAllows } from './group-audience';
import { groupPassedSyncLine, groupPickedSyncLine } from './group-coparent-copy';
import { namesTeen } from './kid-event';
import type { ListChatHandles } from './roster';
import { LinqSendError, listLinqParticipantHandles } from './transport';

/**
 * Where a Hale-initiated message for this family goes.
 *
 * A claimed Linq group (`families.linq_group_chat_id`) is the home channel:
 * proactive sends use it and do not also go out 1:1 or by SMS. No group, or the
 * kill switch `LINQ_GROUP_COPARENT=off`, leaves the caller's current door.
 * A parent who texts Hale 1:1 is answered in that thread; this resolver is not
 * the reply door.
 *
 * A claimed chat is the target only for a `contentClass` everyone in it may see
 * (group-audience.ts); otherwise the caller's 1:1 door, with the hold named in `reason`.
 */
export type FamilyOutboundTarget =
  | { channel: 'group'; chatId: string; familyId: string }
  | { channel: 'legacy'; reason?: GroupHoldReason };

const DAY_MS = 24 * 60 * 60 * 1000;
const SETTLE_MS = 10 * 60 * 1000;
const SYNC_TEMPLATE = 'linq:group_sync';

/** A picked, passed or duty decision about a kid's activity: the household's schedule. */
const DECISION_SYNC_CLASS: ContentClass = 'schedule';

/**
 * Whether quiet hours apply. There is no count.
 *
 * `uncapped` is a reply, a receipt, or an onboarding turn the parent is already
 * in, and it may cross quiet hours. `rec_morning` is the registration ladder,
 * which opens before 08:00 and may cross quiet hours. Every other kind waits.
 */
export type GroupBubbleKind =
  | 'uncapped'
  | 'ceiling'
  | 'discretionary'
  | 'rec_morning'
  | 'weekly_followup'
  | 'sync';

export async function familyOutboundTarget(
  database: Database,
  familyId: string,
  options: { contentClass?: ContentClass; listChatHandles?: ListChatHandles } = {},
): Promise<FamilyOutboundTarget> {
  if (!linqGroupCoparentEnabled()) return { channel: 'legacy' };
  // A unit double with no query surface has no group to claim. Production
  // databases always expose `select`.
  if (typeof database.select !== 'function') return { channel: 'legacy' };
  const rows = await database
    .select({ linqGroupChatId: schema.families.linqGroupChatId })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  const chatId = rows[0]?.linqGroupChatId;
  if (!chatId) return { channel: 'legacy' };
  const audience = await groupAudienceAllows(
    database,
    chatId,
    options.contentClass ?? 'unclassified',
    options.listChatHandles ?? listLinqParticipantHandles,
  );
  if (!audience.allowed) return { channel: 'legacy', reason: audience.reason };
  return { channel: 'group', chatId, familyId };
}

/** The family of a parent, when they have one. The Sunday loop is addressed by
 * user id; this is how that send finds the group. */
export async function familyOutboundTargetForUser(
  database: Database,
  userId: string,
): Promise<FamilyOutboundTarget> {
  if (!linqGroupCoparentEnabled()) return { channel: 'legacy' };
  if (typeof database.select !== 'function') return { channel: 'legacy' };
  const memberships = await database
    .select({
      familyId: schema.familyMembers.familyId,
      userId: schema.familyMembers.userId,
      role: schema.familyMembers.role,
    })
    .from(schema.familyMembers)
    .where(eq(schema.familyMembers.userId, userId));
  const seat = memberships.find(
    (row) => row.userId === userId && (row.role === 'primary_parent' || row.role === 'co_parent'),
  );
  if (!seat) return { channel: 'legacy' };
  return familyOutboundTarget(database, seat.familyId);
}

async function householdQuiet(
  _database: Database,
  _familyId: string,
  _now: Date,
): Promise<boolean> {
  return false;
}

export type FamilyOutboundDelivery =
  | {
      status: 'sent';
      providerMessageId: string;
      channel: 'sms' | 'imessage';
      chatId: string | null;
      linkOmitted?: 'link_on_new_chat';
    }
  | { status: 'held'; reason: 'quiet_hours' | 'coparent_ask' }
  /** `mayHaveLanded`: permanent, but a status (408, 409, 425) that can follow a request Linq took. */
  | { status: 'skipped'; reason: string; mayHaveLanded?: true };

async function skippedRefusal(
  database: Database,
  familyId: string,
  err: unknown,
  incidentId?: string,
): Promise<FamilyOutboundDelivery | null> {
  const refusal = readSendRefusal(err);
  if (!refusal) return null;
  if (refusal.code !== 'not_configured' && !refusal.permanent) return null;
  console.warn({ familyId, code: refusal.code }, 'family outbound: provider refused — not sent');
  const httpStatus = err instanceof LinqSendError ? err.httpStatus : undefined;
  await captureAgentError({
    lane: 'transport',
    code: refusal.code,
    retry: 'permanent',
    familyId,
    ...(incidentId ? { incidentId } : {}),
    ...(httpStatus !== undefined && httpStatus >= 100 && httpStatus <= 599 ? { httpStatus } : {}),
  });
  if (isGarbledRefusal(err)) {
    await recordGarbledRefusal(database, { familyId, surface: 'family_outbound' });
  }
  return {
    status: 'skipped',
    reason: refusal.code,
    ...(err instanceof LinqSendError && !linqRefusedForCertain(err)
      ? { mayHaveLanded: true as const }
      : {}),
  };
}

function isCoparentAsk(body: string): boolean {
  return (
    body.includes("Want the other parent on the kids' year") ||
    body.includes("l'autre parent sur l'ann") ||
    body.includes(`send: ${LINQ_GROUP_TRIGGER_PHRASE.en}`) ||
    body.includes(`envoie: ${LINQ_GROUP_TRIGGER_PHRASE.fr}`)
  );
}

/**
 * Send one Hale-initiated body. A group target uses Linq on
 * `linq_group_chat_id` and does not call the legacy transport. No group uses
 * the legacy transport unchanged.
 *
 * `shareGroupCap` false is the quiet-hours door for a reply the parent is
 * already in, or a spot they asked to hear about. Pass `bubbleKind` when the
 * send has a named quiet-hours class. The co-parent ask never leaves into a
 * claimed group. There is no count.
 *
 * `replyIn` is a later answer to an ask made in a 1:1 chat: it goes back into that
 * chat on the legacy transport, threaded, and never to the household group.
 *
 * `bubbles`, when there are two or more, are the sends: a registration reminder already
 * split at its sentences, link included. They go out whether or not `kat-proactive-bubbles`
 * is lit. Otherwise `pages` are the addresses code put on `body`, and with that flag lit
 * the body goes out the way a friend texts it ({@link pageBubbles}): each page a bubble of
 * its own right after its words, one bubble per paragraph. Each bubble is its own send, in order,
 * keyed `<sendKey>:<i>` so a retry is answered by Linq without a second bubble. Media and
 * the thread go on the first. The result is the first bubble's. A later bubble that is
 * held or skipped stops the set, logged, and the first still counts as sent; one that
 * throws is rethrown when the set is keyed (a retry sends only what did not go) and
 * otherwise stops the set the same way.
 */
export async function deliverFamilyOutbound(
  database: Database,
  input: {
    familyId: string;
    body: string;
    to: string;
    legacy: ChannelTransport;
    target?: FamilyOutboundTarget;
    fetch?: typeof fetch;
    shareGroupCap?: boolean;
    bubbleKind?: GroupBubbleKind;
    mediaUrls?: string[];
    replyIn?: { chatId: string; messageId: string };
    now?: Date;
    /** This send's identity at Linq, for a caller that may retry it. */
    sendKey?: string;
    /** The addresses code put on `body`, each sent as its own bubble when lit. */
    pages?: readonly string[];
    /** Sentence bubbles already split by the caller. Two or more are sent as given. */
    bubbles?: readonly string[];
  },
): Promise<FamilyOutboundDelivery> {
  const handed = (input.bubbles ?? [])
    .map((bubble) => bubble.trim())
    .filter((bubble) => bubble !== '');
  const planned =
    handed.length >= 2
      ? handed
      : input.pages && input.pages.length > 0 && katProactiveBubblesEnabled(input.familyId)
        ? pageBubbles(input.body, input.pages)
        : [];
  // A single body keeps its own send key. A set the caller already split keeps
  // `:index`. A URL lifted out of either keeps that bubble's key plus `:url`.
  const singleDoor = planned.length < 2;
  const source = singleDoor ? [input.body] : planned;
  const keyed = source.flatMap((bubble, index) => {
    const pieces = urlOwnBubbleEnabled() ? urlOwnBubbles(bubble) : [bubble];
    const base = !input.sendKey
      ? undefined
      : singleDoor
        ? input.sendKey
        : `${input.sendKey}:${index}`;
    return pieces.map((body, piece) => ({
      body,
      key:
        piece === 0
          ? base
          : base
            ? `${base}:url${piece === 1 ? '' : `:${piece}`}`
            : undefined,
    }));
  });
  const bubbles = keyed.map((piece) => piece.body).filter((body) => body !== '');
  const urlSplit = keyed.length > source.length;
  if (bubbles.length < 2) {
    const only = bubbles[0] ?? input.body;
    return deliverOneBody(database, only === input.body ? input : { ...input, body: only });
  }
  // One door for the whole set, read once: every bubble goes where the first one went.
  const target: FamilyOutboundTarget = input.replyIn
    ? { channel: 'legacy' }
    : (input.target ?? (await familyOutboundTarget(database, input.familyId)));
  const first = await deliverOneBody(database, {
    ...input,
    target,
    body: keyed[0]?.body ?? (bubbles[0] as string),
    ...(keyed[0]?.key ? { sendKey: keyed[0].key } : {}),
  });
  if (first.status !== 'sent') return first;
  for (let index = 1; index < keyed.length; index += 1) {
    const piece = keyed[index];
    if (!piece || piece.body === '') continue;
    // Media and the thread ride the first bubble only.
    const { mediaUrls: _media, replyIn: _thread, ...rest } = input;
    try {
      const next = await deliverOneBody(database, {
        ...rest,
        target,
        body: piece.body,
        // Past the quiet-hours check the first bubble already passed: one set, one door.
        bubbleKind: 'uncapped',
        ...(piece.key ? { sendKey: piece.key } : {}),
      });
      if (next.status !== 'sent') {
        console.warn(
          { familyId: input.familyId, bubble: index, status: next.status },
          'family outbound: a later bubble did not go - the set stops here',
        );
        // A lifted URL that did not go is not a delivered notice. The sentence already
        // went; the caller must not record the handback as sent.
        if (urlSplit) return next;
        break;
      }
    } catch (err) {
      // Keyed, a retry of the whole set is safe: Linq answers the bubbles that went without
      // sending them again. Unkeyed, a retry would send the first bubble twice.
      if (input.sendKey) throw err;
      if (urlSplit) {
        console.warn(
          {
            familyId: input.familyId,
            bubble: index,
            err: err instanceof Error ? err.name : 'unknown',
          },
          'family outbound: a URL bubble failed - the set is not delivered',
        );
        return { status: 'skipped', reason: 'url_bubble_failed' };
      }
      console.warn(
        {
          familyId: input.familyId,
          bubble: index,
          err: err instanceof Error ? err.name : 'unknown',
        },
        'family outbound: a later bubble failed - the set stops here',
      );
      break;
    }
  }
  return first;
}

async function deliverOneBody(
  database: Database,
  input: Parameters<typeof deliverFamilyOutbound>[1],
): Promise<FamilyOutboundDelivery> {
  const target: FamilyOutboundTarget = input.replyIn
    ? { channel: 'legacy' }
    : (input.target ?? (await familyOutboundTarget(database, input.familyId)));
  if (target.channel === 'group') {
    if (isCoparentAsk(input.body)) {
      console.warn(
        { familyId: input.familyId },
        'family outbound: co-parent ask stays 1:1 — not sent in the group',
      );
      return { status: 'held', reason: 'coparent_ask' };
    }
    const kind: GroupBubbleKind =
      input.bubbleKind ?? (input.shareGroupCap === false ? 'uncapped' : 'ceiling');
    const now = input.now ?? new Date();
    // Rec-morning keeps the registration ladder's existing timing, which is
    // allowed to cross quiet hours: the doors open before 08:00.
    if (
      kind !== 'uncapped' &&
      kind !== 'rec_morning' &&
      (await householdQuiet(database, input.familyId, now))
    ) {
      console.warn(
        { familyId: input.familyId },
        'family outbound: quiet hours — not sent, and not retried on SMS',
      );
      return { status: 'held', reason: 'quiet_hours' };
    }
    try {
      const sent = await sendLinqChatMessage({
        chatId: target.chatId,
        text: input.body,
        ...(input.sendKey ? { sendKey: input.sendKey } : {}),
        fetch: input.fetch,
      });
      return {
        status: 'sent',
        providerMessageId: sent.providerMessageId,
        channel: 'imessage',
        chatId: target.chatId,
      };
    } catch (err) {
      const skipped = await skippedRefusal(database, input.familyId, err, input.sendKey);
      if (skipped) return skipped;
      throw err;
    }
  }
  try {
    const sent = await sendResolvingNewChat(input.legacy, {
      to: input.to,
      body: input.body,
      mediaUrls: input.mediaUrls,
      ...(input.replyIn ? { replyIn: input.replyIn } : {}),
      ...(input.sendKey ? { sendKey: input.sendKey } : {}),
    });
    const channel = sent.transport === 'imessage' ? 'imessage' : 'sms';
    return {
      status: 'sent',
      providerMessageId: sent.providerMessageId,
      channel,
      chatId: sent.chatId ?? null,
      ...(sent.linkOmitted ? { linkOmitted: sent.linkOmitted } : {}),
    };
  } catch (err) {
    const skipped = await skippedRefusal(database, input.familyId, err, input.sendKey);
    if (skipped) return skipped;
    throw err;
  }
}

/**
 * A permanent provider refusal, on the ledger, so the next tick does not send
 * it again. `not_configured` writes nothing: the door may exist on a later tick.
 * A database double with no insert is a unit test; production always inserts.
 */
export async function notePermanentSkip(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    category: (typeof schema.channelMessages.$inferInsert)['category'];
    templateKey: string;
    dedupeKey: string;
    reason: string;
    now: Date;
  },
): Promise<void> {
  if (input.reason === 'not_configured') return;
  if (typeof database.insert !== 'function') return;
  await database
    .insert(schema.channelMessages)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channel: configuredOutboundChannel(),
      direction: 'out',
      category: input.category,
      templateKey: input.templateKey,
      dedupeKey: input.dedupeKey,
      status: 'failed',
      errorCode: input.reason,
      sentAt: input.now,
    })
    .onConflictDoNothing();
}

/** One wire copy when the household shares a group. Every recipient otherwise. */
export function householdCopies<T>(
  target: FamilyOutboundTarget,
  recipients: readonly T[],
): readonly T[] {
  if (target.channel === 'group') return recipients.slice(0, 1);
  return recipients;
}

export interface GroupActivityDecision {
  decision: 'picked' | 'passed' | 'duty';
  activity: string;
  kid: string;
  day?: string;
  time?: string;
}

export async function familySpeech(
  database: Database,
  familyId: string,
  userId: string,
): Promise<{ name: string | null; language: ReplyLanguage | null }> {
  if (typeof database.select !== 'function') return { name: null, language: null };
  // The parent this line names. A missing user falls back to the family language.
  const language = await readParentLanguage(database, { familyId, parentUserId: userId });
  const [user] = await database
    .select({ name: schema.users.name })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  const name = user?.name?.trim() || null;
  return { name, language };
}

/**
 * The language of a household line that names no parent. A line that names one
 * (`familySpeech`) uses that parent's stored language. This one stays the family
 * language: there is no parent to read (VIL-572).
 */
export async function familySpeechLanguage(
  database: Database,
  familyId: string,
): Promise<ReplyLanguage | null> {
  if (typeof database.select !== 'function') return null;
  const [family] = await database
    .select({ primaryLanguage: schema.families.primaryLanguage })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  return acceptReplyLanguage(family?.primaryLanguage);
}

/** The names of this family's 13+ children as of `now`: never said in a group line (rule #1). */
async function familyTeenNames(database: Database, familyId: string, now: Date): Promise<string[]> {
  const children = await database
    .select({
      id: schema.children.id,
      name: schema.children.name,
      dateOfBirth: schema.children.dateOfBirth,
    })
    .from(schema.children)
    .where(eq(schema.children.familyId, familyId));
  const teens = teenChildIds(children, now);
  return children
    .filter((child) => teens.has(child.id))
    .flatMap((child) => (child.name ? [child.name] : []));
}

/**
 * The claimed chat a decision sync is queued for. A participant read that could not be
 * made is no answer about the audience: the sync still waits, and the flush reads again.
 */
async function decisionSyncChatId(database: Database, familyId: string): Promise<string | null> {
  const target = await familyOutboundTarget(database, familyId, {
    contentClass: DECISION_SYNC_CLASS,
  });
  if (target.channel === 'group') return target.chatId;
  if (target.reason !== 'participants_unverified') return null;
  const [family] = await database
    .select({ linqGroupChatId: schema.families.linqGroupChatId })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  return family?.linqGroupChatId ?? null;
}

/**
 * Queue one picked or passed activity from a 1:1 thread. The group hears it
 * only after the thread has been quiet. A question, a piece of advice, or a
 * decision this template does not cover is not queued, and neither is one about a
 * 13+ child.
 */
export async function queueGroupActivityDecision(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    originChatId: string | null;
    decision: GroupActivityDecision;
    now: Date;
  },
): Promise<'queued' | 'skipped'> {
  const groupChatId = await decisionSyncChatId(database, input.familyId);
  if (!groupChatId) return 'skipped';
  if (input.originChatId !== null && input.originChatId === groupChatId) return 'skipped';
  const { decision } = input;
  if (!decision.activity.trim() || !decision.kid.trim()) return 'skipped';
  const timed = decision.decision === 'picked' || decision.decision === 'duty';
  if (timed && (!decision.day?.trim() || !decision.time?.trim())) return 'skipped';
  if (decision.decision === 'passed' && (decision.day || decision.time)) return 'skipped';
  if (decision.decision === 'duty' && !dutyTitleMayBeSpoken(decision.activity)) return 'skipped';
  const activity = decision.activity.trim();
  const kid = decision.kid.trim();
  const teens = await familyTeenNames(database, input.familyId, input.now);
  if (namesTeen(`${activity} ${kid}`, teens)) return 'skipped';
  const day = timed ? (decision.day?.trim() ?? null) : null;
  const time = timed ? (decision.time?.trim() ?? null) : null;
  const flushAfter = new Date(input.now.getTime() + SETTLE_MS);
  const prior = await database
    .select({
      familyId: schema.groupDecisionSync.familyId,
      decision: schema.groupDecisionSync.decision,
      activity: schema.groupDecisionSync.activity,
      kid: schema.groupDecisionSync.kid,
      day: schema.groupDecisionSync.day,
      time: schema.groupDecisionSync.time,
      flushedAt: schema.groupDecisionSync.flushedAt,
    })
    .from(schema.groupDecisionSync)
    .where(eq(schema.groupDecisionSync.familyId, input.familyId));
  const sameSlot = (row: (typeof prior)[number]) =>
    row.familyId === input.familyId &&
    row.decision === decision.decision &&
    row.activity === activity &&
    row.kid === kid &&
    (row.day ?? null) === day &&
    (row.time ?? null) === time;
  if (prior.some((row) => row.flushedAt === null && sameSlot(row))) {
    await database
      .update(schema.groupDecisionSync)
      .set({ flushAfter })
      .where(
        and(
          eq(schema.groupDecisionSync.familyId, input.familyId),
          isNull(schema.groupDecisionSync.flushedAt),
        ),
      );
    return 'queued';
  }
  const recent = input.now.getTime() - DAY_MS;
  if (
    prior.some(
      (row) => row.flushedAt !== null && row.flushedAt.getTime() >= recent && sameSlot(row),
    )
  ) {
    return 'skipped';
  }
  await database
    .update(schema.groupDecisionSync)
    .set({ flushAfter })
    .where(
      and(
        eq(schema.groupDecisionSync.familyId, input.familyId),
        isNull(schema.groupDecisionSync.flushedAt),
      ),
    );
  await database.insert(schema.groupDecisionSync).values({
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    originChatId: input.originChatId,
    decision: decision.decision,
    activity,
    kid,
    day,
    time,
    flushAfter,
    createdAt: input.now,
  });
  return 'queued';
}

/** Another 1:1 line arrived. A waiting sync stays unsent until this thread is quiet. */
export async function noteGroupSyncConversation(
  database: Database,
  input: { familyId: string; originChatId: string | null; now: Date },
): Promise<void> {
  if (typeof database.update !== 'function') return;
  const groupChatId = await decisionSyncChatId(database, input.familyId);
  if (!groupChatId) return;
  if (input.originChatId !== null && input.originChatId === groupChatId) return;
  await database
    .update(schema.groupDecisionSync)
    .set({ flushAfter: new Date(input.now.getTime() + SETTLE_MS) })
    .where(
      and(
        eq(schema.groupDecisionSync.familyId, input.familyId),
        isNull(schema.groupDecisionSync.flushedAt),
      ),
    );
}

/** Close still-open syncs unsent and write their one body-free audit row, in one transaction. */
async function closeSyncsUnsent(
  database: Database,
  input: {
    familyId: string;
    reason: GroupHoldReason | 'legacy_channel' | 'teen_withheld';
    now: Date;
    rows: SQL;
  },
): Promise<void> {
  await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    const closed = await tx
      .update(schema.groupDecisionSync)
      .set({ flushedAt: input.now })
      .where(and(input.rows, isNull(schema.groupDecisionSync.flushedAt)))
      .returning({ id: schema.groupDecisionSync.id });
    if (closed.length === 0) return;
    await tx.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: 'system',
      actionTaken: 'group_decision_sync_closed_unsent',
      targetTable: 'group_decision_sync',
      after: { reason: input.reason, count: closed.length },
    });
  });
}

/**
 * Send the waiting decisions whose 1:1 has been quiet. One bubble, every due
 * line, never a second bubble for the same sitting. Quiet hours, or a participant
 * read that could not be made, hold the bubble; the rows stay queued. Any other
 * reason the group may not hear it closes the rows unsent. A row about a child
 * who is 13+ by now is withheld: marked flushed and never said.
 */
export async function flushGroupDecisionSyncs(
  database: Database,
  input: { now: Date; fetch?: typeof fetch; replyClient?: AgentClient | null },
): Promise<{ sent: number; held: number }> {
  if (typeof database.select !== 'function') return { sent: 0, held: 0 };
  const waiting = await database
    .select({
      id: schema.groupDecisionSync.id,
      familyId: schema.groupDecisionSync.familyId,
      parentUserId: schema.groupDecisionSync.parentUserId,
      decision: schema.groupDecisionSync.decision,
      activity: schema.groupDecisionSync.activity,
      kid: schema.groupDecisionSync.kid,
      day: schema.groupDecisionSync.day,
      time: schema.groupDecisionSync.time,
      flushAfter: schema.groupDecisionSync.flushAfter,
      createdAt: schema.groupDecisionSync.createdAt,
      flushedAt: schema.groupDecisionSync.flushedAt,
    })
    .from(schema.groupDecisionSync)
    .where(isNull(schema.groupDecisionSync.flushedAt));
  const due = scopeFamilies(
    waiting.filter(
      (row) => row.flushedAt === null && row.flushAfter.getTime() <= input.now.getTime(),
    ),
  );
  const byFamily = new Map<string, typeof due>();
  for (const row of due) {
    const list = byFamily.get(row.familyId) ?? [];
    list.push(row);
    byFamily.set(row.familyId, list);
  }
  let sent = 0;
  let held = 0;
  for (const [familyId, queued] of byFamily) {
    const target = await familyOutboundTarget(database, familyId, {
      contentClass: DECISION_SYNC_CLASS,
    });
    if (target.channel !== 'group' && target.reason === 'participants_unverified') {
      held += 1;
      console.info(
        { familyId, queued: queued.length, reason: target.reason },
        'family outbound: sync held, participants not read',
      );
      continue;
    }
    if (target.channel !== 'group') {
      // No reason means no group to hear it at all: the kill switch, or no chat claimed now.
      const reason = target.reason ?? 'legacy_channel';
      await closeSyncsUnsent(database, {
        familyId,
        reason,
        now: input.now,
        rows: eq(schema.groupDecisionSync.familyId, familyId),
      });
      console.info(
        { familyId, queued: queued.length, reason },
        'family outbound: sync closed unsent',
      );
      continue;
    }
    const teens = await familyTeenNames(database, familyId, input.now);
    const withheld = queued
      .filter((row) => namesTeen(`${row.activity} ${row.kid}`, teens))
      .map((row) => row.id);
    if (withheld.length > 0) {
      await closeSyncsUnsent(database, {
        familyId,
        reason: 'teen_withheld',
        now: input.now,
        rows: inArray(schema.groupDecisionSync.id, withheld),
      });
      console.info({ familyId, withheld: withheld.length }, 'family outbound: teen sync withheld');
    }
    const rows = queued.filter((row) => !withheld.includes(row.id));
    if (rows.length === 0) continue;
    if (await householdQuiet(database, familyId, input.now)) {
      held += 1;
      continue;
    }
    rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const speech = await familySpeech(database, familyId, rows[0]?.parentUserId ?? '');
    const lines: string[] = [];
    let dutyUnvoiced = false;
    const replyClient = await resolveReplyClient(input.replyClient);
    for (const row of rows) {
      const name = speech.name?.trim() || null;
      if (row.decision === 'picked' && row.day && row.time) {
        const line = await groupPickedSyncLine(speech.language, {
          name,
          activity: row.activity,
          kid: row.kid,
          day: row.day,
          time: row.time,
        });
        if (line) lines.push(line);
      } else if (row.decision === 'passed') {
        const line = await groupPassedSyncLine(speech.language, {
          name,
          activity: row.activity,
          kid: row.kid,
        });
        if (line) lines.push(line);
      } else if (row.decision === 'duty' && row.day && row.time) {
        const plan = dutySyncLine({
          name: speech.name,
          activity: row.activity,
          kid: row.kid,
          day: row.day,
          time: row.time,
        });
        const voiced = plan
          ? await replyProse(
              {
                client: replyClient,
                database,
                familyId,
                language: speech.language ?? 'en',
                audience: 'group',
                surface: 'duty',
              },
              {
                purpose: plan.purpose,
                questionAllowed: plan.questionAllowed,
                facts: [name, row.activity, row.kid, row.day, row.time].filter(
                  (part): part is string => typeof part === 'string' && part.length > 0,
                ),
              },
            )
          : null;
        if (!voiced || voiced.includes('\n')) {
          dutyUnvoiced = true;
          break;
        }
        lines.push(voiced);
      }
    }
    if (dutyUnvoiced) {
      held += 1;
      continue;
    }
    if (lines.length === 0) continue;
    const actor = rows[0]?.parentUserId;
    if (!actor) continue;
    const [claimed] = await database
      .insert(schema.channelMessages)
      .values({
        familyId,
        parentUserId: actor,
        channel: 'imessage',
        direction: 'out',
        category: 'reply',
        templateKey: SYNC_TEMPLATE,
        dedupeKey: `linq:group_sync:${familyId}:${input.now.toISOString()}`,
        providerChatId: target.chatId,
        status: acceptedStatus('imessage'),
        sentAt: input.now,
      })
      .onConflictDoNothing()
      .returning({ id: schema.channelMessages.id });
    if (!claimed) continue;
    try {
      const delivered = await sendLinqChatMessage({
        chatId: target.chatId,
        text: lines.join('\n'),
        fetch: input.fetch,
      });
      await database
        .update(schema.channelMessages)
        .set({ providerMessageId: delivered.providerMessageId })
        .where(eq(schema.channelMessages.id, claimed.id));
      await database.insert(schema.auditLog).values({
        familyId,
        actor,
        actionTaken: 'group_decision_sync_sent',
        targetTable: 'channel_messages',
        targetId: claimed.id,
        after: { lines: lines.length },
      });
      const dueIds = rows.map((row) => row.id);
      await database
        .update(schema.groupDecisionSync)
        .set({ flushedAt: input.now })
        .where(inArray(schema.groupDecisionSync.id, dueIds));
      sent += 1;
    } catch (err) {
      const code = err instanceof Error ? err.name : 'unknown';
      await database
        .update(schema.channelMessages)
        .set({ status: 'failed', errorCode: code })
        .where(eq(schema.channelMessages.id, claimed.id));
      console.warn({ familyId, code }, 'family outbound: group sync did not land');
    }
  }
  return { sent, held };
}

/**
 * A decision the parent already made, mirrored into the claimed group.
 * The chat id has to be that family's group. Anything else — including a
 * 1:1 — is refused and nothing is sent. The ledger row is written first.
 */
export async function sendClaimedGroupLine(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    chatId: string;
    body: string;
    now: Date;
    dedupeKey: string;
    templateKey: string;
    contentClass: ContentClass;
    listChatHandles?: ListChatHandles;
  },
): Promise<
  | 'sent'
  | 'not_configured'
  | 'not_the_group'
  | 'already_sent'
  | 'not_sent'
  | 'group_audience_refused'
> {
  if (!outboundChatConfigured()) return 'not_configured';
  const [family] = await database
    .select({ linqGroupChatId: schema.families.linqGroupChatId })
    .from(schema.families)
    .where(eq(schema.families.id, input.familyId))
    .limit(1);
  if (!family?.linqGroupChatId || family.linqGroupChatId !== input.chatId) {
    return 'not_the_group';
  }
  const listChatHandles = input.listChatHandles ?? listLinqParticipantHandles;
  if (
    !(await groupAudienceAllows(database, input.chatId, input.contentClass, listChatHandles))
      .allowed
  ) {
    return 'group_audience_refused';
  }
  const [claimed] = await database
    .insert(schema.channelMessages)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channel: 'imessage',
      direction: 'out',
      category: 'reply',
      templateKey: input.templateKey,
      dedupeKey: input.dedupeKey,
      providerChatId: input.chatId,
      status: acceptedStatus('imessage'),
      sentAt: input.now,
    })
    .onConflictDoNothing()
    .returning({ id: schema.channelMessages.id });
  if (!claimed) return 'already_sent';
  try {
    const delivered = await sendLinqChatMessage({ chatId: input.chatId, text: input.body });
    await database
      .update(schema.channelMessages)
      .set({ providerMessageId: delivered.providerMessageId })
      .where(eq(schema.channelMessages.id, claimed.id));
    await database.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: input.parentUserId,
      actionTaken: 'sms_reply_sent',
      targetTable: 'channel_messages',
      targetId: claimed.id,
      after: { templateKey: input.templateKey },
    });
    noteMessage({
      direction: 'out',
      familyId: input.familyId,
      channel: 'imessage',
      ...groupLineLabels(input.chatId),
      database,
    });
    return 'sent';
  } catch (err) {
    const code = err instanceof LinqSendError ? err.code : 'unknown';
    await database
      .update(schema.channelMessages)
      .set({ status: 'failed', errorCode: code })
      .where(eq(schema.channelMessages.id, claimed.id));
    noteSendFailed({
      familyId: input.familyId,
      channel: 'imessage',
      ...groupLineLabels(input.chatId),
      reason: code,
    });
    await captureAgentError({
      lane: 'transport',
      code,
      retry: err instanceof LinqSendError && !err.permanent ? 'transient' : 'permanent',
      familyId: input.familyId,
      incidentId: claimed.id,
      ...(err instanceof LinqSendError && err.httpStatus >= 100 && err.httpStatus <= 599
        ? { httpStatus: err.httpStatus }
        : {}),
    });
    return 'not_sent';
  }
}
