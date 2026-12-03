import type { AgentClient } from '@hale/agent';
import { pickLane } from '@hale/agent';
import { type Database, type ProgramDomain, householdFamilyEvent, schema } from '@hale/db';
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
import { recordRegistrationOutcome } from './sequence/reply';
import { PROGRAM_DOMAIN_LABEL } from './sequence/shortlist';

/**
 * VIL-937. "We already registered" / "we got in" before the check-in window.
 *
 * The check-in matcher only files an exact word once the morning has opened, so a
 * parent who is already in never sets the outcome and both crons still send. This
 * read runs on any wording, in any language. Code stops only ids it handed over.
 * A failed read cancels nothing and sends nothing: the coach answers the turn.
 */

export const ALREADY_IN_SKILL = 'registration-already-in';
export const ALREADY_IN_TOOL = 'registration_already_in';
const ALREADY_IN_MAX_TOKENS = 400;
const ALREADY_IN_TOOL_DESCRIPTION =
  'Return whether the parent is already registered or got in for one of these watches.';

export interface AlreadyInWatch {
  id: string;
  what: string;
  opensAt: string | null;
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

/** Ids the read named that are actually armed. A failed or negative read stops nothing. */
export function watchesToStop(
  armedIds: ReadonlySet<string>,
  reading: AlreadyInReading | null,
): string[] {
  if (reading === null || reading.alreadyIn !== true) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const id of reading.watchIds) {
    if (!armedIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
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

interface ArmedWatch {
  id: string;
  what: string;
  opensAt: string | null;
  openInstants: number[];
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
}): string {
  if (!row.municipality || !row.programDomain || !row.cycleLabel) return 'a registration page';
  const domain = Object.hasOwn(PROGRAM_DOMAIN_LABEL, row.programDomain)
    ? PROGRAM_DOMAIN_LABEL[row.programDomain as ProgramDomain]
    : row.programDomain;
  return `${placeName(row.municipality)} ${row.cycleLabel} ${domain}`;
}

/** Sequences with no outcome yet. The model sees the id and what opens, never a URL. */
export async function loadArmedWatches(
  database: Database,
  familyId: string,
): Promise<ArmedWatch[]> {
  const rows = await database
    .select({
      id: schema.registrationSequences.id,
      courseOpensAt: schema.registrationSequences.courseOpensAt,
      windowId: schema.registrationWindows.id,
      openAt: schema.registrationWindows.openAt,
      municipality: schema.registrationWindows.municipality,
      programDomain: schema.registrationWindows.programDomain,
      cycleLabel: schema.registrationWindows.cycleLabel,
    })
    .from(schema.registrationSequences)
    .leftJoin(
      schema.registrationWindows,
      eq(schema.registrationWindows.id, schema.registrationSequences.windowId),
    )
    .where(
      and(
        eq(schema.registrationSequences.familyId, familyId),
        isNull(schema.registrationSequences.outcome),
      ),
    );

  return rows.map((row) => {
    const opens = row.courseOpensAt ?? row.openAt;
    const openInstants = [row.courseOpensAt, row.openAt]
      .filter((instant): instant is Date => instant !== null)
      .map((instant) => instant.getTime());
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
      openInstants,
      window,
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
 * Stop the watches the read named, then return the model's line. Claimed false
 * leaves the turn to the next handler: no outcome, no reminder change, no text.
 */
export async function handleAlreadyIn(
  database: Database,
  input: { familyId: string; parentUserId: string; body: string; now: Date },
  reader: AlreadyInReader,
): Promise<AlreadyInTurn | { claimed: false }> {
  const armed = await loadArmedWatches(database, input.familyId);
  if (armed.length === 0) return { claimed: false };

  let reading: AlreadyInReading | null = null;
  try {
    reading = await reader.read({
      message: input.body,
      watches: armed.map((watch) => ({ id: watch.id, what: watch.what, opensAt: watch.opensAt })),
    });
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
  const ids = watchesToStop(new Set(armed.map((watch) => watch.id)), reading);
  if (ids.length === 0) return { claimed: false };

  const chosen = new Set(ids);
  for (const watch of armed) {
    if (!chosen.has(watch.id)) continue;
    await recordRegistered(database, { ...input, watch });
  }
  await cancelReminderHooksForRegistered(database, input.familyId, input.parentUserId, input.now);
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
