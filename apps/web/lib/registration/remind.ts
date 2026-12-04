import { createHash } from 'node:crypto';

import { type Database, type Municipality, schema } from '@hale/db';
import { and, eq, isNull } from 'drizzle-orm';
import { speak } from '~/lib/channel/spoken-line';
import {
  type LiveAnswerInput,
  type LiveCityLookup,
  resolveLiveRegistration,
} from '~/lib/registration/live-answer';
import { municipalitySlug } from '~/lib/registration/live-window';

/**
 * VIL-917 · "remind me when registration opens".
 *
 * The parent's words are the consent. This arms a registration sequence whose
 * action is already executed, marked parentAsked, so the morning text can go
 * out without the unsolicited ladder being lit. It does not add a calendar
 * event. A pickup reminder ("Thursday at 4") is not this.
 */

export function asksRegistrationReminder(body: string): boolean {
  const text = body.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!/\b(remind me|text me|ping me)\b/.test(text)) return false;
  return /\b(opens?|opening|registration|register|that morning|before it)\b/.test(text);
}

function reminderFacts(town: string, opensFor: string, sourceUrl: string): string {
  return `${town} registration opens ${opensFor}. A reminder is armed for that morning.\n${sourceUrl}`;
}

async function windowForOpening(
  database: Database,
  city: string,
  district: string | null,
  cycle: string,
): Promise<string | null> {
  const [row] = await database
    .select({ id: schema.registrationWindows.id })
    .from(schema.registrationWindows)
    .where(
      and(
        eq(schema.registrationWindows.municipality, municipalitySlug(city) as Municipality),
        eq(schema.registrationWindows.programDomain, 'rec_program'),
        eq(schema.registrationWindows.cycleLabel, cycle),
        district === null
          ? isNull(schema.registrationWindows.district)
          : eq(schema.registrationWindows.district, district),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/** Insert the watch, or return the one this family already has for the window.
 * The morning text goes out because the parent asked, whether or not the
 * unsolicited ladder is lit. */
export async function armWatch(
  database: Database,
  input: { familyId: string; parentUserId: string; windowId: string; sourceUrl: string; now: Date },
): Promise<string | null> {
  const [existing] = await database
    .select({ id: schema.registrationSequences.id })
    .from(schema.registrationSequences)
    .where(
      and(
        eq(schema.registrationSequences.familyId, input.familyId),
        eq(schema.registrationSequences.windowId, input.windowId),
      ),
    )
    .limit(1);
  if (existing) return existing.id;

  const dedupHash = createHash('sha256')
    .update(`${input.familyId}:registration_reminder:${input.windowId}`)
    .digest('hex');
  const [event] = await database
    .insert(schema.events)
    .values({
      familyId: input.familyId,
      source: 'sms',
      eventType: 'registration_reminder',
      dedupHash,
      payload: { windowId: input.windowId, sourceUrl: input.sourceUrl },
      contentProvenance: 'hale_authored',
      status: 'actioned',
      teenContent: false,
    })
    .onConflictDoNothing({ target: [schema.events.familyId, schema.events.dedupHash] })
    .returning({ id: schema.events.id });
  const eventId =
    event?.id ??
    (
      await database
        .select({ id: schema.events.id })
        .from(schema.events)
        .where(
          and(eq(schema.events.familyId, input.familyId), eq(schema.events.dedupHash, dedupHash)),
        )
        .limit(1)
    )[0]?.id;
  if (!eventId) return null;

  const [action] = await database
    .insert(schema.actions)
    .values({
      eventId,
      familyId: input.familyId,
      actionType: 'registration_reminder',
      payload: { parentAsked: true, windowId: input.windowId, sourceUrl: input.sourceUrl },
      reviewerVerdict: 'approved',
      reviewerVerdictAt: input.now,
      executedAt: input.now,
      userVisibleState: 'autonomous',
    })
    .onConflictDoNothing({ target: schema.actions.eventId })
    .returning({ id: schema.actions.id });
  const actionId =
    action?.id ??
    (
      await database
        .select({ id: schema.actions.id })
        .from(schema.actions)
        .where(eq(schema.actions.eventId, eventId))
        .limit(1)
    )[0]?.id;
  if (!actionId) return null;

  const [sequence] = await database
    .insert(schema.registrationSequences)
    .values({
      familyId: input.familyId,
      windowId: input.windowId,
      parentUserId: input.parentUserId,
      actionId,
    })
    .onConflictDoNothing({
      target: [schema.registrationSequences.familyId, schema.registrationSequences.windowId],
    })
    .returning({ id: schema.registrationSequences.id });
  const sequenceId =
    sequence?.id ??
    (
      await database
        .select({ id: schema.registrationSequences.id })
        .from(schema.registrationSequences)
        .where(
          and(
            eq(schema.registrationSequences.familyId, input.familyId),
            eq(schema.registrationSequences.windowId, input.windowId),
          ),
        )
        .limit(1)
    )[0]?.id;
  if (!sequenceId) return null;
  if (sequence) {
    await database.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: input.parentUserId,
      actionTaken: 'registration_reminder_armed',
      targetTable: 'registration_sequences',
      targetId: sequenceId,
      audience: input.parentUserId,
      after: { windowId: input.windowId, sourceUrl: input.sourceUrl, parentAsked: true },
    });
  }
  return sequenceId;
}

/**
 * Arm the watch from the live page, without writing the confirmation. The
 * handler speaks after this. The coach uses the same arm, and a catalog window
 * when the live page has nothing still ahead.
 */
export async function armLiveReminder(
  database: Database,
  input: LiveAnswerInput,
  ports: { lookup?: LiveCityLookup } = {},
): Promise<
  | { armed: true; town: string; opensFor: string; sourceUrl: string; sequenceId: string }
  | { armed: false }
> {
  if (!asksRegistrationReminder(input.body)) return { armed: false };
  const resolved = await resolveLiveRegistration(database, input, ports);
  if (resolved?.status !== 'verified' || resolved.opensAt === null || resolved.opensFor === null) {
    return { armed: false };
  }
  const windowId = await windowForOpening(
    database,
    resolved.place.city,
    resolved.place.district,
    resolved.cycle,
  );
  if (windowId === null) {
    console.error(
      { outcome: 'registration_reminder_unarmed', reason: 'no_window' },
      'registration reminder: the live opening was not stored',
    );
    return { armed: false };
  }
  const sequenceId = await armWatch(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    windowId,
    sourceUrl: resolved.sourceUrl,
    now: input.now,
  });
  if (sequenceId === null) return { armed: false };
  return {
    armed: true,
    town: resolved.place.city,
    opensFor: resolved.opensFor,
    sourceUrl: resolved.sourceUrl,
    sequenceId,
  };
}

export async function registrationReminderReply(
  database: Database,
  input: LiveAnswerInput,
  ports: { lookup?: LiveCityLookup } = {},
): Promise<{ claimed: true; reply: string | null } | { claimed: false }> {
  const armed = await armLiveReminder(database, input, ports);
  if (!armed.armed) return { claimed: false };
  const answer = reminderFacts(armed.town, armed.opensFor, armed.sourceUrl);
  const reply = await speak({
    purpose: 'rec_morning',
    language: input.language,
    facts: { answer, parentWords: input.body },
    verbatim: [armed.sourceUrl],
  });
  if (!reply) {
    console.error(
      { outcome: 'registration_reminder_unwritten', sequenceId: armed.sequenceId },
      'registration reminder: armed, no model-written confirmation',
    );
  }
  return { claimed: true, reply };
}
