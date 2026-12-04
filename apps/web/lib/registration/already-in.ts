import type { AgentClient } from '@hale/agent';
import { pickLane } from '@hale/agent';
import { type Database, type ProgramDomain, householdFamilyEvent, schema } from '@hale/db';
import { TEENAGER_START_MONTHS, ageInMonths } from '@hale/types';
import { and, eq, gte, inArray, isNull, lte } from 'drizzle-orm';
import { z } from 'zod';
import { noteTaskCompleted } from '~/lib/analytics/product-hooks';
import { isParentRole } from '~/lib/channel/role-scope';
import { loadCronSkill } from '~/lib/cron/skill';
import { hasLinkShape, noteLinkGate } from '~/lib/format/link-shape';
import {
  REMINDER_OFFSETS,
  type ReminderOffset,
  reminderFireAt,
} from '~/lib/loop/reminders/schedule';
import { HOT_SMS_CLIENT_OPTIONS, budgetedAnthropic } from '~/lib/pipeline/client';
import { forceToolJson } from '~/lib/pipeline/structured';
import { torontoDistrictName } from '~/lib/registration/fsa-municipalities';
import { recordRegistrationOutcome } from './sequence/reply';
import { PROGRAM_DOMAIN_LABEL } from './sequence/shortlist';

/**
 * VIL-937. "We already registered" / "we got in" before the check-in window.
 *
 * The check-in matcher only files an exact word once the morning has opened, so a
 * parent who is already in never sets the outcome and both crons still send. This
 * read runs on any wording, in any language. Watches for the same opening are one
 * group. Code stops only the ids it handed over for the openings the read named.
 * A failed read cancels nothing and sends nothing: the coach answers the turn.
 */

export const ALREADY_IN_SKILL = 'registration-already-in';
export const ALREADY_IN_TOOL = 'registration_already_in';
const ALREADY_IN_MAX_TOKENS = 400;
const ALREADY_IN_TOOL_DESCRIPTION =
  'Return whether the parent is already registered or got in for one of these watches.';

export interface AlreadyInWatch {
  /** The id to return for this opening. One of `watchIds`. */
  id: string;
  /** Town, season, and program kind. Several kinds share one opening. */
  what: string;
  /** When it opens, or null. The earliest clock when the reminders disagree. */
  opensAt: string | null;
  /** The child, or null for the household. A 13+ child's name is not included. */
  child: string | null;
  /** Every armed sequence on this opening. These are the only ids code may stop. */
  watchIds: string[];
}

/** One armed sequence, before openings are grouped. */
export interface OpeningMember {
  id: string;
  what: string;
  opensAt: string | null;
  child: string | null;
  childId: string | null;
  municipality: string | null;
  cycleLabel: string | null;
  district: string | null;
}

export interface AlreadyInReadInput {
  message: string;
  watches: AlreadyInWatch[];
}

export interface AlreadyInReading {
  alreadyIn: boolean;
  watchIds: string[];
  reply: string;
}

export interface AlreadyInReader {
  /** Null: the read failed after its retry. The turn is not cancelled. */
  read(input: AlreadyInReadInput): Promise<AlreadyInReading | null>;
}

const alreadyInReadingSchema = z.object({
  alreadyIn: z.boolean(),
  watchIds: z.array(z.string()),
  reply: z.string(),
});

const ALREADY_IN_SCHEMA = {
  type: 'object',
  properties: {
    alreadyIn: { type: 'boolean' },
    watchIds: { type: 'array', items: { type: 'string' } },
    reply: { type: 'string' },
  },
  required: ['alreadyIn', 'watchIds', 'reply'],
  additionalProperties: false,
} as const;

/**
 * A name for the prompt, or null. A teenager's name stays off the read: the opening
 * is still its own group, keyed by the child, so it is not stopped with a sibling's.
 */
export function childForPrompt(
  child: { name: string; dateOfBirth: string } | null,
  now: Date,
): string | null {
  if (child === null) return null;
  if (ageInMonths(child.dateOfBirth, now) >= TEENAGER_START_MONTHS) return null;
  return child.name;
}

/**
 * Same opening: one child (or the household), one municipality, one season, one
 * district. Program kind and clock are not part of it, so a seeded swim watch and
 * the recreation watch a parent asked to be reminded about stop together. A link
 * with no municipality stays its own opening. A different district, season, or
 * child does not join.
 */
function openingKey(
  member: Pick<OpeningMember, 'id' | 'childId' | 'municipality' | 'cycleLabel' | 'district'>,
): string {
  if (!member.municipality || !member.cycleLabel) return `watch|${member.id}`;
  return [
    'window',
    member.childId ?? '',
    member.municipality,
    member.cycleLabel,
    member.district ?? '',
  ].join('|');
}

function byId(a: { id: string }, b: { id: string }): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

/** One prompt row per opening. The representative id is the first member id. */
export function groupWatchesByOpening(members: readonly OpeningMember[]): AlreadyInWatch[] {
  const groups = new Map<string, OpeningMember[]>();
  for (const member of members) {
    const key = openingKey(member);
    const list = groups.get(key);
    if (list) list.push(member);
    else groups.set(key, [member]);
  }
  const openings: AlreadyInWatch[] = [];
  for (const group of groups.values()) {
    const sorted = [...group].sort(byId);
    const what = [...new Set(sorted.map((member) => member.what))].join('; ');
    let opensAt: string | null = null;
    for (const member of sorted) {
      if (member.opensAt === null) continue;
      if (opensAt === null || member.opensAt < opensAt) opensAt = member.opensAt;
    }
    openings.push({
      id: sorted[0]?.id ?? '',
      what,
      opensAt,
      child: sorted[0]?.child ?? null,
      watchIds: sorted.map((member) => member.id),
    });
  }
  openings.sort(byId);
  return openings;
}

/**
 * Every watch id on an opening the read named. Naming the opening id or any member
 * stops the whole handed list. An unknown id, a failed read, or a negative read
 * stops nothing.
 */
export function watchesToStop(
  openings: readonly AlreadyInWatch[],
  reading: AlreadyInReading | null,
): string[] {
  if (reading === null || reading.alreadyIn !== true) return [];
  const named = new Set(reading.watchIds);
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const opening of openings) {
    const handed = new Set([opening.id, ...opening.watchIds]);
    if (![...named].some((id) => handed.has(id))) continue;
    for (const id of opening.watchIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/**
 * A city-wide row (no district) is the same season as a district watch the parent
 * just closed. It is grouped apart, so the read can still name a district on its
 * own, and it stops with that district. A different district, or a different
 * child, stays armed.
 */
export function cityWideTwinsToStop(
  members: readonly OpeningMember[],
  stoppedIds: readonly string[],
): string[] {
  const stopped = new Set(stoppedIds);
  const named = members.filter((member) => stopped.has(member.id));
  const extra: string[] = [];
  for (const member of members) {
    if (stopped.has(member.id) || member.district !== null) continue;
    const twin = named.some(
      (namedMember) =>
        namedMember.district !== null &&
        namedMember.municipality !== null &&
        namedMember.municipality === member.municipality &&
        namedMember.cycleLabel !== null &&
        namedMember.cycleLabel === member.cycleLabel &&
        namedMember.childId === member.childId,
    );
    if (twin) extra.push(member.id);
  }
  return extra;
}

/**
 * The model's own stop line, or null when it is not one Hale can send.
 *
 * A question is the confirm this path exists to not ask. A link is a second fact
 * and none was handed to the model. Either way the cancel stands and nothing is
 * sent in its place: there is no fallback sentence.
 */
export function acceptStopReply(reply: string): string | null {
  const lines = reply
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0 || lines.length > 2) return null;
  const text = lines.join('\n');
  if (/[?？]/.test(text)) return null;
  if (hasLinkShape(text)) {
    noteLinkGate('registration-already-in', 'refused');
    return null;
  }
  return text;
}

export function createAlreadyInReader(
  clientOrResolver: AgentClient | (() => AgentClient),
): AlreadyInReader {
  const once = async (input: AlreadyInReadInput): Promise<AlreadyInReading> => {
    const client = typeof clientOrResolver === 'function' ? clientOrResolver() : clientOrResolver;
    const skill = await loadCronSkill(ALREADY_IN_SKILL);
    const { value } = await forceToolJson({
      client,
      lane: pickLane(skill.meta.task),
      system: skill.instructions,
      userMessage: JSON.stringify(input),
      toolName: ALREADY_IN_TOOL,
      toolDescription: ALREADY_IN_TOOL_DESCRIPTION,
      inputJsonSchema: ALREADY_IN_SCHEMA,
      schema: alreadyInReadingSchema,
      maxTokens: ALREADY_IN_MAX_TOKENS,
    });
    return value;
  };
  return {
    async read(input) {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          return await once(input);
        } catch (err) {
          console.warn(
            { attempt, err: err instanceof Error ? err.name : 'unknown' },
            'registration already-in: read failed',
          );
        }
      }
      console.error(
        { outcome: 'registration_already_in_unread' },
        'registration already-in: not read',
      );
      return null;
    },
  };
}

let shared: AlreadyInReader | null = null;

export function sharedAlreadyInReader(): AlreadyInReader {
  shared ??= createAlreadyInReader(() =>
    budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, { stage: 'inbound_screen' }),
  );
  return shared;
}

interface ArmedWindow {
  id: string;
  municipality: string;
  programDomain: ProgramDomain;
  cycleLabel: string;
}

interface ArmedWatch extends OpeningMember {
  window: ArmedWindow | null;
}

function placeName(slug: string): string {
  return slug
    .split('_')
    .filter((word) => word.length > 0)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function watchWhat(row: {
  municipality: string | null;
  programDomain: string | null;
  cycleLabel: string | null;
  district: string | null;
}): string {
  if (!row.municipality || !row.programDomain || !row.cycleLabel) return 'a registration page';
  const domain = Object.hasOwn(PROGRAM_DOMAIN_LABEL, row.programDomain)
    ? PROGRAM_DOMAIN_LABEL[row.programDomain as ProgramDomain]
    : row.programDomain;
  const place = torontoDistrictName(row.district) ?? placeName(row.municipality);
  return `${place} ${row.cycleLabel} ${domain}`;
}

/** Sequences with no outcome yet. The model sees the opening, never a URL. */
export async function loadArmedWatches(
  database: Database,
  familyId: string,
  now: Date,
): Promise<ArmedWatch[]> {
  const rows = await database
    .select({
      id: schema.registrationSequences.id,
      childId: schema.registrationSequences.childId,
      courseOpensAt: schema.registrationSequences.courseOpensAt,
      windowId: schema.registrationWindows.id,
      openAt: schema.registrationWindows.openAt,
      municipality: schema.registrationWindows.municipality,
      programDomain: schema.registrationWindows.programDomain,
      cycleLabel: schema.registrationWindows.cycleLabel,
      district: schema.registrationWindows.district,
      childName: schema.children.name,
      childDob: schema.children.dateOfBirth,
      childFamilyId: schema.children.familyId,
    })
    .from(schema.registrationSequences)
    .leftJoin(
      schema.registrationWindows,
      eq(schema.registrationWindows.id, schema.registrationSequences.windowId),
    )
    .leftJoin(schema.children, eq(schema.children.id, schema.registrationSequences.childId))
    .where(
      and(
        eq(schema.registrationSequences.familyId, familyId),
        isNull(schema.registrationSequences.outcome),
      ),
    );

  return rows.map((row) => {
    const opens = row.courseOpensAt ?? row.openAt;
    const window =
      row.windowId && row.municipality && row.programDomain && row.cycleLabel
        ? {
            id: row.windowId,
            municipality: row.municipality,
            programDomain: row.programDomain,
            cycleLabel: row.cycleLabel,
          }
        : null;
    return {
      id: row.id,
      what: watchWhat(row),
      opensAt: opens ? opens.toISOString() : null,
      window,
      childId: row.childId,
      child: childForPrompt(
        row.childFamilyId === familyId && row.childName && row.childDob
          ? { name: row.childName, dateOfBirth: row.childDob }
          : null,
        now,
      ),
      municipality: row.municipality,
      cycleLabel: row.cycleLabel,
      district: row.district,
    };
  });
}

/**
 * Opening instants of sequences this family already finished. The reminder fire
 * path suppresses a due row whose event starts at one of them, so a tick that
 * runs after the outcome is set sends nothing even if the row is still scheduled.
 */
export async function registeredOpeningInstants(
  database: Database,
  familyId: string,
): Promise<Set<number>> {
  const rows = await database
    .select({
      openAt: schema.registrationWindows.openAt,
      courseOpensAt: schema.registrationSequences.courseOpensAt,
    })
    .from(schema.registrationSequences)
    .leftJoin(
      schema.registrationWindows,
      eq(schema.registrationWindows.id, schema.registrationSequences.windowId),
    )
    .where(
      and(
        eq(schema.registrationSequences.familyId, familyId),
        eq(schema.registrationSequences.outcome, 'registered'),
      ),
    );
  const instants = new Set<number>();
  for (const row of rows) {
    if (row.courseOpensAt) instants.add(row.courseOpensAt.getTime());
    if (row.openAt) instants.add(row.openAt.getTime());
  }
  return instants;
}

function zoneOf(timezone: string | null): string {
  return timezone && timezone.length > 0 ? timezone : 'UTC';
}

/**
 * Close the reminder rows hung on family events that start when a finished
 * registration opens. Suppressed is terminal: the converge only rewrites a
 * scheduled row, so the next tick cannot recreate one. A missing parent offset
 * is inserted already suppressed, for the same reason.
 */
export async function cancelReminderHooksForRegistered(
  database: Database,
  familyId: string,
  actorUserId: string,
  now: Date,
): Promise<void> {
  const instants = await registeredOpeningInstants(database, familyId);
  if (instants.size === 0) return;
  const times = [...instants];
  const earliest = new Date(Math.min(...times));
  const latest = new Date(Math.max(...times));
  const candidates = await database
    .select({ id: schema.familyEvents.id, startsAt: schema.familyEvents.startsAt })
    .from(schema.familyEvents)
    .where(
      and(
        eq(schema.familyEvents.familyId, familyId),
        householdFamilyEvent(),
        gte(schema.familyEvents.startsAt, earliest),
        lte(schema.familyEvents.startsAt, latest),
      ),
    );
  const events = candidates.filter((row) => instants.has(row.startsAt.getTime()));
  if (events.length === 0) return;
  const eventIds = events.map((row) => row.id);

  const scheduled = await database
    .select({ id: schema.eventReminders.id, offset: schema.eventReminders.offset })
    .from(schema.eventReminders)
    .where(
      and(
        eq(schema.eventReminders.familyId, familyId),
        inArray(schema.eventReminders.eventRef, eventIds),
        eq(schema.eventReminders.status, 'scheduled'),
      ),
    );
  if (scheduled.length > 0) {
    await database
      .update(schema.eventReminders)
      .set({ status: 'suppressed', suppressReason: 'already_registered', updatedAt: now })
      .where(
        inArray(
          schema.eventReminders.id,
          scheduled.map((row) => row.id),
        ),
      );
    await database.insert(schema.auditLog).values(
      scheduled.map((row) => ({
        familyId,
        actor: actorUserId,
        actionTaken: 'reminder_suppressed',
        targetTable: 'event_reminders',
        targetId: row.id,
        after: { reason: 'already_registered', offset: row.offset },
      })),
    );
  }

  const existing = await database
    .select({
      eventRef: schema.eventReminders.eventRef,
      offset: schema.eventReminders.offset,
      parentUserId: schema.eventReminders.parentUserId,
    })
    .from(schema.eventReminders)
    .where(
      and(
        eq(schema.eventReminders.familyId, familyId),
        inArray(schema.eventReminders.eventRef, eventIds),
      ),
    );
  const held = new Set(existing.map((row) => `${row.eventRef}:${row.offset}:${row.parentUserId}`));
  const seats = await database
    .select({
      userId: schema.familyMembers.userId,
      role: schema.familyMembers.role,
      timezone: schema.users.timezone,
    })
    .from(schema.familyMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.familyMembers.userId))
    .where(eq(schema.familyMembers.familyId, familyId));
  const parents = seats.filter((seat) => isParentRole(seat.role));
  if (!parents.some((seat) => seat.userId === actorUserId)) {
    parents.push({ userId: actorUserId, role: 'primary_parent', timezone: 'UTC' });
  }

  const placeholders: Array<{
    eventRef: string;
    parentUserId: string;
    offset: ReminderOffset;
    fireAt: Date;
  }> = [];
  for (const event of events) {
    for (const parent of parents) {
      for (const offset of REMINDER_OFFSETS) {
        if (held.has(`${event.id}:${offset}:${parent.userId}`)) continue;
        placeholders.push({
          eventRef: event.id,
          parentUserId: parent.userId,
          offset,
          fireAt: reminderFireAt(event.startsAt, offset, zoneOf(parent.timezone)),
        });
      }
    }
  }
  if (placeholders.length === 0) return;
  const inserted = await database
    .insert(schema.eventReminders)
    .values(
      placeholders.map((row) => ({
        familyId,
        eventRef: row.eventRef,
        parentUserId: row.parentUserId,
        offset: row.offset,
        fireAt: row.fireAt,
        status: 'suppressed' as const,
        suppressReason: 'already_registered',
      })),
    )
    .onConflictDoNothing()
    .returning({ id: schema.eventReminders.id, offset: schema.eventReminders.offset });
  if (inserted.length === 0) return;
  await database.insert(schema.auditLog).values(
    inserted.map((row) => ({
      familyId,
      actor: actorUserId,
      actionTaken: 'reminder_suppressed',
      targetTable: 'event_reminders',
      targetId: row.id,
      after: { reason: 'already_registered', offset: row.offset },
    })),
  );
}

async function recordRegistered(
  database: Database,
  input: { familyId: string; parentUserId: string; now: Date; watch: ArmedWatch },
): Promise<void> {
  const window = input.watch.window;
  if (window && Object.hasOwn(PROGRAM_DOMAIN_LABEL, window.programDomain)) {
    await recordRegistrationOutcome(database, {
      sequenceId: input.watch.id,
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      windowRef: {
        id: window.id,
        municipality: window.municipality,
        programDomain: window.programDomain,
        cycleLabel: window.cycleLabel,
      },
      outcome: 'registered',
      position: null,
      waitlistStartedAt: null,
      waitlistDeadlineAt: null,
      now: input.now,
    });
    return;
  }
  await database.transaction(async (tx) => {
    await tx.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: input.parentUserId,
      actionTaken: 'registration_outcome_recorded',
      targetTable: 'registration_sequences',
      targetId: input.watch.id,
      after: { outcome: 'registered', windowId: window?.id ?? null },
    });
    await tx
      .update(schema.registrationSequences)
      .set({ outcome: 'registered', outcomeAt: input.now, updatedAt: input.now })
      .where(eq(schema.registrationSequences.id, input.watch.id));
  });
  noteTaskCompleted({
    familyId: input.familyId,
    type: 'registration',
    source: 'parent_report',
  });
}

export interface AlreadyInTurn {
  claimed: true;
  reply: string | null;
  replies?: string[];
}

/**
 * Stop every watch on the openings the read named, then return the model's line.
 * Claimed false leaves the turn to the next handler: no outcome, no reminder
 * change, no text.
 */
export async function handleAlreadyIn(
  database: Database,
  input: { familyId: string; parentUserId: string; body: string; now: Date },
  reader: AlreadyInReader,
): Promise<AlreadyInTurn | { claimed: false }> {
  const armed = await loadArmedWatches(database, input.familyId, input.now);
  if (armed.length === 0) return { claimed: false };
  const openings = groupWatchesByOpening(armed);

  let reading: AlreadyInReading | null = null;
  try {
    reading = await reader.read({ message: input.body, watches: openings });
  } catch (err) {
    console.error(
      {
        outcome: 'registration_already_in_unread',
        err: err instanceof Error ? err.name : 'unknown',
      },
      'registration already-in: read failed',
    );
    return { claimed: false };
  }
  const namedIds = watchesToStop(openings, reading);
  const ids = [...namedIds, ...cityWideTwinsToStop(armed, namedIds)];
  if (ids.length === 0) return { claimed: false };

  const byId = new Map(armed.map((watch) => [watch.id, watch]));
  for (const id of ids) {
    const watch = byId.get(id);
    if (!watch) continue;
    await recordRegistered(database, { ...input, watch });
  }
  await cancelReminderHooksForRegistered(database, input.familyId, input.parentUserId, input.now);
  await database
    .update(schema.proactiveCandidates)
    .set({
      status: 'dropped',
      decision: 'drop',
      reason: 'already_registered',
      what: '',
      decidedAt: input.now,
    })
    .where(
      and(
        eq(schema.proactiveCandidates.familyId, input.familyId),
        eq(schema.proactiveCandidates.kind, 'registration_opening'),
        inArray(schema.proactiveCandidates.status, ['queued', 'held']),
      ),
    );
  console.info(
    { outcome: 'registration_already_in', familyId: input.familyId, sequenceIds: ids },
    'registration already-in: reminders stopped',
  );

  const reply = acceptStopReply(reading?.reply ?? '');
  if (reply === null) {
    console.error(
      { outcome: 'registration_already_in_unwritten', familyId: input.familyId },
      'registration already-in: stopped, reply not sent',
    );
    return { claimed: true, reply: null };
  }
  const lines = reply.split('\n');
  return {
    claimed: true,
    reply,
    ...(lines.length > 1 ? { replies: lines } : {}),
  };
}
