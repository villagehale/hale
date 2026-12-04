import { randomUUID } from 'node:crypto';
import type { AgentClient } from '@hale/agent';
import { type Database, schema } from '@hale/db';
import type { ActionType, CalendarPlacementPayload } from '@hale/types';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { calendarInstantsClose, calendarTitlesEqual } from '~/lib/channel/calendar-ask';
import { linqGroupCalendarPrivateOkEnabled } from '~/lib/channel/linq/config';
import { linqChatBlindIndex } from '~/lib/crypto/blind-index';
import { standingCalendarOfferId } from '~/lib/integrations/email-alert-offer';
import { dedupHashFor, recordVerdict } from '~/lib/pipeline/record';
import { reviewAction } from '~/lib/pipeline/review';

/**
 * VIL-221 · C2 — how a texted instruction becomes a HELD draft.
 *
 * This is the mint-placements / draftInlineAction mold with one thing changed: the
 * trigger. The engine is identical on purpose — a change a parent asked for by text
 * must arrive in the approvals queue indistinguishable from one they asked for by tap,
 * carrying the same synthetic event, the same reviewer verdict (rule #3), and the same
 * audit rows (rule #6). Anything less would mean two spines that can disagree about
 * what is allowed, and the text one would be the weaker.
 *
 * It NEVER executes (rule #4). `drafted_for_approval` is the terminal state here; the
 * family_events write happens later, if and only if the parent approves and the
 * executor's calendar_add / _move / _cancel runs. That is why the reply the coach
 * writes is always future-tense.
 *
 * The dedup hash carries a fresh uuid, deliberately — the same choice draftInlineAction
 * makes and the OPPOSITE of the week-plan composer's. A recompose re-deriving the same
 * placement should collide; a parent asking twice should not. A conversation where the
 * second "actually, cancel it" silently did nothing (because the first had been
 * declined and its hash was permanent) is the worse failure.
 */

export const CHANNEL_SOURCE = 'channel_sms';
const CHANNEL_EVENT_TYPE = 'channel_sms.calendar_intent';
export const CHANNEL_AUDIT_ACTION = 'channel_sms.calendar_drafted';

/** The three schedule verbs C2 can draft. A strict subset of ActionType so a caller
 * cannot route an arbitrary action type through the texting surface. */
export type ChannelCalendarActionType = Extract<
  ActionType,
  'calendar_add' | 'calendar_move' | 'calendar_cancel'
>;

export interface ChannelDraftInput {
  familyId: string;
  /** The texting parent — audit actor (rule #6 / PIPEDA "who asked"). */
  actor: string;
  actionType: ChannelCalendarActionType;
  payload: CalendarPlacementPayload;
  /** Why this draft exists, in one line — the reviewer's rationale and the trail's. */
  rationale: string;
  /** True when the change targets a 13+ child's item, so the synthetic event carries
   * the teen flag the downstream redaction cap reads (rule #1). Age-derived by the
   * caller from the resolved row, never a stored flag. */
  teenContent: boolean;
  /**
   * VIL-719 · written off the yes list, for a caller that promotes the draft once its ask
   * is confirmed sent. From the first write, so a crash at any later point fails closed.
   */
  heldUntilAsked?: boolean;
}

export interface ChannelDraftResult {
  actionId: string;
}

/**
 * The turn a calendar_add is asked on (VIL-525). `private` is a 1:1 thread. `group` is the
 * group chat the turn ran in, which may be a chat that is not the household's own group;
 * `chatId` is null when the turn did not say which chat it was. In memory only: the
 * provider's chat id is never written to a row.
 */
export type DraftOrigin = { surface: 'private' } | { surface: 'group'; chatId: string | null };

/**
 * What a calendar_add's mint row records: the chat as a keyed index rather than the
 * provider's id, and whether it was the family's household group when the draft was
 * minted, so a later change of household chat does not move the draft.
 */
type RecordedOrigin =
  | { surface: 'private' }
  | { surface: 'group'; chatKey: string; household: boolean };

/**
 * The one place a draft is answered (VIL-525). A draft asked in the household group is
 * that group's question. Every other draft, including one asked in a shared or unclaimed
 * chat, waits on the family's private threads: a shared chat is read by other households.
 * `originChatKey` is the chat a private-surface draft was asked in, so a repeat ask there
 * finds it.
 */
export type ApprovalSurface =
  | { surface: 'household_group'; chatKey: string }
  | { surface: 'private'; originChatKey: string | null };

export function draftOriginForTurn(turn: {
  audience: 'direct' | 'group';
  groupChatId?: string | null;
}): DraftOrigin {
  return turn.audience === 'group'
    ? { surface: 'group', chatId: turn.groupChatId ?? null }
    : { surface: 'private' };
}

/**
 * What an ask already has waiting. `already_pending` names the draft, `already_asked` the
 * standing offer. `group_chat_unknown` is a group ask whose chat is not known: no thread
 * could approve a draft of it, so none is minted.
 */
export type PendingCalendarAdd =
  | { outcome: 'already_pending' | 'already_asked'; id: string }
  | { outcome: 'none' | 'group_chat_unknown' };

/**
 * The seam the tools draft through. Injected so the tool tests drive the DRAFTING RULES
 * (the per-turn cap, the event resolution, the refusals) against a fake, while the
 * production binding runs the real reviewer against real Claude — which is where rule
 * #8 puts the model, in the eval and in prod, never in a unit test.
 */
export interface ChannelDraftPort {
  draft(input: ChannelDraftInput): Promise<ChannelDraftResult>;
  /**
   * A `calendar_add` already waiting on this occasion, or the offer that already
   * asked it. Absent on a port that does not look — the tool then drafts, which is
   * what every test double did before VIL-513.
   */
  pendingIdentical?(input: {
    familyId: string;
    title: string;
    startsAt: string;
    childId: string | null;
  }): Promise<PendingCalendarAdd>;
  /**
   * Where the parent's yes to a draft of this kind is given, told to the model so a group
   * reply does not ask for a yes the group cannot give (VIL-595). Only a group turn's port
   * has it: a 1:1 turn's drafts wait in that same private text. Null when the group chat
   * is not known, which drafts nothing.
   */
  approvalWaitsIn?(input: {
    familyId: string;
    actionType: ChannelCalendarActionType;
  }): Promise<GroupApprovalPlace | null>;
}

/** `this_group`: a yes in this household group approves it. `private_texts`: only a yes
 * in a parent's private text with Hale does. */
export type GroupApprovalPlace = 'this_group' | 'private_texts';

/**
 * Bound to one turn: every draft it mints records that turn's origin, and every ask it
 * checks is scoped to it.
 */
export function productionChannelDraftPort(
  database: Database,
  client: AgentClient,
  turn: { now: Date; parentUserId: string; origin: DraftOrigin },
): ChannelDraftPort {
  return {
    draft: (input) =>
      mintChannelCalendarDraft({ ...input, origin: turn.origin }, database, client, turn.now),
    pendingIdentical: (input) =>
      findPendingIdenticalCalendarAdd(database, {
        ...input,
        parentUserId: turn.parentUserId,
        now: turn.now,
        origin: turn.origin,
      }),
    ...(turn.origin.surface === 'group'
      ? {
          approvalWaitsIn: (input: { familyId: string; actionType: ChannelCalendarActionType }) =>
            groupApprovalPlace(database, input.familyId, turn.origin, input.actionType),
        }
      : {}),
  };
}

/** Only a household-group add is answered in the group; every other draft is private. */
async function groupApprovalPlace(
  database: Database,
  familyId: string,
  origin: DraftOrigin,
  actionType: ChannelCalendarActionType,
): Promise<GroupApprovalPlace | null> {
  if (actionType !== 'calendar_add') return 'private_texts';
  const recorded = await recordOrigin(database, familyId, origin);
  if (recorded === 'group_chat_unknown') return null;
  if (linqGroupCalendarPrivateOkEnabled()) return 'private_texts';
  return approvalSurfaceOf(recorded).surface === 'household_group' ? 'this_group' : 'private_texts';
}

async function recordOrigin(
  database: Database,
  familyId: string,
  origin: DraftOrigin,
): Promise<RecordedOrigin | 'group_chat_unknown'> {
  if (origin.surface === 'private') return origin;
  if (origin.chatId === null) return 'group_chat_unknown';
  const [family] = await database
    .select({ chatId: schema.families.linqGroupChatId })
    .from(schema.families)
    .where(eq(schema.families.id, familyId));
  return {
    surface: 'group',
    chatKey: linqChatBlindIndex(origin.chatId),
    household: family?.chatId === origin.chatId,
  };
}

function approvalSurfaceOf(origin: RecordedOrigin): ApprovalSurface {
  if (origin.surface === 'private') return { surface: 'private', originChatKey: null };
  return origin.household
    ? { surface: 'household_group', chatKey: origin.chatKey }
    : { surface: 'private', originChatKey: origin.chatKey };
}

function parseRecordedOrigin(after: unknown): RecordedOrigin | null {
  const origin = (
    after as { origin?: { surface?: unknown; chatKey?: unknown; household?: unknown } } | null
  )?.origin;
  if (origin?.surface === 'private') return { surface: 'private' };
  if (
    origin?.surface === 'group' &&
    typeof origin.chatKey === 'string' &&
    typeof origin.household === 'boolean'
  ) {
    return { surface: 'group', chatKey: origin.chatKey, household: origin.household };
  }
  return null;
}

/**
 * A `group_plan.drafted` row's chat key. A stamp written before the key carries the raw
 * chat id (VIL-443), which is keyed on read: audit rows are never rewritten.
 */
export function stampChatKey(after: unknown): string | null {
  const stamp = after as { chatKey?: unknown; chatId?: unknown } | null | undefined;
  if (typeof stamp?.chatKey === 'string') return stamp.chatKey;
  return typeof stamp?.chatId === 'string' ? linqChatBlindIndex(stamp.chatId) : null;
}

/**
 * Each action's approval surface, which listing and dedupe both read. The mint row's
 * recorded origin when it has one. A draft minted before origins were recorded is read
 * from the group-plan stamp, which only the household group ever got: stamped is that
 * group, and unstamped is private.
 */
export async function calendarDraftApprovalSurfaces(
  database: Database,
  familyId: string,
  actionIds: readonly string[],
): Promise<ReadonlyMap<string, ApprovalSurface>> {
  if (actionIds.length === 0) return new Map();
  const rows = await database
    .select({
      targetId: schema.auditLog.targetId,
      actionTaken: schema.auditLog.actionTaken,
      after: schema.auditLog.after,
    })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, familyId),
        eq(schema.auditLog.targetTable, 'actions'),
        inArray(schema.auditLog.actionTaken, [CHANNEL_AUDIT_ACTION, 'group_plan.drafted']),
        inArray(schema.auditLog.targetId, [...actionIds]),
      ),
    );
  const recorded = new Map<string, RecordedOrigin>();
  const stamped = new Map<string, string>();
  for (const row of rows) {
    if (!row.targetId) continue;
    if (row.actionTaken === CHANNEL_AUDIT_ACTION) {
      const origin = parseRecordedOrigin(row.after);
      if (origin) recorded.set(row.targetId, origin);
      continue;
    }
    const chatKey = stampChatKey(row.after);
    if (chatKey) stamped.set(row.targetId, chatKey);
  }
  return new Map(
    actionIds.map((id): [string, ApprovalSurface] => {
      const origin = recorded.get(id);
      if (origin) return [id, approvalSurfaceOf(origin)];
      const chatKey = stamped.get(id);
      return [
        id,
        chatKey === undefined
          ? { surface: 'private', originChatKey: null }
          : { surface: 'household_group', chatKey },
      ];
    }),
  );
}

/**
 * A household-group ask reuses only that group's drafts. A private ask reuses any
 * private-surface draft, a shared chat's included. An ask in a shared chat reuses only a
 * private-surface draft asked in that same chat.
 */
function sameApprovalSurface(draft: ApprovalSurface | undefined, ask: ApprovalSurface): boolean {
  if (ask.surface === 'household_group') {
    return draft?.surface === 'household_group' && draft.chatKey === ask.chatKey;
  }
  if (draft?.surface !== 'private') return false;
  return ask.originChatKey === null || draft.originChatKey === ask.originChatKey;
}

/**
 * The drafted add for this occasion, or the offer that already asked it.
 *
 * Only drafts on the ask's approval surface and for the same child are candidates. Among those, a
 * minute-off clock is the draft already waiting (VIL-525) and hours apart is not; the
 * newest wins. A standing offer is the private ask that already went out, so a private
 * ask for the same occasion does not mint a second draft. A group ask never answers a
 * private offer.
 */
export async function findPendingIdenticalCalendarAdd(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    title: string;
    startsAt: string;
    childId: string | null;
    now: Date;
    origin: DraftOrigin;
  },
): Promise<PendingCalendarAdd> {
  const origin = await recordOrigin(database, input.familyId, input.origin);
  if (origin === 'group_chat_unknown') {
    console.info(
      { familyId: input.familyId, outcome: 'group_chat_unknown' },
      'texted calendar add: group chat unknown, nothing drafted',
    );
    return { outcome: 'group_chat_unknown' };
  }
  const rows = await database
    .select({ id: schema.actions.id, payload: schema.actions.payload })
    .from(schema.actions)
    .where(
      and(
        eq(schema.actions.familyId, input.familyId),
        eq(schema.actions.userVisibleState, 'drafted_for_approval'),
        eq(schema.actions.actionType, 'calendar_add'),
      ),
    )
    // No row limit: audience and child are read after the query, so a page of newer
    // drafts for another chat or child would hide the one this ask is about. A draft
    // never expires, so there is no drafted_at window either (VIL-595).
    .orderBy(desc(schema.actions.draftedAt));
  // The occasion first, in memory, so the audit read below names only this occasion's
  // drafts rather than every add the family has waiting.
  const sameOccasion = rows.filter((row) => {
    const payload = row.payload as { title?: unknown; startsAt?: unknown; childId?: unknown };
    const childId = typeof payload.childId === 'string' ? payload.childId : null;
    return (
      childId === input.childId &&
      typeof payload.title === 'string' &&
      typeof payload.startsAt === 'string' &&
      calendarTitlesEqual(payload.title, input.title) &&
      calendarInstantsClose(payload.startsAt, input.startsAt)
    );
  });
  const surfaces = await calendarDraftApprovalSurfaces(
    database,
    input.familyId,
    sameOccasion.map((row) => row.id),
  );
  const askSurface = approvalSurfaceOf(origin);
  const hit = sameOccasion.find((row) => sameApprovalSurface(surfaces.get(row.id), askSurface));
  if (hit) return { outcome: 'already_pending', id: hit.id };
  if (input.origin.surface === 'group') return { outcome: 'none' };
  const offerId = await standingCalendarOfferId(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    title: input.title,
    startsAt: input.startsAt,
    now: input.now,
  });
  return offerId ? { outcome: 'already_asked', id: offerId } : { outcome: 'none' };
}

export async function mintChannelCalendarDraft(
  input: ChannelDraftInput & { origin: DraftOrigin },
  database: Database,
  client: AgentClient,
  now: Date = new Date(),
): Promise<ChannelDraftResult> {
  const dedupHash = dedupHashFor(input.familyId, CHANNEL_SOURCE, randomUUID());
  // `satisfies` rather than an annotation: the inferred literal type carries an
  // implicit index signature (an interface does not), which is what drizzle's jsonb
  // column and DraftedAction's payload both require.
  const payload = { ...input.payload, action_hash: dedupHash } satisfies CalendarPlacementPayload;
  const childId = input.payload.childId ?? null;
  // Only an add is a group's plan (the stamp's own rule). A move or cancel is answered
  // on the 1:1 list, wherever it was asked.
  const origin =
    input.actionType === 'calendar_add'
      ? await recordOrigin(database, input.familyId, input.origin)
      : null;
  if (origin === 'group_chat_unknown') {
    // No thread could approve it (VIL-525). The tool checks first; this is the backstop.
    throw new Error('group_chat_unknown: a group add with no chat is not drafted');
  }

  const insertedEvent = await database
    .insert(schema.events)
    .values({
      familyId: input.familyId,
      source: CHANNEL_SOURCE,
      eventType: CHANNEL_EVENT_TYPE,
      childId,
      teenContent: input.teenContent,
      // The parent's own words are NOT copied here (rule #1): the message body lives in
      // exactly one place (the conversation thread). Nor is the title: the action's
      // payload already carries it, and a second clear copy is one more to redact.
      payload: { actionType: input.actionType },
      classifierSuggestion: { kind: 'autonomous_action', actionType: input.actionType },
      classifiedAt: now,
      dedupHash,
      status: 'drafted',
    })
    .onConflictDoNothing({ target: [schema.events.familyId, schema.events.dedupHash] })
    .returning({ id: schema.events.id });

  const eventId = insertedEvent[0]?.id;
  if (!eventId) {
    throw new Error('mintChannelCalendarDraft: events insert returned no row');
  }

  const insertedAction = await database
    .insert(schema.actions)
    .values({
      eventId,
      familyId: input.familyId,
      actionType: input.actionType,
      payload,
      userVisibleState: input.heldUntilAsked ? 'needs_human' : 'drafted_for_approval',
    })
    .onConflictDoNothing({ target: schema.actions.eventId })
    .returning({ id: schema.actions.id });

  const actionId = insertedAction[0]?.id;
  if (!actionId) {
    throw new Error('mintChannelCalendarDraft: actions insert returned no row');
  }

  await database.insert(schema.auditLog).values({
    familyId: input.familyId,
    actor: input.actor,
    actionTaken: CHANNEL_AUDIT_ACTION,
    targetTable: 'actions',
    targetId: actionId,
    after: { actionType: input.actionType, dedupHash, childId, ...(origin ? { origin } : {}) },
  });

  // Rule #3: /api/actions/:id/approve rejects any draft whose reviewer verdict is not
  // 'approved', so a draft minted without a verdict is structurally un-approvable — the
  // parent would text YES and nothing would happen. The verdict does not execute
  // anything; it only makes the parent's yes capable of doing so.
  const verdict = await reviewAction(
    {
      familyId: input.familyId,
      draft: {
        id: actionId,
        eventId,
        familyId: input.familyId,
        actionType: input.actionType,
        payload,
        draftConfidence: 1,
        rationale: input.rationale,
        recipientVisibility: 'internal_only',
        draftedAt: now.toISOString(),
      },
    },
    database,
    client,
  );

  await recordVerdict(database, {
    familyId: input.familyId,
    eventId,
    actionId,
    actionType: input.actionType,
    verdict: verdict.verdict,
    usage: verdict.usage,
    costUsd: verdict.costUsd,
    model: verdict.model,
  });

  return { actionId };
}
