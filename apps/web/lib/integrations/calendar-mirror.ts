import type { AgentClient } from '@hale/agent';
import { type CalendarStanding, type Database, type FamilyEventNotes, schema } from '@hale/db';
import { and, eq, gte, inArray, isNotNull, isNull, lte } from 'drizzle-orm';
import { titleForStorage } from '~/lib/channel/linq/kid-event';
import { REMINDER_HORIZON_MS, type SuppressReason } from '~/lib/loop/reminders/schedule';
import { zonedMidnight } from '~/lib/memory/period';
import { kidNoticeTitle } from './calendar-notice-title';
import { calendarStandingOf } from './calendar-standing';
import {
  EVENT_NOTES_CONCURRENCY,
  EVENT_NOTES_FAILED,
  EVENT_NOTES_MAX_FAILED_READS,
  type EventNotesReader,
  eventNotesIdle,
  mapLimited,
  migrateLegacyNotes,
  notesSourceHash,
  sameEventNotes,
} from './event-notes';
import {
  type KidJudgement,
  type StoredKidJudgement,
  judgeKidRelevance,
  loadKidRelevanceChildren,
  loadNotMineHints,
  readStoredKidVerdicts,
  seriesKeyForEvent,
} from './kid-relevance/judge';
import type { KidRelevanceItem } from './kid-relevance/skill-contract';

/**
 * A connected Google Calendar becomes reminder rows without a YES (VIL-416).
 *
 * The reminder cron only reads `family_events` whose source is `placement` or
 * `parent`. A raw calendar event never reached that table until a parent
 * answered an email offer, so a swim class that was already on the calendar
 * was silent. This module writes the eligible ones as `source = 'parent'`
 * mirrors. The cron then schedules the same two offsets — 18:00 local the
 * evening before, and one hour before — and the send stays on `channel.send`,
 * which is where consent, the frequency cap and quiet hours are enforced.
 *
 * What is not a mirror:
 *   - declined (the parent's own response, or a cancelled event)
 *   - already started
 *   - an all-day busy block (out of office, focus, working location, or an
 *     all-day "Busy" with no occasion in the title)
 *   - an occasion Hale already has as a placement or a parent YES (same title,
 *     same start). That row already reminds the household; a second one would
 *     text it twice.
 *   - anything not judged about the kids (VIL-548). The kid judge (VIL-226) reads each
 *     candidate before it is written: `adult` or `unsure` is not mirrored and a live copy
 *     is dropped; a judgement that failed or was deferred writes nothing and clears the
 *     copy's kid link, so the reminder cron holds it. A written mirror carries its
 *     `kid_verdict_id`, the receipt the reminder cron requires.
 *
 * A mirror reminds only the parent who connected that calendar. The description
 * and the attendee list are never stored (rule #1). Only the parking and
 * what-to-bring facts the model reads from it are kept, in `notes` (VIL-468).
 */

const TITLE_MAX = 180;
const LOCATION_MAX = 80;
const START_MATCH_MS = 60_000;
const GENERIC_TITLE = 'Something on your calendar';

/** Why a dropped mirror's reminders were cancelled, and so which ones its restore revives. */
const MIRROR_DROPPED: SuppressReason = 'calendar_mirror_dropped';

const BUSY_EVENT_TYPES = new Set(['outOfOffice', 'focusTime', 'workingLocation']);
const BUSY_TITLES = new Set(['busy', 'out of office']);

export type CalendarMirrorSkip =
  | 'no_id'
  | 'cancelled'
  | 'declined'
  | 'past'
  | 'no_start'
  | 'busy_block'
  | 'already_known';

export interface CalendarMirrorCandidate {
  eventId: string;
  title: string;
  startsAt: Date;
  endsAt: Date | null;
  location: string | null;
  transparency?: 'opaque' | 'transparent' | null;
  /** The event's description, IN MEMORY ONLY: handed to the notes reader, never stored. */
  description?: string | null;
  /** Where the connecting parent stands on it (VIL-633). Read from the attendee list,
   * which itself is never stored. */
  standing: CalendarStanding;
}

export type CalendarMirrorClass =
  | { kind: 'eligible'; candidate: CalendarMirrorCandidate }
  | { kind: 'skip'; reason: Exclude<CalendarMirrorSkip, 'already_known'>; eventId: string | null };

export interface CalendarMirrorCounts {
  mirrored: number;
  updated: number;
  removed: number;
  alreadyKnown: number;
  skipped: number;
  /** Judged adult or unsure: not mirrored; a live copy was soft-deleted (also counted in
   * `removed`). */
  notKid: number;
  /** The kid judge failed, ran out of time, or had no parent timezone: nothing written; an
   * existing copy is kept and its kid link cleared, so its reminders are held. */
  unjudged: number;
  /** Stored-only mode (no model key) and nothing stored for this input: handled as
   * `unjudged`. */
  unjudgedNoJudge: number;
  /** Nothing was written or deleted for this window; {@link heldReason} names why. */
  held: boolean;
  /** Set exactly when `held` is: the window was empty and not trustworthy, the connection
   * has no parent user, the family has no timezone, or the parent_calendar_mirror lane is
   * off. */
  heldReason?: CalendarMirrorHeldReason;
}

export type CalendarMirrorKidJudge =
  | {
      mode: 'model';
      /** The model's AgentClient. A scripted fake only in pglite tests, at this port. */
      client: AgentClient;
      /** Past this instant no new judge call starts; the rest come back judge_deferred. */
      deadline: Date;
      /** Production sweep: Jev screens the event even when the hybrid flag is off. */
      jevScreen?: boolean;
    }
  /** No model key in this environment: stored and parent verdicts only. */
  | {
      mode: 'stored_only';
      /** Same hash as the sweep that stored the verdict. */
      jevScreen?: boolean;
    };

export type CalendarMirrorHeldReason =
  | 'untrusted_window'
  | 'no_parent_user'
  | 'no_timezone'
  | 'lane_off';

export function emptyCalendarMirrorCounts(
  heldReason?: CalendarMirrorHeldReason,
): CalendarMirrorCounts {
  return {
    mirrored: 0,
    updated: 0,
    removed: 0,
    alreadyKnown: 0,
    skipped: 0,
    notKid: 0,
    unjudged: 0,
    unjudgedNoJudge: 0,
    held: heldReason !== undefined,
    ...(heldReason ? { heldReason } : {}),
  };
}

interface GoogleTime {
  dateTime?: string;
  date?: string;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function timePoint(value: unknown): GoogleTime | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const point = value as { dateTime?: unknown; date?: unknown };
  const dateTime = readString(point.dateTime);
  const date = readString(point.date);
  return dateTime === undefined && date === undefined ? undefined : { dateTime, date };
}

/** Local midnight of a Google all-day `date`, in the parent's zone. */
function allDayInstant(day: string, timeZone: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const instant = zonedMidnight(day, timeZone);
  return Number.isNaN(instant.getTime()) ? null : instant;
}

function cleanText(value: string, max: number): string | null {
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length === 0 || text.includes('@')) return null;
  return text.length <= max ? text : text.slice(0, max).trimEnd();
}

function selfDeclined(item: Record<string, unknown>): boolean {
  if (!Array.isArray(item.attendees)) return false;
  for (const attendee of item.attendees) {
    if (typeof attendee !== 'object' || attendee === null) continue;
    const row = attendee as { self?: unknown; responseStatus?: unknown };
    if (row.self === true && row.responseStatus === 'declined') return true;
  }
  return false;
}

function isBusyBlock(item: Record<string, unknown>, allDay: boolean): boolean {
  const eventType = readString(item.eventType);
  if (eventType !== undefined && BUSY_EVENT_TYPES.has(eventType)) return true;
  if (!allDay) return false;
  const summary = readString(item.summary)?.trim().toLowerCase() ?? '';
  return summary.length === 0 || BUSY_TITLES.has(summary);
}

/**
 * Whether one raw events.list item may become a reminder. Pure: `now` and the
 * parent's zone are passed in.
 */
export function classifyCalendarMirrorItem(
  item: Record<string, unknown>,
  now: Date,
  timeZone: string,
): CalendarMirrorClass {
  const eventId = readString(item.id) ?? null;
  if (eventId === null) return { kind: 'skip', reason: 'no_id', eventId: null };
  const status = readString(item.status);
  if (status === 'cancelled') return { kind: 'skip', reason: 'cancelled', eventId };
  if (selfDeclined(item)) return { kind: 'skip', reason: 'declined', eventId };

  const start = timePoint(item.start);
  if (!start) return { kind: 'skip', reason: 'no_start', eventId };
  const allDay = start.date !== undefined && start.dateTime === undefined;
  if (isBusyBlock(item, allDay)) return { kind: 'skip', reason: 'busy_block', eventId };

  const startsAt = start.dateTime
    ? new Date(start.dateTime)
    : allDayInstant(start.date ?? '', timeZone);
  if (!startsAt || Number.isNaN(startsAt.getTime())) {
    return { kind: 'skip', reason: 'no_start', eventId };
  }
  if (startsAt.getTime() <= now.getTime()) return { kind: 'skip', reason: 'past', eventId };

  const end = timePoint(item.end);
  let endsAt: Date | null = null;
  if (end?.dateTime) {
    const parsed = new Date(end.dateTime);
    if (!Number.isNaN(parsed.getTime())) endsAt = parsed;
  } else if (end?.date) {
    endsAt = allDayInstant(end.date, timeZone);
  }

  const title = cleanText(readString(item.summary) ?? '', TITLE_MAX) ?? GENERIC_TITLE;
  const location = cleanText(readString(item.location) ?? '', LOCATION_MAX);

  const transparency = readString(item.transparency);
  const description = readString(item.description)?.trim() || null;
  return {
    kind: 'eligible',
    candidate: {
      eventId,
      title,
      startsAt,
      endsAt,
      location,
      ...(transparency === 'transparent' || transparency === 'opaque' ? { transparency } : {}),
      ...(description ? { description } : {}),
      standing: calendarStandingOf(item),
    },
  };
}

export function normalizeMirrorTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ').replace(/\.+$/, '');
}

/** A Hale-authored row already covers this occasion, so a mirror would double the reminder. */
export function knownEventCovers(
  candidate: CalendarMirrorCandidate,
  known: { title: string; startsAt: Date },
): boolean {
  if (normalizeMirrorTitle(candidate.title) !== normalizeMirrorTitle(known.title)) return false;
  return Math.abs(candidate.startsAt.getTime() - known.startsAt.getTime()) <= START_MATCH_MS;
}

/**
 * Reconcile one connection's upcoming window onto `family_events`.
 *
 * `trustWindow` is false when the list itself failed or came back short. An
 * empty untrusted window writes nothing. A short window still upserts what it
 * saw, and does not delete: a missing event is then "we did not see it", not
 * "the parent deleted it".
 */
/**
 * The notes for one candidate. No description: null, no call. A description whose hash
 * matches a stored successful reading: the stored reading, no call. A failed read stores
 * only the hash and a failure count (no facts, so the reminder says nothing extra); the
 * same hash is retried until EVENT_NOTES_MAX_FAILED_READS failures, then left alone until
 * the description changes. A new hash or a success resets the count. A reader that did
 * not attempt a read (null: no key or skill) changes nothing.
 */
async function notesFor(
  candidate: CalendarMirrorCandidate,
  storedNotes: FamilyEventNotes | null,
  storedTitle: string | null,
  readNotes: EventNotesReader = eventNotesIdle,
): Promise<FamilyEventNotes | null> {
  const description = candidate.description;
  if (!description) return null;
  // Devin #930 🔴: first sync after the title+description hash change must not drop notes of
  // an unchanged event (a deferred read would otherwise clear them). A rename still re-reads.
  const stored = migrateLegacyNotes(storedNotes, storedTitle, candidate.title, description);
  const hash = notesSourceHash(candidate.title, description);
  const sameHash = stored?.sourceHash === hash;
  const priorFailures = sameHash ? (stored?.failedReads ?? 0) : 0;
  if (sameHash && (priorFailures === 0 || priorFailures >= EVENT_NOTES_MAX_FAILED_READS)) {
    return stored;
  }
  const read = await readNotes({ title: candidate.title, description });
  if (read === EVENT_NOTES_FAILED) return { sourceHash: hash, failedReads: priorFailures + 1 };
  if (read === null) return sameHash ? stored : null;
  return read;
}

export async function reconcileCalendarMirrors(
  database: Database,
  input: {
    familyId: string;
    userId: string;
    integrationId: string;
    items: readonly Record<string, unknown>[];
    timeZone: string;
    now: Date;
    trustWindow: boolean;
    /** VIL-468. Reads parking / what-to-bring from a description. Idle (null) by default. */
    readNotes?: EventNotesReader;
    /** Required (rule #11). Every candidate is judged, or named unjudged, before it is
     * written. */
    kidJudge: CalendarMirrorKidJudge;
  },
): Promise<CalendarMirrorCounts> {
  if (!input.trustWindow && input.items.length === 0) {
    return emptyCalendarMirrorCounts('untrusted_window');
  }
  const allowRemoval = input.trustWindow;

  const counts = emptyCalendarMirrorCounts();
  const horizonEnd = new Date(input.now.getTime() + REMINDER_HORIZON_MS);
  const eligible: CalendarMirrorCandidate[] = [];
  for (const item of input.items) {
    const classified = classifyCalendarMirrorItem(item, input.now, input.timeZone);
    if (classified.kind === 'skip') {
      counts.skipped += 1;
      continue;
    }
    if (classified.candidate.startsAt.getTime() > horizonEnd.getTime()) {
      counts.skipped += 1;
      continue;
    }
    eligible.push(classified.candidate);
  }

  const known = await database
    .select({
      title: schema.familyEvents.title,
      startsAt: schema.familyEvents.startsAt,
    })
    .from(schema.familyEvents)
    .where(
      and(
        eq(schema.familyEvents.familyId, input.familyId),
        inArray(schema.familyEvents.source, ['placement', 'parent']),
        isNull(schema.familyEvents.deletedAt),
        isNull(schema.familyEvents.googleEventId),
        gte(schema.familyEvents.startsAt, input.now),
        lte(schema.familyEvents.startsAt, horizonEnd),
      ),
    );

  const mirrors = await database
    .select({
      id: schema.familyEvents.id,
      googleEventId: schema.familyEvents.googleEventId,
      title: schema.familyEvents.title,
      startsAt: schema.familyEvents.startsAt,
      endsAt: schema.familyEvents.endsAt,
      location: schema.familyEvents.location,
      transparency: schema.familyEvents.transparency,
      notes: schema.familyEvents.notes,
      deletedAt: schema.familyEvents.deletedAt,
      childId: schema.familyEvents.childId,
      kidVerdictId: schema.familyEvents.kidVerdictId,
      calendarStanding: schema.familyEvents.calendarStanding,
    })
    .from(schema.familyEvents)
    .where(
      and(
        eq(schema.familyEvents.integrationId, input.integrationId),
        isNotNull(schema.familyEvents.googleEventId),
      ),
    );
  const mirrorByEvent = new Map(
    mirrors.flatMap((row) => (row.googleEventId ? [[row.googleEventId, row] as const] : [])),
  );

  // Devin #930 🔴: read notes up front, in parallel and bounded (the reader carries the
  // per-read timeout and the sweep budget), so one slow description cannot stall the sweep.
  const toMirror = eligible.filter((c) => !known.some((row) => knownEventCovers(c, row)));
  const judgements = await judgeCandidates(database, input, toMirror);
  const judgementOf = (candidate: CalendarMirrorCandidate) => {
    const judgement = judgements.get(candidate.eventId);
    if (!judgement) throw new Error('calendar mirror: a candidate came back unjudged');
    return judgement;
  };
  // Only a kid event's description goes to the notes reader.
  const kidCandidates = toMirror.filter((c) => judgementOf(c).verdict === 'kid');
  const notesList = await mapLimited(kidCandidates, EVENT_NOTES_CONCURRENCY, (c) =>
    notesFor(
      c,
      mirrorByEvent.get(c.eventId)?.notes ?? null,
      mirrorByEvent.get(c.eventId)?.title ?? null,
      input.readNotes,
    ),
  );
  const notesByEvent = new Map(
    kidCandidates.map((c, i) => [c.eventId, notesList[i] ?? null] as const),
  );

  const kept = new Set<string>();
  for (const candidate of eligible) {
    if (known.some((row) => knownEventCovers(candidate, row))) {
      counts.alreadyKnown += 1;
      const stale = mirrorByEvent.get(candidate.eventId);
      if (stale && stale.deletedAt === null) {
        await softDeleteMirror(database, input, stale.id);
        stale.deletedAt = input.now;
        counts.removed += 1;
      }
      continue;
    }
    const existing = mirrorByEvent.get(candidate.eventId);
    const judgement = judgementOf(candidate);
    if (judgement.verdict === 'held') {
      // No verdict covers this input, so nothing is written: a changed title may be an
      // adult one. The copy is kept (deleting it would cancel a kid reminder for good) and
      // its old link, now stale, is cleared, so the reminder cron holds it.
      if (judgement.why === 'not_stored') counts.unjudgedNoJudge += 1;
      else counts.unjudged += 1;
      kept.add(candidate.eventId);
      if (existing && existing.kidVerdictId !== null) {
        await database
          .update(schema.familyEvents)
          .set({ kidVerdictId: null })
          .where(eq(schema.familyEvents.id, existing.id));
        existing.kidVerdictId = null;
      }
      continue;
    }
    // The block is what the 1:1 week lists. A kid verdict keeps a cleaned title; anything
    // else drops the title so an adult hour is not recited, even as "busy".
    await syncBlockScope(database, input, candidate, judgement);
    if (judgement.verdict === 'adult' || judgement.verdict === 'unsure') {
      // The verdict, not its absence, drops the copy, so this runs on a short window too.
      // A copy already dropped stays dropped and is not deleted (or audited) again.
      counts.notKid += 1;
      if (existing && existing.deletedAt === null) {
        await softDeleteMirror(database, input, existing.id, 'not_kid');
        existing.deletedAt = input.now;
        counts.removed += 1;
      }
      continue;
    }
    kept.add(candidate.eventId);
    const notes = notesByEvent.get(candidate.eventId) ?? null;
    if (!existing) {
      const inserted = await database
        .insert(schema.familyEvents)
        .values({
          familyId: input.familyId,
          title: candidate.title,
          startsAt: candidate.startsAt,
          endsAt: candidate.endsAt,
          location: candidate.location,
          transparency: candidate.transparency ?? null,
          notes,
          source: 'parent',
          createdBy: input.userId,
          googleEventId: candidate.eventId,
          integrationId: input.integrationId,
          kidVerdictId: judgement.verdictId,
          childId: judgement.childId,
          calendarStanding: candidate.standing,
        })
        .onConflictDoNothing()
        .returning({ id: schema.familyEvents.id });
      const id = inserted[0]?.id;
      if (!id) continue;
      counts.mirrored += 1;
      await database.insert(schema.auditLog).values({
        familyId: input.familyId,
        actor: 'system',
        actionTaken: 'calendar_mirror_added',
        targetTable: 'family_events',
        targetId: id,
        after: { source: 'parent' },
      });
      continue;
    }

    const moved = existing.startsAt.getTime() !== candidate.startsAt.getTime();
    const changed =
      moved ||
      existing.title !== candidate.title ||
      (existing.location ?? null) !== candidate.location ||
      (existing.endsAt?.getTime() ?? null) !== (candidate.endsAt?.getTime() ?? null) ||
      (existing.transparency ?? null) !== (candidate.transparency ?? null) ||
      !sameEventNotes(existing.notes, notes) ||
      existing.deletedAt !== null ||
      existing.kidVerdictId !== judgement.verdictId ||
      (existing.childId === null && judgement.childId !== null) ||
      existing.calendarStanding !== candidate.standing;
    if (!changed) continue;
    // One transaction, so the copy never comes back live with the reminders its drop
    // cancelled still cancelled: a later sweep sees it live and has nothing to restore.
    await database.transaction(async (tx) => {
      // VIL-474 · NOT a provider change. A mirror is the parent's own private calendar, so
      // an edit here records nothing (reminders/provider-change.ts is the only writer).
      await tx
        .update(schema.familyEvents)
        .set({
          title: candidate.title,
          startsAt: candidate.startsAt,
          endsAt: candidate.endsAt,
          location: candidate.location,
          transparency: candidate.transparency ?? null,
          notes,
          deletedAt: null,
          createdBy: input.userId,
          kidVerdictId: judgement.verdictId,
          childId: existing.childId ?? judgement.childId,
          calendarStanding: candidate.standing,
        })
        .where(eq(schema.familyEvents.id, existing.id));
      // Devin #1007: the reminders this copy's drop cancelled come back with it; any other
      // cancelled, suppressed or sent row stays as it is.
      const remindersRestored =
        existing.deletedAt === null
          ? 0
          : (
              await tx
                .update(schema.eventReminders)
                .set({ status: 'scheduled', suppressReason: null, updatedAt: input.now })
                .where(
                  and(
                    eq(schema.eventReminders.eventRef, existing.id),
                    eq(schema.eventReminders.status, 'cancelled'),
                    eq(schema.eventReminders.suppressReason, MIRROR_DROPPED),
                  ),
                )
                .returning({ id: schema.eventReminders.id })
            ).length;
      // Devin #930: a logistics-only change (parking / what-to-bring facts) is audited too.
      // A failed-read counter bump alone is bookkeeping, not a change the parent would see,
      // and so is a new kid link.
      const factsChanged =
        (existing.notes?.parking ?? null) !== (notes?.parking ?? null) ||
        (existing.notes?.bring ?? null) !== (notes?.bring ?? null);
      if (moved || existing.deletedAt !== null || factsChanged) {
        const actionTaken =
          existing.deletedAt !== null
            ? 'calendar_mirror_added'
            : moved
              ? 'calendar_mirror_moved'
              : 'calendar_mirror_notes_updated';
        await tx.insert(schema.auditLog).values({
          familyId: input.familyId,
          actor: 'system',
          actionTaken,
          targetTable: 'family_events',
          targetId: existing.id,
          after:
            existing.deletedAt !== null
              ? { source: 'parent', remindersRestored }
              : { source: 'parent' },
        });
      }
    });
    counts.updated += 1;
  }

  if (allowRemoval) {
    for (const row of mirrors) {
      if (!row.googleEventId || kept.has(row.googleEventId) || row.deletedAt !== null) continue;
      if (row.startsAt.getTime() < input.now.getTime()) continue;
      if (row.startsAt.getTime() > horizonEnd.getTime()) continue;
      await softDeleteMirror(database, input, row.id);
      counts.removed += 1;
    }
  }

  if (counts.notKid + counts.unjudged + counts.unjudgedNoJudge > 0) {
    // Counts only: no family, connection, event or title (rule #1).
    console.info(
      {
        mirrored: counts.mirrored,
        updated: counts.updated,
        removed: counts.removed,
        alreadyKnown: counts.alreadyKnown,
        skipped: counts.skipped,
        notKid: counts.notKid,
        unjudged: counts.unjudged,
        unjudgedNoJudge: counts.unjudgedNoJudge,
        judge: input.kidJudge.mode,
      },
      'calendar mirror: kid gate',
    );
  }
  return counts;
}

/**
 * The kid judgement for each candidate, by event id. Each item is built field for field
 * the way the backfill builds one for a mirror row, so the input hash and the cached
 * verdict agree. It is keyed by its own event id: an instance retitled on its own is
 * judged on its own words. Its series, through `seriesKeyForEvent`, carries only a
 * parent's "that's mine".
 */
/**
 * The 1:1 week reads `parent_calendar_blocks`, not the mirror. A kid verdict keeps a
 * cleaned title (phones and links dropped). Adult and unsure clear it. A block the
 * sweep has not remembered yet is left for the next remember, which reads the verdict
 * this judge just stored.
 */
async function syncBlockScope(
  database: Database,
  input: { integrationId: string; now: Date },
  candidate: CalendarMirrorCandidate,
  judgement: Extract<KidJudgement | StoredKidJudgement, { verdictId: string }>,
): Promise<void> {
  const kid = judgement.verdict === 'kid';
  await database
    .update(schema.parentCalendarBlocks)
    .set({
      kidRelated: kid,
      title: titleForStorage(kid, kidNoticeTitle(candidate.title) || null),
      childId: kid ? judgement.childId : null,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(schema.parentCalendarBlocks.integrationId, input.integrationId),
        eq(schema.parentCalendarBlocks.eventId, candidate.eventId),
      ),
    );
}

async function judgeCandidates(
  database: Database,
  input: { familyId: string; integrationId: string; now: Date; kidJudge: CalendarMirrorKidJudge },
  candidates: readonly CalendarMirrorCandidate[],
): Promise<Map<string, KidJudgement | StoredKidJudgement>> {
  if (candidates.length === 0) return new Map();
  const items: KidRelevanceItem[] = [];
  for (const candidate of candidates) {
    items.push({
      ref: candidate.eventId,
      source: 'google_calendar',
      integrationId: input.integrationId,
      itemKey: candidate.eventId,
      seriesKey: await seriesKeyForEvent(database, input.integrationId, candidate.eventId),
      title: candidate.title,
      startsAt: candidate.startsAt.toISOString(),
      place: candidate.location,
      sender: null,
    });
  }
  const context = {
    children: await loadKidRelevanceChildren(database, input.familyId),
    notMineHints: await loadNotMineHints(database, input.familyId),
  };
  const asked = { familyId: input.familyId, items, now: input.now };
  const judged: readonly (KidJudgement | StoredKidJudgement)[] =
    input.kidJudge.mode === 'model'
      ? await judgeKidRelevance(
          database,
          { ...asked, deadline: input.kidJudge.deadline },
          {
            client: input.kidJudge.client,
            ...context,
            ...(input.kidJudge.jevScreen ? { jevScreen: true } : {}),
          },
        )
      : await readStoredKidVerdicts(database, asked, {
          ...context,
          ...(input.kidJudge.jevScreen ? { jevScreen: true } : {}),
        });
  return new Map(judged.map((judgement) => [judgement.ref, judgement]));
}

async function softDeleteMirror(
  database: Database,
  input: { familyId: string; now: Date },
  id: string,
  reason?: 'not_kid',
): Promise<void> {
  // One transaction, so the reminder cron never sees the copy dropped with its reminders
  // still scheduled and cancels them with no reason a restore could recognise.
  await database.transaction(async (tx) => {
    // The title and location are the parent's own calendar words, and a removed mirror has
    // no reader that needs them: a later sighting rewrites both from Google. `title` is NOT
    // NULL, so it is emptied rather than nulled.
    await tx
      .update(schema.familyEvents)
      .set({
        deletedAt: input.now,
        title: '',
        location: null,
        notes: null,
        dutyOwnerLabel: null,
        sourceChangedField: null,
        sourceChangedFromStartsAt: null,
        sourceChangedFromLocation: null,
        sourceChangedAt: null,
      })
      .where(and(eq(schema.familyEvents.id, id), isNull(schema.familyEvents.deletedAt)));
    const cancelled = await tx
      .update(schema.eventReminders)
      .set({ status: 'cancelled', suppressReason: MIRROR_DROPPED, updatedAt: input.now })
      .where(
        and(eq(schema.eventReminders.eventRef, id), eq(schema.eventReminders.status, 'scheduled')),
      )
      .returning({ id: schema.eventReminders.id });
    await tx.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: 'system',
      actionTaken: 'calendar_mirror_removed',
      targetTable: 'family_events',
      targetId: id,
      after: {
        source: 'parent',
        ...(reason ? { reason } : {}),
        remindersCancelled: cancelled.length,
      },
    });
  });
}
