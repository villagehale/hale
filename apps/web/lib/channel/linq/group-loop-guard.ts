import { type Database, schema } from '@hale/db';
import { isEnabled } from '@hale/flags';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { isParentRole } from '~/lib/channel/role-scope';
import { resolveVerifiedChannelByPhone } from '~/lib/channels/sms-consent-core';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { type OpsPage, type OpsPagerOutcome, pageOps } from '~/lib/monitoring/failure-page';
import { linqChatAuditKey } from './family-audit';
import { realHumanPhone } from './group-coparent';
import { nonParentWithoutLiveSeat } from './group-members';
import { presentHouseholds } from './multi-family';

/**
 * VIL-728, VIL-767 — Hale never ping-pongs with another bot in a group chat.
 *
 * Decided by behaviour in code, never by reading a word of the message:
 *
 * - WHO spoke. A person is someone seated in this chat ({@link groupSpeakerOf}). Anyone
 *   else (an unknown number, an Apple ID email, Hale's own line, a Hale parent who is not
 *   seated here) is unseated, and nothing they do can end a run.
 * - HOW MUCH Hale answered them since. A run opens at the first unseated message after the
 *   last person spoke. The door counts what Hale sent into the chat while it answered each
 *   unseated turn (group-reply-tally.ts) onto the run. There is no time window, so a slow
 *   bot reaches the cap like a fast one. A reminder, or a reply to a person, is not sent
 *   while an unseated turn is answered, so it is never counted.
 * - At the cap, the chat goes quiet: Hale answers no unseated sender there, sends nothing
 *   and announces nothing, until a person speaks. The trip is audited and pages #ops once.
 *
 * A person is never held by this guard, so a group of people talking to each other and to
 * Hale is untouched. The cap is a setting ({@link groupLoopGuardCap}), not a phrase anyone
 * reads. Behind `GROUP_LOOP_GUARD_ENABLED`, exactly `true`; off, nothing here runs.
 */

export function groupLoopGuardEnabled(): boolean {
  return isEnabled('group-loop-guard');
}

/** Env name of the cap. Config, not a flag: the flag turns the guard on, this tunes it. */
export const GROUP_LOOP_GUARD_CAP_ENV = 'GROUP_LOOP_GUARD_CAP';

/** Hale's replies to unseated senders, with no person speaking, before the chat goes quiet. */
export const GROUP_LOOP_GUARD_CAP_DEFAULT = 5;

/** The largest cap the setting accepts. Above it the guard would not be a guard. */
export const GROUP_LOOP_GUARD_CAP_MAX = 50;

/**
 * The cap. Unset is the default. Anything but a whole number from 1 to
 * {@link GROUP_LOOP_GUARD_CAP_MAX}, written plainly, is the default and is logged.
 */
export function groupLoopGuardCap(env: Record<string, string | undefined> = process.env): number {
  const raw = env[GROUP_LOOP_GUARD_CAP_ENV];
  if (raw === undefined || raw.trim() === '') return GROUP_LOOP_GUARD_CAP_DEFAULT;
  const value = Number(raw.trim());
  if (
    !Number.isInteger(value) ||
    String(value) !== raw.trim() ||
    value < 1 ||
    value > GROUP_LOOP_GUARD_CAP_MAX
  ) {
    console.warn(
      { outcome: 'group_loop_guard_cap_invalid', default: GROUP_LOOP_GUARD_CAP_DEFAULT },
      'group loop guard: GROUP_LOOP_GUARD_CAP is not a whole number from 1 to 50; using the default',
    );
    return GROUP_LOOP_GUARD_CAP_DEFAULT;
  }
  return value;
}

/** A connection or the transaction it is already inside. */
type DbOrTx = Database | Parameters<Parameters<Database['transaction']>[0]>[0];

/** Every household this chat belongs to: the claimed group, its roster, a shared chat's. */
async function familiesInChat(database: DbOrTx, chatId: string): Promise<string[]> {
  const claimed = await database
    .select({ id: schema.families.id })
    .from(schema.families)
    .where(eq(schema.families.linqGroupChatId, chatId));
  const rostered = await database
    .select({ familyId: schema.linqGroupRosters.familyId })
    .from(schema.linqGroupRosters)
    .where(eq(schema.linqGroupRosters.chatId, chatId));
  const joined = await database
    .select({ familyId: schema.linqMultiFamilyJoins.familyId })
    .from(schema.linqMultiFamilyJoins)
    .where(
      and(
        eq(schema.linqMultiFamilyJoins.chatId, chatId),
        isNull(schema.linqMultiFamilyJoins.leftAt),
      ),
    );
  const shared = await presentHouseholds(database, chatId, {
    includeStopped: true,
    includeLeft: false,
  });
  return [
    ...new Set([
      ...claimed.map((row) => row.id),
      ...rostered.flatMap((row) => (row.familyId ? [row.familyId] : [])),
      ...joined.map((row) => row.familyId),
      ...shared,
    ]),
  ];
}

export type GroupSpeaker =
  /** Seated in this chat. Never held, and their message ends a run. */
  | 'person'
  /** Anyone else. Counted, and held once the chat is quiet. */
  | 'unseated'
  /**
   * A Hale parent in a chat no household holds. Nobody can be seated there, so holding them
   * could lock the chat for good: they are answered as today and end nothing.
   */
  | 'parent_unheld_chat';

/**
 * Who this sender is in this chat. Seated is a live household or shared-group seat, a Hale
 * family's person Hale has placed in the chat, or a member of a family that holds it whom
 * the household door answers as one ({@link nonParentWithoutLiveSeat}). A presence row with
 * no family is a number Hale only saw here, which is what a bot looks like. Never reads the
 * message.
 */
export async function groupSpeakerOf(
  database: Database,
  chatId: string,
  senderHandle: string,
): Promise<GroupSpeaker> {
  const phone = realHumanPhone(senderHandle);
  if (!phone) return 'unseated';
  const hash = phoneBlindIndex(phone);

  const household = schema.linqGroupMembers;
  const [householdSeat] = await database
    .select({ id: household.id })
    .from(household)
    .where(
      and(
        eq(household.chatId, chatId),
        eq(household.phoneE164Hash, hash),
        isNull(household.removedAt),
      ),
    )
    .limit(1);
  if (householdSeat) return 'person';

  const shared = schema.linqMultiFamilyMembers;
  const [sharedSeat] = await database
    .select({ id: shared.id })
    .from(shared)
    .where(and(eq(shared.chatId, chatId), eq(shared.phoneE164Hash, hash), isNull(shared.removedAt)))
    .limit(1);
  if (sharedSeat) return 'person';

  const people = schema.linqSharedGroupPeople;
  const [placed] = await database
    .select({ id: people.id })
    .from(people)
    .where(
      and(eq(people.chatId, chatId), eq(people.phoneE164Hash, hash), isNotNull(people.familyId)),
    )
    .limit(1);
  if (placed) return 'person';

  const channel = await resolveVerifiedChannelByPhone(database, phone);
  if (!channel) return 'unseated';
  const [member] = await database
    .select({ role: schema.familyMembers.role })
    .from(schema.familyMembers)
    .where(
      and(
        eq(schema.familyMembers.familyId, channel.familyId),
        eq(schema.familyMembers.userId, channel.userId),
      ),
    )
    .limit(1);
  if (!member) return 'unseated';
  const holders = await familiesInChat(database, chatId);
  if (holders.length === 0) return isParentRole(member.role) ? 'parent_unheld_chat' : 'unseated';
  if (!holders.includes(channel.familyId)) return 'unseated';
  const waitsForASeat = await nonParentWithoutLiveSeat(database, { ...channel, chatId });
  return waitsForASeat ? 'unseated' : 'person';
}

export type GroupLoopGuardVerdict =
  /** The flag is off. Nothing was read or written. */
  | { verdict: 'off' }
  /** A tapback or vote in a chat no household holds: a 1:1, which this guard never touches. */
  | { verdict: 'not_group' }
  /** A person spoke. Any open run is closed; `resumed` when the chat had been quiet. */
  | { verdict: 'person'; resumed: boolean }
  /**
   * Not a person, under the cap. The turn runs as it would without the guard, and what Hale
   * sends in it is counted onto `run`. A null `run` is one that nothing is counted onto.
   */
  | { verdict: 'open'; haleSince: number; cap: number; run: Date | null }
  /**
   * Not a person, and the chat is quiet: Hale sends nothing for this message. `tripped` is
   * true for exactly one message, the one that took the chat quiet; `haleSince` is the count
   * that did it, and null on every later quiet message (nothing was counted).
   */
  | { verdict: 'quiet'; tripped: boolean; haleSince: number | null; cap: number; run: Date };

export interface GroupLoopGuardCheckPorts {
  /**
   * Test seam. Runs after the reply count is read and before the quiet write, so a test can
   * delete this run and open another between the two.
   */
  beforeQuiet?: () => Promise<void>;
}

/**
 * One group message, before any group path may answer it. Writes the run state; sends
 * nothing. Throws only when the database does, and the door runs the turn unguarded then.
 */
export async function checkGroupLoopGuard(
  database: Database,
  input: { chatId: string; senderHandle: string; now: Date },
  env: Record<string, string | undefined> = process.env,
  ports: GroupLoopGuardCheckPorts = {},
): Promise<GroupLoopGuardVerdict> {
  if (!groupLoopGuardEnabled()) return { verdict: 'off' };
  const speaker = await groupSpeakerOf(database, input.chatId, input.senderHandle);
  if (speaker === 'person') {
    const guards = schema.linqGroupLoopGuards;
    const closed = await database
      .delete(guards)
      .where(eq(guards.chatId, input.chatId))
      .returning({ quietSince: guards.quietSince });
    return { verdict: 'person', resumed: closed.some((row) => row.quietSince !== null) };
  }
  if (speaker === 'parent_unheld_chat') {
    return { verdict: 'open', haleSince: 0, cap: groupLoopGuardCap(env), run: null };
  }
  return unseatedTurn(database, input, env, ports);
}

/**
 * A tapback or a poll vote. Those webhooks do not say whether the chat is a group, so one
 * counts only in a chat a household holds. A person's is never held, and it does not end a
 * run: a tapback is not someone speaking.
 */
export async function checkGroupLoopGuardSignal(
  database: Database,
  input: { chatId: string; senderHandle: string; now: Date },
  env: Record<string, string | undefined> = process.env,
): Promise<GroupLoopGuardVerdict> {
  if (!groupLoopGuardEnabled()) return { verdict: 'off' };
  const speaker = await groupSpeakerOf(database, input.chatId, input.senderHandle);
  if (speaker === 'person') return { verdict: 'person', resumed: false };
  if ((await familiesInChat(database, input.chatId)).length === 0) return { verdict: 'not_group' };
  return unseatedTurn(database, input, env);
}

async function unseatedTurn(
  database: Database,
  input: { chatId: string; now: Date },
  env: Record<string, string | undefined>,
  ports: GroupLoopGuardCheckPorts = {},
): Promise<GroupLoopGuardVerdict> {
  const guards = schema.linqGroupLoopGuards;
  const cap = groupLoopGuardCap(env);
  await database
    .insert(guards)
    .values({
      chatId: input.chatId,
      runStartedAt: input.now,
      haleReplies: 0,
      updatedAt: input.now,
    })
    .onConflictDoNothing({ target: guards.chatId });
  const [run] = await database
    .select({
      runStartedAt: guards.runStartedAt,
      quietSince: guards.quietSince,
      haleReplies: guards.haleReplies,
    })
    .from(guards)
    .where(eq(guards.chatId, input.chatId));
  // A person spoke between the insert and this read and closed the run: nothing to count.
  if (!run) return { verdict: 'open', haleSince: 0, cap, run: null };
  if (run.quietSince) {
    const healed = await auditGroupLoopGuardQuiet(database, {
      chatId: input.chatId,
      haleSince: cap,
      cap,
      run: run.runStartedAt,
    });
    return { verdict: 'quiet', tripped: healed > 0, haleSince: null, cap, run: run.runStartedAt };
  }

  const haleSince = run.haleReplies;
  if (haleSince < cap) return { verdict: 'open', haleSince, cap, run: run.runStartedAt };

  await ports.beforeQuiet?.();

  // The quiet mark and the household audit commit together. The update names the run
  // that was counted, so a person who reset the chat in between is not muted by it.
  // A thrown write rolls the quiet mark back; this message is still held, and the next
  // one tries again.
  try {
    const committed = await database.transaction(async (tx) => {
      const took = await tx
        .update(guards)
        .set({ quietSince: input.now, updatedAt: input.now })
        .where(
          and(
            eq(guards.chatId, input.chatId),
            eq(guards.runStartedAt, run.runStartedAt),
            isNull(guards.quietSince),
          ),
        )
        .returning({ chatId: guards.chatId });
      if (took.length === 0) return false;
      await auditGroupLoopGuardQuiet(tx, {
        chatId: input.chatId,
        haleSince,
        cap,
        run: run.runStartedAt,
      });
      return true;
    });
    if (committed) {
      return { verdict: 'quiet', tripped: true, haleSince, cap, run: run.runStartedAt };
    }
  } catch (err) {
    console.error(
      {
        outcome: 'group_loop_guard_audit_failed',
        err: err instanceof Error ? err.name : 'unknown',
      },
      'group loop guard: the quiet mark was not kept because the audit row was not written',
    );
    return { verdict: 'quiet', tripped: false, haleSince, cap, run: run.runStartedAt };
  }

  const [again] = await database
    .select({ runStartedAt: guards.runStartedAt, quietSince: guards.quietSince })
    .from(guards)
    .where(eq(guards.chatId, input.chatId));
  if (!again || again.runStartedAt.getTime() !== run.runStartedAt.getTime()) {
    return { verdict: 'open', haleSince: 0, cap, run: again?.runStartedAt ?? null };
  }
  if (again.quietSince) {
    const healed = await auditGroupLoopGuardQuiet(database, {
      chatId: input.chatId,
      haleSince,
      cap,
      run: run.runStartedAt,
    });
    return { verdict: 'quiet', tripped: healed > 0, haleSince: null, cap, run: run.runStartedAt };
  }
  return { verdict: 'open', haleSince, cap, run: run.runStartedAt };
}

/**
 * Adds what Hale answered one unseated turn with to the run that let it through. A person
 * who spoke while Hale was answering closed that run, so nothing is added to a later one.
 */
export async function countGroupReplies(
  database: Database,
  input: { chatId: string; run: Date; replies: number; now: Date },
): Promise<void> {
  const guards = schema.linqGroupLoopGuards;
  await database
    .update(guards)
    .set({
      haleReplies: sql`${guards.haleReplies} + ${input.replies}`,
      updatedAt: input.now,
    })
    .where(and(eq(guards.chatId, input.chatId), eq(guards.runStartedAt, input.run)));
}

export interface GroupLoopGuardPorts {
  /** Production pages #ops through {@link pageOps} (one page per hour, no ids). */
  page?: (page: OpsPage) => Promise<OpsPagerOutcome>;
}

export interface GroupLoopGuardTrip {
  /** Families that got the internal audit row: every household in the chat. */
  audited: number;
  /** A failed audit write is named here and in the log, never folded into `audited`. */
  auditFailed: boolean;
  page: OpsPagerOutcome | 'page_threw';
}

/**
 * One audit row per household and run that does not already have one. The chat is named by
 * its keyed index, never the raw Linq id, and the run by when it started. Returns how many
 * rows were written. Throws when the write throws, so a caller inside the quiet transaction
 * can roll it back.
 */
async function auditGroupLoopGuardQuiet(
  database: DbOrTx,
  input: { chatId: string; haleSince: number; cap: number; run: Date },
): Promise<number> {
  const families = await familiesInChat(database, input.chatId);
  if (families.length === 0) return 0;
  const chatKey = linqChatAuditKey(input.chatId).chatKey;
  const run = input.run.toISOString();
  const existing = await database
    .select({ familyId: schema.auditLog.familyId })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.actionTaken, 'linq_group_loop_guard_quiet'),
        sql`${schema.auditLog.after}->>'chatKey' = ${chatKey}`,
        sql`${schema.auditLog.after}->>'run' = ${run}`,
      ),
    );
  const have = new Set(existing.map((row) => row.familyId));
  const missing = families.filter((familyId) => !have.has(familyId));
  if (missing.length === 0) return 0;
  await database.insert(schema.auditLog).values(
    missing.map((familyId) => ({
      familyId,
      actor: 'system',
      actionTaken: 'linq_group_loop_guard_quiet',
      targetTable: 'linq_group_loop_guards',
      targetId: chatKey,
      after: { haleSince: input.haleSince, cap: input.cap, chatKey, run },
    })),
  );
  return missing.length;
}

/**
 * The ops event for the one message that took a chat quiet: the household audit (idempotent;
 * the quiet transaction already wrote it) and one ops page. Never throws: a failure here
 * does not undo the quiet, it is named in the result and logged.
 */
export async function noteGroupLoopGuardTrip(
  database: Database,
  input: { chatId: string; haleSince: number; cap: number; run: Date },
  ports: GroupLoopGuardPorts = {},
): Promise<GroupLoopGuardTrip> {
  let audited = 0;
  let auditFailed = false;
  try {
    audited = await auditGroupLoopGuardQuiet(database, input);
  } catch (err) {
    auditFailed = true;
    console.error(
      {
        outcome: 'group_loop_guard_audit_failed',
        err: err instanceof Error ? err.name : 'unknown',
      },
      'group loop guard: the chat is quiet but the audit row was not written',
    );
  }
  const paged = await pageGuard(
    database,
    { site: 'group_loop_guard_tripped', facts: {}, count: input.haleSince },
    ports,
  );
  return { audited, auditFailed, page: paged };
}

/**
 * The guard could not read its state, so this turn runs unguarded, or could not write down
 * what Hale answered. Never throws.
 */
export function noteGroupLoopGuardUnread(
  database: Database,
  ports: GroupLoopGuardPorts = {},
): Promise<OpsPagerOutcome | 'page_threw'> {
  return pageGuard(database, { site: 'group_loop_guard_unread', facts: {} }, ports);
}

async function pageGuard(
  database: Database,
  opsPage: OpsPage,
  ports: GroupLoopGuardPorts,
): Promise<OpsPagerOutcome | 'page_threw'> {
  const page = ports.page ?? ((p: OpsPage) => pageOps(database, p));
  try {
    return await page(opsPage);
  } catch (err) {
    console.error(
      { outcome: 'group_loop_guard_page_threw', err: err instanceof Error ? err.name : 'unknown' },
      'group loop guard: the ops page did not land',
    );
    return 'page_threw';
  }
}
