import { type Database, householdFamilyEvent, schema } from '@hale/db';
import { ageInMonths } from '@hale/types';
import { and, asc, eq, gte, isNull, or } from 'drizzle-orm';
import { f14EnabledFor } from '~/lib/channel/f14';
import { readWindows } from '~/lib/channel/intake/radar';
import { townLabel } from '~/lib/channel/intake/radar-voice';
import { loadOpenCommitments } from '~/lib/commitments/ledger';
import { readFamilyTimezone } from '~/lib/dashboard/trail-query';
import { loadStatedBookings } from '~/lib/health/reply';
import { rememberedFamilyOpening } from '~/lib/registration/live-window';
import { matchRegistrationWindows } from '~/lib/registration/match-registration-windows';
import type { ReconcileView } from './reconcile';

/**
 * VIL-293 · what a lane can read about a family before it decides to send — ONE BATCH.
 *
 * FIVE QUESTIONS, FIVE PARALLEL READS, and the count is the design. The inline coach
 * lane runs this on every turn that reaches the model, so the primitive is only
 * affordable if it is a fixed handful of indexed selects rather than a walk of the
 * family's history. Everything here is keyed on `family_id` and bounded.
 *
 * IT IS KICKED OFF BESIDE THE MODEL CALL, not after it (route.ts). The reads have no
 * dependency on what the model says — only on which family is talking — so the whole
 * batch resolves inside the seconds the coach is already thinking, and the reconcile
 * itself is regex work. That is what keeps a gate on Hale's honesty off the critical
 * path of a parent waiting for an answer.
 *
 * NO SOURCE OF TRUTH IS ADDED. The window match is `matchRegistrationWindows`, the
 * window rows are the intake radar's `readWindows`, the arming predicate is the ladder's
 * own `f14EnabledFor`, the promises are the MEM-10 ledger's own reader, and the stated
 * bookings are the health sweep's own suppression rows — the same five the coach's
 * context and the sweep use. What differs is the PROJECTION: the coach
 * needs a phrase a parent can read, this needs an instant a promise can come due at.
 */

/** How many upcoming placements a booking claim is checked against. A family's calendar
 * a month out is a handful of rows; the cap is there so a pathological account cannot
 * turn a send gate into a table scan. */
const SCHEDULED_TITLE_LIMIT = 50;

export async function loadReconcileView(
  database: Database,
  input: { familyId: string; now: Date },
): Promise<ReconcileView> {
  const { familyId, now } = input;
  const [openCommitments, laddered, scheduled, mintableWindow, statedBookings, timeZone, calendar] =
    await Promise.all([
      loadOpenCommitments(database, familyId, now),
      hasLiveSequence(database, familyId),
      loadScheduledRows(database, familyId, now),
      loadMintableWindow(database, familyId, now),
      // VIL-294. The parent's own statements, read from the SAME rows the health sweep
      // reads to decide whether to raise a checkpoint again — one reader per question, so
      // a turn cannot acknowledge a booking the sweep is about to ask about.
      loadStatedBookings(database, familyId, now),
      readFamilyTimezone(database, familyId),
      loadCalendarConnected(database, familyId),
    ]);
  return {
    openKinds: new Set(openCommitments.map((commitment) => commitment.kind)),
    // Nothing is pending from a background lane: a sweep composes one message and the
    // rows it will write are the ones it already decided on. The coach's turn is the one
    // caller that overrides this, with what its tools registered (route.ts).
    pendingKinds: new Set(),
    registrationLaddered: laddered,
    mintableWindow,
    scheduledTitles: scheduled.map((row) => row.title),
    scheduled,
    timeZone,
    calendar,
    statedBookings,
  };
}

/**
 * Is the registration ladder already running for this household?
 *
 * The SAME predicate `loadLiveSequences` selects on — a sequence with no outcome yet, or
 * one holding a waitlist clock. Those are precisely the states in which the ladder still
 * has legs to send, which is what makes "I'm on that morning" a true sentence.
 */
async function hasLiveSequence(database: Database, familyId: string): Promise<boolean> {
  const rows = await database
    .select({ id: schema.registrationSequences.id })
    .from(schema.registrationSequences)
    .where(
      and(
        eq(schema.registrationSequences.familyId, familyId),
        or(
          isNull(schema.registrationSequences.outcome),
          eq(schema.registrationSequences.outcome, 'waitlisted'),
        ),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Live, future placements. A deleted or past row is not something a parent can be
 * told is booked. The start time is what a Saturday claim is checked against. */
async function loadScheduledRows(
  database: Database,
  familyId: string,
  now: Date,
): Promise<{ title: string; startsAt: Date }[]> {
  return database
    .select({ title: schema.familyEvents.title, startsAt: schema.familyEvents.startsAt })
    .from(schema.familyEvents)
    .where(
      and(
        eq(schema.familyEvents.familyId, familyId),
        householdFamilyEvent(),
        gte(schema.familyEvents.startsAt, now),
      ),
    )
    .orderBy(asc(schema.familyEvents.startsAt))
    .limit(SCHEDULED_TITLE_LIMIT);
}

/** `active` is connected. Paused, missing, and every other status are not a write. */
async function loadCalendarConnected(
  database: Database,
  familyId: string,
): Promise<'connected' | 'not_connected'> {
  const rows = await database
    .select({ status: schema.integrations.status })
    .from(schema.integrations)
    .where(
      and(eq(schema.integrations.familyId, familyId), eq(schema.integrations.provider, 'gcal')),
    );
  return rows.some((row) => row.status === 'active') ? 'connected' : 'not_connected';
}

/**
 * The soonest municipal window this family matches, if the ladder is armed for them.
 *
 * The sweep stays dark until F14 is on: minting a watch against a date nobody will
 * act on would write a debt that can never be kept. With the ladder armed, a catalog
 * match wins, and a live reading stands in when the catalog has nothing still ahead.
 */
async function loadMintableWindow(
  database: Database,
  familyId: string,
  now: Date,
): Promise<ReconcileView['mintableWindow']> {
  if (!f14EnabledFor(familyId)) return null;
  const fromCatalog = await catalogMintableWindow(database, familyId, now);
  if (fromCatalog) return fromCatalog;
  // No catalog row still ahead. A live reading already stored is last-known state
  // and is enough to mint a watch (VIL-684). Milton is not in the FSA map, so the
  // catalog match cannot see a row we just wrote for it.
  return rememberedFamilyOpening(database, familyId, now);
}

async function catalogMintableWindow(
  database: Database,
  familyId: string,
  now: Date,
): Promise<ReconcileView['mintableWindow']> {
  const [family] = await database
    .select({ areaCoarse: schema.families.areaCoarse })
    .from(schema.families)
    .where(eq(schema.families.id, familyId));
  const areaCoarse = family?.areaCoarse ?? null;
  if (areaCoarse === null) return null;

  const [children, windows] = await Promise.all([
    database
      .select({ dateOfBirth: schema.children.dateOfBirth })
      .from(schema.children)
      .where(eq(schema.children.familyId, familyId)),
    readWindows(database, areaCoarse),
  ]);

  const [match] = matchRegistrationWindows({
    windows,
    postal: areaCoarse,
    childrenAgesMonths: children.map((child) => ageInMonths(child.dateOfBirth, now)),
    now,
  });
  if (!match) return null;
  return {
    town: townLabel(match.window.municipality),
    opensForFamilyAt: match.opensForFamilyAt,
  };
}
