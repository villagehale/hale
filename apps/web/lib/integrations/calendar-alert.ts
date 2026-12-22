import { type CalendarStanding, type Database, schema } from '@hale/db';
import { and, eq, gte, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { f14EnabledFor } from '~/lib/channel/f14';
import { asciiCopy, asciiSpaces } from '~/lib/channel/intake/radar-decide';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { laneEnabled } from '~/lib/channel/lanes';
import { COVERED_BY_COMBINED_NOTICE, acceptedStatus, dedupeActive } from '~/lib/channel/ledger';
import { familyOutboundTarget } from '~/lib/channel/linq/family-outbound';
import { formatDay, formatTime } from '~/lib/channel/linq/household-calendar';
import { withOptOut } from '~/lib/channel/opt-out';
import {
  type ProactiveSendRequest,
  type ProactiveSendVerdict,
  holdStatus,
  startsBeforeNextLocalMorning,
} from '~/lib/channel/outbound-gate';
import {
  failedSendPatch,
  readSendRefusal,
  sendResolvingNewChat,
} from '~/lib/channel/outbound-transport';
import { readParentLanguage } from '~/lib/channel/parent-language';
import {
  ALERT_BURST_MIN,
  calendarAlertChangeKind,
  eventToldInAlertGroup,
  recentAlertGroup,
  shapeKatAlert,
} from '~/lib/channel/proactive/alert-group';
import { proactiveCadence } from '~/lib/channel/proactive/flag';
import {
  type CadenceLane,
  handOffProactive,
  isQueuedForDecider,
} from '~/lib/channel/proactive/queue';
import { isPrintableGsm7Basic } from '~/lib/channel/sms-segments';
import { speak } from '~/lib/channel/spoken-line';
import type { threadProactiveMessage } from '~/lib/channel/thread';
import { dayKeyOf, formatDayHeading } from '~/lib/format/datetime';
import { KID_NOTICE_PURPOSE, kidNoticeDedupeKey, readKidNoticeGates } from './calendar-kid-notice';

/**
 * A change on a connected Google Calendar becomes ONE text to the parent.
 *
 * The sibling of lib/integrations/email-alert.ts, and the differences are the whole of
 * the design. The inbox needs a classifier because most of what arrives in it is not
 * about this family; a calendar does not, because the parent PUT the event there.
 *
 * VIL-570: what is sent is the 1:1 kid notice ({@link kidNoticeSweep}): only a cancelled
 * or moved event Hale tracks as the kids', in words the model writes, or nothing. The
 * deterministic sentence further down is the retired VIL-527 path, kept behind a test
 * switch for the memory machinery it shares.
 *
 * THE SWEEP HAS A MEMORY (calendar_event_snapshots), which is the whole of the second
 * pass on this module. events.list is a delta reader: it hands a change over once and the
 * syncToken advances past it the same instant, so anything that could not be answered
 * from one change in isolation could not be answered at all. Three follow-ups off #650
 * were all that one gap:
 *   - a moved event read "is on your calendar for <new time>" — nothing held the OLD time;
 *   - one edit to a weekly class arrived as one change per instance — nothing grouped them;
 *   - a change refused by quiet hours was never offered again — nothing remembered that
 *     Hale still owed the text.
 *
 * WHAT IT MAY NOT DO:
 *   - The description and the attendees never leave this module. A calendar description
 *     is where a parent keeps the doctor's reason and the other family's address, and an
 *     attendee list is other people's email addresses (rule #1). The text carries the
 *     summary, the time, and a short clean location.
 *   - The memory holds the SHAPE of an event (when, all-day, which series) always, and
 *     the parent's own words — the clamped title, the vetted location — only while a text
 *     is owed and not one sweep longer. A table CHECK enforces that, not a habit.
 *   - A SEEDING run alerts nobody, and remembers everybody. The first sync of a
 *     connection sees the whole calendar; so does the full resync Google forces after a
 *     stale syncToken. Either one would be two hundred texts about events the parent
 *     already knows about — but it is also the ONLY sighting Hale ever gets of an event
 *     that pre-dates the connection, so a run that wrote nothing would make the first
 *     edit to any of them read as a first sighting. Shape only, no words, and a text
 *     already owed is left exactly as it was.
 *   - A family dark behind F14 is swept the same way, and for the same reason: no text,
 *     no receipt, nothing of the parent's kept — but the shape is written down, because
 *     the syncToken advances whether Hale may speak or not and a month of dark that wrote
 *     nothing would make the first change after the flip a first sighting too. A hold
 *     outstanding when the flag goes off is not sent late and not cancelled either; it
 *     ages out at {@link CALENDAR_ALERT_PENDING_MAX_DAYS} like any other. A connection
 *     with no connecting user has nobody to text and nobody's clock to read, so it is not
 *     swept at all.
 *   - Every ending is a named outcome ({@link CalendarAlertOutcome}) the cron summary
 *     counts (rule #11). `alert_failed` is the one this module cannot return for itself:
 *     the sweep holds a boundary around the call and names it, so a bug in Hale's alert
 *     path never arrives as a broken CALENDAR connection that stops the ingest too.
 */

/**
 * One raw change from an INCREMENTAL events.list page, before anything decides whether it
 * deserves a text. Cancelled items are here and deliberately not in the ingest events —
 * Hale holds no event store to delete from, but a cancellation is the single most useful
 * thing this feature says.
 */
export interface CalendarChange {
  eventId: string;
  /** Google's `recurringEventId`: the SERIES this item is an instance of, absent on a
   * one-off. The request sets `singleEvents=true`, so one edit to a weekly class comes
   * back as one change per instance — this is the only field that says so, and grouping
   * on it (with {@link seriesNews}, because a session called off is not the same news as
   * the term it was part of) is what turns six changes into one text. */
  recurringEventId?: string;
  /** The version of this event, and half the dedupe key — which is what makes a MOVED
   * event a new text and a re-read of the same page free. Google's `updated` where there
   * is one; the sync falls back to the etag and then to its own clock, because the items
   * carrying least are the cancellations (see `calendarChangeOf`). */
  updated: string;
  status: 'confirmed' | 'tentative' | 'cancelled';
  /** Google's `transparency`: opaque (busy) or transparent (free). Absent when unset. */
  transparency?: 'opaque' | 'transparent';
  /** `summary`, which Google permits to be absent — rendered generically rather than as a
   * sentence with a hole in it, and a tombstone never carries one at all. */
  title?: string;
  /** `dateTime` for a timed event, `date` for an all-day one, and a cancelled recurring
   * instance's `originalStartTime` where Google sent no `start`. A deleted SINGLE event
   * carries none of the three, which is {@link CALENDAR_ALERT_OUTCOMES}'s `no_start`. */
  start: { dateTime?: string; date?: string };
  end: { dateTime?: string; date?: string };
  location?: string;
  /** Where the connecting parent stands on it (calendar-standing.ts, VIL-651). Read
   * from the organizer and the attendee list, which are never stored. A tombstone carries
   * neither, so it reads as `own`; nothing is spoken about one from its own fields. Null on
   * a held text rebuilt from memory, which never kept it: not known, so not the parent's. */
  standing: CalendarStanding | null;
}

/**
 * Every way one change can end, flat so the cron summary can count it by name.
 *
 * `outside_window` and `no_start` are two facts, not one. "This is in forty days" is a
 * quiet week; "Google sent a tombstone with no date on it" is a sweep that cannot see —
 * and folding the second into the first is how a connector goes blind without anyone
 * being able to tell (rule #11). The three added with the memory keep that discipline:
 * `collapsed_into_series` is an instance a text DID go out about, `pending_expired` is a
 * text Hale gave up owing, and `pending_outside_window` is one the calendar overtook.
 */
export const CALENDAR_ALERT_OUTCOMES = [
  'sent',
  'already_sent',
  /** A second alert group inside the short window. Owed again once that window passes. */
  'alert_group_waiting',
  /** VIL-612 · live cadence queued the composed notice for the hourly decider. */
  'queued',
  'dark',
  'seeding_run',
  'outside_window',
  'no_start',
  'no_parent_user',
  'gate_refused:not_enrolled',
  'gate_refused:opt_out_unread',
  'gate_refused:no_watch_consent',
  'gate_refused:quiet_hours',
  'gate_refused:sends_paused',
  'no_send_target',
  'send_failed',
  'alert_failed',
  /** This instance was spoken for by the ONE text its series got. Not `already_sent`,
   * which means a previous sweep covered it: a sweep where a class moved reads as five of
   * these and one `sent`, and that is the shape the collapse is working. */
  'collapsed_into_series',
  /** A held change Hale stopped owing: the re-offer never got past the gate inside
   * {@link CALENDAR_ALERT_PENDING_MAX_DAYS}, and a three-day-old "it moved" is noise. */
  'pending_expired',
  /** A held change the calendar overtook — the event happened, or its cancellation is now
   * in the past — so there is nothing left to say. Distinct from `outside_window`, which
   * is about a change that arrived this sweep. */
  'pending_outside_window',
  /** The family has a claimed Linq group. Kid dates are spoken there by the
   * household notice. This SMS path stays quiet so a non-kid title never
   * reaches the group and nothing is retried as a 1:1. */
  'group_home',
  /** VIL-527: the 1:1 SMS sentence was fixed English template copy about ANY title on the
   * calendar, adult meetings included, re-minted on every `updated` stamp. A text that path
   * still owed which is not kid news (a held first sighting) is dropped under this name
   * and audited, never re-offered. */
  'fixed_copy_retired',
  /** VIL-570, the 1:1 kid notice. The change moved nothing a parent plans around: a first
   * sighting, an edit that left the status, start and end as the parent was last told, or
   * a title-only rename (the memory keeps no title, by its CHECK). */
  'not_material',
  /** Hale tracks no kid copy of this event (no live mirror with a `kid` verdict): an adult
   * or unsure event, one not judged yet, or one past the reminder horizon. */
  'not_kid_tracked',
  /** A teenager's event, or a kid event tied to no child in a family with a teenager. The
   * deterministic age gate keeps it from the parent (rule #1). */
  'teen_held',
  /** VIL-633. Someone else's invite the parent has not accepted (unanswered or tentative).
   * It stays mirrored for the week view, but its title is a stranger's words, so Hale says
   * nothing about it. */
  'invite_not_accepted',
  /** VIL-633. A kid copy mirrored before Hale read where the parent stands on it. Held the
   * same way until the next mirror sweep writes it. */
  'standing_unknown',
  /** The writer returned no text, so nothing was sent and the key was not spent. */
  'notice_unwritten',
  /** CALENDAR_ALERT_ENABLED is not `true`. The shape is remembered and a text already
   * owed is left as it was and re-offered once the lane is back on; one older than
   * {@link CALENDAR_ALERT_PENDING_MAX_DAYS} is aged out by the lane-off sweep itself. */
  'lane_off',
] as const;

export type CalendarAlertOutcome = (typeof CALENDAR_ALERT_OUTCOMES)[number];

export type CalendarAlertCounts = Record<CalendarAlertOutcome, number>;

export function emptyCalendarAlertCounts(): CalendarAlertCounts {
  return Object.fromEntries(CALENDAR_ALERT_OUTCOMES.map((o) => [o, 0])) as CalendarAlertCounts;
}

/**
 * One sweep's answer, in two lists rather than one.
 *
 * `changes` is positional — one outcome per change, in the order they arrived — because
 * that is the only way a caller can tell WHICH change was dropped. The re-offers are not
 * in that input at all, so appending them to it would make position meaningless and hide
 * them in a bucket that means something else (rule #11). The summary counts both.
 */
export interface CalendarAlertSweep {
  changes: readonly CalendarAlertOutcome[];
  /** One per pending snapshot this sweep picked back up, oldest debt first. */
  reoffers: readonly CalendarAlertOutcome[];
  /** Set when the calendar_alert lane is off: no passport stamp was inferred from these
   * changes, whatever INTEREST_PASSPORT_ENABLED says. Calendar stamps follow this lane. */
  passport?: 'lane_off';
}

/** How far ahead an event has to start to be worth interrupting for. A cancellation is
 * exempt from the ceiling (see {@link withinAlertWindow}) — a March camp that just went
 * away is news in September. */
export const CALENDAR_ALERT_WINDOW_DAYS = 14;

/** How long Hale keeps owing a text the gate refused. Past this the news is stale — a
 * three-day-old "it moved to Thursday" is worse than silence — and the hold is dropped
 * with its own name rather than lingering as a queue nobody drains. */
export const CALENDAR_ALERT_PENDING_MAX_DAYS = 3;

/** A group of this many instances of one series, in one sweep, is one text: two changes
 * about the same class are the same news said twice. Below it — a lone instance, which is
 * what a single cancelled session inside a live term reduces to — the change is an ordinary
 * single. */
const SERIES_MIN_INSTANCES = 2;

export const CALENDAR_ALERT_TEMPLATE_KEY = 'connector:calendar_alert';
export const CALENDAR_KID_NOTICE_TEMPLATE_KEY = 'connector:calendar_kid_notice';

/**
 * The endings that mean "not yet", as opposed to "no".
 *
 * Quiet hours are the hold this sweep re-offers. The text was worth sending, Hale
 * declined to send it THIS minute, and the syncToken has already moved past the change —
 * so unless the sweep writes down that it still owes one, the news is gone for good. A
 * consent refusal is deliberately not here: `not_enrolled` is not a wait, it is an answer.
 */
const HELD_OUTCOMES = new Set<CalendarAlertOutcome>([
  'gate_refused:quiet_hours',
  'gate_refused:sends_paused',
  'alert_group_waiting',
]);

/**
 * A calendar text quiet hours already refused stays owed and unsent. A send-pause
 * debt is a different wait and is offered again. The receipt is the record of
 * which wait this is: quiet hours write `suppressed_quiet_hours`.
 */
async function quietHoursCalendarDebt(
  database: Database,
  familyId: string,
  parentUserId: string,
  pendingSince: Date,
): Promise<boolean> {
  const [receipt] = await database
    .select({ id: schema.channelMessages.id })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, familyId),
        eq(schema.channelMessages.parentUserId, parentUserId),
        eq(schema.channelMessages.category, 'calendar_alert'),
        eq(schema.channelMessages.status, 'suppressed_quiet_hours'),
        gte(schema.channelMessages.createdAt, new Date(pendingSince.getTime() - 60 * 60_000)),
      ),
    )
    .limit(1);
  return receipt !== undefined;
}

/**
 * Keyed on the CONNECTION, the event and Google's `updated` stamp.
 *
 * The third component is what makes this feature honest about edits: a no-op re-sync
 * replays the same stamp and costs nothing, while a moved event carries a new one and
 * earns a second text. Keyed on the event alone, Hale would announce a class once and
 * never mention that it moved.
 */
export function calendarAlertDedupeKey(
  integrationId: string,
  eventId: string,
  updated: string,
): string {
  return `calendar_alert:${integrationId}:${eventId}:${updated}`;
}

/**
 * The same key for a SERIES, so one edit to a weekly class is one text however many
 * instances carried it.
 *
 * The stamp is the LATEST of the group's, which is what makes a re-offer of a held series
 * claim the key the original hold would have claimed: both groups carry the same set of
 * `updated` values, so both reduce to the same string.
 *
 * The KIND is in the key for the same reason it is in the grouping ({@link seriesNews}):
 * the live half and the cancelled half of one series are two different texts, and one key
 * over both would let whichever went second read as a duplicate of the first.
 */
export function calendarSeriesAlertDedupeKey(
  integrationId: string,
  recurringEventId: string,
  news: SeriesNews,
  updated: string,
): string {
  return `calendar_alert:${integrationId}:series:${news}:${recurringEventId}:${updated}`;
}

export interface CalendarAlertPorts {
  gate(request: ProactiveSendRequest): Promise<ProactiveSendVerdict>;
  resolvePhone(database: Database, parentUserId: string): Promise<string | null>;
  transport: ChannelTransport;
  threadMessage: typeof threadProactiveMessage;
  /** The parent's wall clock — the zone every time in the message is rendered in. */
  timeZone(parentUserId: string): Promise<string>;
}

export interface CalendarAlertInput {
  familyId: string;
  /** `integrations.user_id`, which the column permits to be null. A calendar with no
   * connecting user has nobody to text, and that is an outcome, not a skip. */
  parentUserId: string | null;
  integrationId: string;
  /** This run had no syncToken to start from (a first sync, or the full resync Google
   * forces after a stale one), so its changes are the calendar's whole history. */
  seeding: boolean;
  changes: readonly CalendarChange[];
  now: Date;
}

/** One change placed in time, with everything the sweep knows about it: where its outcome
 * goes, what Hale last said about it, and how long it has been owed. */
interface Placed {
  change: CalendarChange;
  span: EventSpan;
  /** The start the parent was last told, when it differs from this one. Null on a first
   * sighting and on a cancellation, both of which read as today's sentence. */
  previous: PriorStart | null;
  /** When Hale started owing this text, or null for a change that arrived this sweep. */
  pendingSince: Date | null;
  write(outcome: CalendarAlertOutcome): void;
}

/** One text, and the one to five instances it speaks for. The first member is the one it
 * is derived from and the one that receives the real outcome. */
interface Offer {
  group: readonly Placed[];
  dedupeKey: string;
  pendingSince: Date | null;
  startMs: number;
  templateKey: string;
  /** The text, or null when the writer declined: nothing is sent and nothing is claimed. */
  write(): Promise<string | null>;
  /** What the memory has to keep if this one is held — the whole of the re-offer. */
  heldTitle: string;
  heldLocation: string | null;
  /** When the news stops being worth a text: the soonest start it is about. */
  worthlessAfter: Date | null;
  /** Same-day (before the next local morning) sends now. Later news waits for the decider. */
  lane: CadenceLane;
}

/**
 * One sweep's worth of calendar changes for one connection → one outcome per change, plus
 * one per pending text this sweep picked back up.
 *
 * WHAT HALE ALREADY OWED COMES FIRST, then eligibility, then the cap — and that order is
 * the whole of this function's shape.
 *
 * Eligibility before the cap, because a change Hale would never text about is not a slot:
 * renaming a weekly class returns every instance of the series with a fresh `updated`
 * stamp, the finished ones included, and capping before the window is judged lets five
 * Tuesdays that already happened swallow the sweep while tomorrow's class goes unsaid.
 *
 * Debts before new news, because a debt is already late. A text quiet hours refused at
 * 11:40 p.m. is offered again at 8 a.m., and it would never survive a queue that always
 * put this minute's edits in front of it.
 */
/** VIL-527: the fixed-copy sentence below is retired in production. Only the legacy
 * suite flips this to keep exercising the memory/dedupe machinery it still relies on. */
let fixedCopyRetired = true;
export function __setCalendarAlertFixedCopyRetiredForTests(value: boolean): void {
  fixedCopyRetired = value;
}

// ── VIL-570: the 1:1 kid notice ──────────────────────────────────────────────

/** What a kid change is news of. A move carries the start (and, when Hale knows it, the
 * end) the parent was last told. */
type KidNews =
  | { kind: 'cancelled' }
  | { kind: 'moved'; was: { startMs: number; endMs: number | null; allDay: boolean } };

interface KidPlaced extends Placed {
  news: KidNews;
  /** The event's name for the writer, '' unless the parent organized it or it is their own
   * (readKidNoticeGates): Google's, or the kid copy's for a bare tombstone. */
  title: string;
  kidName: string | null;
}

/**
 * The sweep for a family Hale may speak to 1:1: a kid event on the connected calendar was
 * cancelled or moved, and the model writes the one text about it, or nothing is sent.
 *
 * It keeps the memory's whole contract. Every change is remembered; a quiet-hours hold is
 * owed and re-offered for {@link CALENDAR_ALERT_PENDING_MAX_DAYS}; a weekly class edited
 * at once is one text. What differs from the retired path is what may be said and how:
 * only a material change (status, start, end) to an event Hale tracks as the kids', in
 * words the model writes in the parent's language.
 *
 * A held text is re-offered without asking the kid gate again: the hold was only written
 * for a change that passed it, and by the next sweep the mirror has dropped the copy of a
 * cancelled event. A hold that is not news (only the retired path ever held a first
 * sighting) is dropped and audited under the retired path's name.
 */
async function kidNoticeSweep(
  database: Database,
  input: CalendarAlertInput,
  parentUserId: string,
  ports: CalendarAlertPorts,
): Promise<CalendarAlertSweep> {
  const { familyId, integrationId, changes, now } = input;
  // A claimed household group is the home channel and keeps its own notice; nothing here
  // is retried there or as a 1:1.
  const outbound = await familyOutboundTarget(database, familyId, {
    contentClass: 'event_logistics',
  });
  if (outbound.channel === 'group') {
    const reoffers = await expireStaleDebts(database, input, parentUserId, ports);
    await rememberOnly(database, input, parentUserId, ports);
    return { changes: changes.map(() => 'group_home'), reoffers };
  }

  const memory = await readSnapshots(database, integrationId, changes);
  const arrived = new Set(changes.map((change) => change.eventId));
  const debts = memory
    .filter((row): row is PendingSnapshot => isPending(row) && !arrived.has(row.eventId))
    .sort((a, b) => a.pendingSince.getTime() - b.pendingSince.getTime());
  if (changes.length === 0 && debts.length === 0) return { changes: [], reoffers: [] };

  const priorByEvent = new Map(memory.map((row) => [row.eventId, row]));
  const timeZone = await ports.timeZone(parentUserId);
  const changeOutcomes = new Array<CalendarAlertOutcome>(changes.length);
  const reofferOutcomes = new Array<CalendarAlertOutcome>(debts.length);
  const writes = new Map<string, SnapshotWrite>();

  const fresh: Array<Placed & { news: KidNews }> = [];
  changes.forEach((change, at) => {
    const write = (outcome: CalendarAlertOutcome) => {
      changeOutcomes[at] = outcome;
    };
    const span = eventSpan(change, timeZone);
    if (span === null) {
      write('no_start');
      return;
    }
    const prior = priorByEvent.get(change.eventId);
    const news = kidNewsOf(prior, change, span);
    const placed: Placed = {
      change,
      span,
      previous: news?.kind === 'moved' ? priorStartOf(news) : null,
      pendingSince: prior?.pendingSince ?? null,
      write,
    };
    if (news === null) {
      write('not_material');
      remember(writes, placed, null);
      return;
    }
    if (!withinAlertWindow(change, span, now)) {
      write('outside_window');
      remember(writes, placed, null);
      return;
    }
    fresh.push({ ...placed, news });
  });

  const owed: KidPlaced[] = [];
  const retired: PendingSnapshot[] = [];
  debts.forEach((row, at) => {
    const write = (outcome: CalendarAlertOutcome) => {
      reofferOutcomes[at] = outcome;
    };
    const placed = revive(row, timeZone, write);
    if (now.getTime() - row.pendingSince.getTime() > CALENDAR_ALERT_PENDING_MAX_DAYS * 86_400_000) {
      write('pending_expired');
      remember(writes, placed, null);
      return;
    }
    if (isOver(placed.span, now)) {
      write('pending_outside_window');
      remember(writes, placed, null);
      return;
    }
    const news = heldNews(row);
    if (news === null) {
      write('fixed_copy_retired');
      remember(writes, placed, null);
      retired.push(row);
      return;
    }
    owed.push({ ...placed, news, title: row.heldTitle, kidName: null });
  });
  for (let at = 0; at < owed.length; at += 1) {
    const placed = owed[at];
    if (placed === undefined || placed.pendingSince === null) continue;
    if (
      await quietHoursCalendarDebt(database, familyId, parentUserId, placed.pendingSince)
    ) {
      placed.write('gate_refused:quiet_hours');
      owed.splice(at, 1);
      at -= 1;
    }
  }
  await auditRetiredDebts(database, familyId, integrationId, retired);

  const gates = await readKidNoticeGates(
    database,
    { familyId, integrationId, now },
    fresh.map((placed) => placed.change),
  );
  const cleared: KidPlaced[] = [];
  const notTheParents = { inviteNotAccepted: 0, standingUnknown: 0 };
  for (const placed of fresh) {
    const gate = gates.get(placed.change.eventId);
    if (gate === undefined || !gate.cleared) {
      const why = gate?.why ?? 'not_kid_tracked';
      if (why === 'invite_not_accepted') notTheParents.inviteNotAccepted += 1;
      if (why === 'standing_unknown') notTheParents.standingUnknown += 1;
      placed.write(why);
      remember(writes, placed, null);
      continue;
    }
    cleared.push({ ...placed, title: gate.title, kidName: gate.kidName });
  }
  if (notTheParents.inviteNotAccepted + notTheParents.standingUnknown > 0) {
    // Counts only: no family, connection, event or title (rule #1).
    console.info(notTheParents, "calendar kid notice: not the parent's own event");
  }

  let language: Promise<string> | undefined;
  const languageOnce = () => {
    language ??= readParentLanguage(database, { familyId, parentUserId });
    return language;
  };
  const offers = [
    ...kidOffersOf(owed, integrationId, timeZone, languageOnce, now).sort(
      (a, b) => (a.pendingSince?.getTime() ?? 0) - (b.pendingSince?.getTime() ?? 0),
    ),
    ...kidOffersOf(cleared, integrationId, timeZone, languageOnce, now).sort(
      (a, b) => a.startMs - b.startMs,
    ),
  ];
  await sendKidOffers(database, input, parentUserId, offers, ports, writes);

  await writeSnapshots(database, integrationId, writes, now);
  const { syncPassportFromCalendarChanges } = await import('~/lib/passport/ingest');
  await syncPassportFromCalendarChanges(database, {
    familyId,
    integrationId,
    parentUserId,
    changes,
    now,
  });
  return { changes: changeOutcomes, reoffers: reofferOutcomes };
}

/**
 * Whether this sighting is news a parent plans around, judged against what they were last
 * told. A held change re-delivered unchanged is still the news it was held as.
 */
function kidNewsOf(
  prior: SnapshotRow | undefined,
  change: CalendarChange,
  span: EventSpan,
): KidNews | null {
  if (prior !== undefined && prior.pendingSince !== null && sameShape(prior, change, span)) {
    return heldNews(prior);
  }
  if (change.status === 'cancelled') {
    return prior?.status === 'cancelled' && prior.pendingSince === null
      ? null
      : { kind: 'cancelled' };
  }
  if (prior === undefined || prior.status === 'cancelled') return null;
  const told = toldSpan(prior);
  if (told === null) return null;
  const moved =
    told.startMs !== span.startMs ||
    told.allDay !== span.allDay ||
    (told.endMs !== null && told.endMs !== span.endMs);
  return moved ? { kind: 'moved', was: told } : null;
}

function sameShape(prior: SnapshotRow, change: CalendarChange, span: EventSpan): boolean {
  return (
    prior.status === change.status &&
    prior.allDay === span.allDay &&
    prior.startAt?.getTime() === span.startMs &&
    (prior.endAt?.getTime() ?? null) === span.endMs
  );
}

/** What the parent last heard. While a text is owed the row holds the unsaid shape, so
 * only the held "moved from" is known, and not its end. */
function toldSpan(
  prior: SnapshotRow,
): { startMs: number; endMs: number | null; allDay: boolean } | null {
  if (prior.pendingSince !== null) {
    return prior.heldMovedFromAt === null || prior.heldMovedFromAllDay === null
      ? null
      : {
          startMs: prior.heldMovedFromAt.getTime(),
          endMs: null,
          allDay: prior.heldMovedFromAllDay,
        };
  }
  if (prior.startAt === null) return null;
  return {
    startMs: prior.startAt.getTime(),
    endMs: prior.endAt?.getTime() ?? null,
    allDay: prior.allDay,
  };
}

/** The news a hold was written for: a cancellation, or a move from its held start. */
function heldNews(row: SnapshotRow): KidNews | null {
  if (row.status === 'cancelled') return { kind: 'cancelled' };
  if (row.heldMovedFromAt === null || row.heldMovedFromAllDay === null) return null;
  return {
    kind: 'moved',
    was: { startMs: row.heldMovedFromAt.getTime(), endMs: null, allDay: row.heldMovedFromAllDay },
  };
}

function priorStartOf(news: Extract<KidNews, { kind: 'moved' }>): PriorStart {
  return { startMs: news.was.startMs, allDay: news.was.allDay };
}

/** One text per series-and-kind with two or more instances, one per everything else. */
function kidOffersOf(
  placed: readonly KidPlaced[],
  integrationId: string,
  timeZone: string,
  language: () => Promise<string>,
  now: Date,
): Offer[] {
  const groups = new Map<string, KidPlaced[]>();
  for (const one of placed) {
    const series = one.change.recurringEventId;
    const key =
      series === undefined ? `event:${one.change.eventId}` : `series:${one.news.kind}:${series}`;
    const group = groups.get(key);
    if (group) group.push(one);
    else groups.set(key, [one]);
  }
  const offers: Offer[] = [];
  for (const [key, members] of groups) {
    members.sort((a, b) => a.span.startMs - b.span.startMs);
    const asSeries = key.startsWith('series:') && members.length >= SERIES_MIN_INSTANCES;
    const sets = asSeries ? [members] : members.map((one) => [one]);
    for (const group of sets)
      offers.push(kidOfferOf(group, integrationId, timeZone, language, now));
  }
  return offers;
}

function kidOfferOf(
  group: readonly KidPlaced[],
  integrationId: string,
  timeZone: string,
  language: () => Promise<string>,
  now: Date,
): Offer {
  const lead = group[0];
  if (lead === undefined) throw new Error('kidOfferOf: an empty group');
  const series = group.length > 1 ? lead.change.recurringEventId : undefined;
  const title = group.map((member) => member.title).find((one) => one !== '') ?? '';
  const pendingSince = group.reduce<Date | null>(
    (oldest, member) =>
      member.pendingSince === null || (oldest !== null && oldest <= member.pendingSince)
        ? oldest
        : member.pendingSince,
    null,
  );
  return {
    group,
    dedupeKey: kidNoticeDedupeKey(
      integrationId,
      series === undefined ? lead.change.eventId : `series:${series}`,
      group.map((member) => ({
        status: member.change.status,
        startMs: member.span.startMs,
        endMs: member.span.endMs,
        title,
      })),
    ),
    pendingSince,
    startMs: lead.span.startMs,
    templateKey: CALENDAR_KID_NOTICE_TEMPLATE_KEY,
    write: async () => {
      const tag = await language();
      return speak({
        purpose: KID_NOTICE_PURPOSE,
        language: tag,
        facts: kidNoticeFacts(lead, group.length, title, timeZone, tag),
      });
    },
    // The memory's CHECK needs a held name; an unnamed event is held as the empty string.
    heldTitle: title,
    heldLocation: null,
    ...offerCadence(group, now, timeZone),
  };
}

/** The facts the writer is given, every one of them already decided. No description, no
 * attendee, no location (rule #1). */
function kidNoticeFacts(
  lead: KidPlaced,
  instances: number,
  title: string,
  timeZone: string,
  language: string,
): Record<string, string> {
  const start = new Date(lead.span.startMs);
  const facts: Record<string, string> = {
    change: lead.news.kind,
    day: formatDay(start, timeZone, language),
  };
  if (title !== '') facts.event = title;
  if (lead.kidName !== null) facts.kid = lead.kidName;
  if (!lead.span.allDay) {
    facts.time = formatTime(start, timeZone, language);
    if (lead.span.endMs > lead.span.startMs) {
      facts.end_time = formatTime(new Date(lead.span.endMs), timeZone, language);
    }
  }
  if (lead.news.kind === 'moved') {
    const was = new Date(lead.news.was.startMs);
    facts.was_day = formatDay(was, timeZone, language);
    if (!lead.news.was.allDay) facts.was_time = formatTime(was, timeZone, language);
  }
  if (instances > 1) facts.sessions = String(instances);
  return facts;
}

/** One immutable row per dropped hold the retired path left behind. Enums only. */
async function auditRetiredDebts(
  database: Database,
  familyId: string,
  integrationId: string,
  rows: readonly PendingSnapshot[],
): Promise<void> {
  if (rows.length === 0) return;
  await database.insert(schema.auditLog).values(
    rows.map((row) => ({
      familyId,
      actor: 'system' as const,
      actionTaken: 'calendar_alert_debt_retired',
      targetTable: 'calendar_event_snapshots',
      targetId: `${integrationId}:${row.eventId}`,
      after: {
        reason: 'fixed_copy_retired',
        moved: row.heldMovedFromAt !== null,
        pendingSince: row.pendingSince.toISOString(),
      },
    })),
  );
}

export async function alertParentForCalendarChanges(
  database: Database,
  input: CalendarAlertInput,
  ports: CalendarAlertPorts,
): Promise<CalendarAlertSweep> {
  const { familyId, parentUserId, integrationId, changes, now } = input;
  if (parentUserId === null) return { changes: changes.map(() => 'no_parent_user'), reoffers: [] };
  const laneOn = laneEnabled('calendar_alert');
  if (input.seeding) {
    await rememberOnly(database, input, parentUserId, ports, { passport: laneOn });
    const seeded = changes.map((): CalendarAlertOutcome => 'seeding_run');
    if (laneOn) return { changes: seeded, reoffers: [] };
    logPassportLaneOff(input);
    return { changes: seeded, reoffers: [], passport: 'lane_off' };
  }
  if (!laneOn) {
    const reoffers = await expireStaleDebts(database, input, parentUserId, ports);
    await rememberOnly(database, input, parentUserId, ports, { passport: false });
    logPassportLaneOff(input);
    return { changes: changes.map(() => 'lane_off'), reoffers, passport: 'lane_off' };
  }
  // The flag is a pure function of the family id, so nothing above it costs a query and a
  // dark sweep of an empty page is the cheapest thing this module does. A dark sweep with
  // changes in it still REMEMBERS them: the syncToken advances whether Hale may speak or
  // not, so a dark period that wrote nothing would leave the memory holding a calendar
  // weeks out of date, and the first change after the flip would read as a first sighting
  // or name a "was" nobody was ever told.
  if (!f14EnabledFor(familyId)) {
    await rememberOnly(database, input, parentUserId, ports);
    return { changes: changes.map(() => 'dark'), reoffers: [] };
  }
  // VIL-527 retired the fixed English sentence below this branch: it named any title on the
  // calendar, adult meetings included, and re-minted on every `updated` stamp. VIL-570 is
  // what speaks instead: a model-written notice, kid events only, material changes only.
  if (fixedCopyRetired) return kidNoticeSweep(database, input, parentUserId, ports);
  // The group is the home channel. Kid dates are spoken by the household
  // notice. The SMS sentence names whatever title Google stored, including
  // events that are not the kids', so it does not move to the group and it
  // is not sent as a 1:1.
  const outbound = await familyOutboundTarget(database, familyId, {
    contentClass: 'event_logistics',
  });
  if (outbound.channel === 'group') {
    await rememberOnly(database, input, parentUserId, ports);
    console.info(
      { familyId },
      'calendar alert: group is the home channel — SMS path quiet, kid dates use the group notice',
    );
    return { changes: changes.map(() => 'group_home'), reoffers: [] };
  }

  // ONE read for both halves of the memory: what Hale last said about the events in this
  // page, and every text it still owes on this connection. A quiet calendar with no debts
  // costs this one indexed query and nothing else — not even the clock read.
  const memory = await readSnapshots(database, integrationId, changes);
  const arrived = new Set(changes.map((change) => change.eventId));
  const debts = memory
    .filter((row): row is PendingSnapshot => isPending(row) && !arrived.has(row.eventId))
    .sort((a, b) => a.pendingSince.getTime() - b.pendingSince.getTime());
  if (changes.length === 0 && debts.length === 0) return { changes: [], reoffers: [] };

  const priorByEvent = new Map(memory.map((row) => [row.eventId, row]));
  const timeZone = await ports.timeZone(parentUserId);
  const changeOutcomes = new Array<CalendarAlertOutcome>(changes.length);
  const reofferOutcomes = new Array<CalendarAlertOutcome>(debts.length);
  const writes = new Map<string, SnapshotWrite>();

  const fresh: Placed[] = [];
  changes.forEach((change, at) => {
    const write = (outcome: CalendarAlertOutcome) => {
      changeOutcomes[at] = outcome;
    };
    const span = eventSpan(change, timeZone);
    // Nothing to remember about a shape nothing can place: a snapshot with no start
    // cannot make the next sighting a move, and cannot be re-offered either.
    if (span === null) {
      write('no_start');
      return;
    }
    const placed: Placed = {
      change,
      span,
      previous: movedFrom(priorByEvent.get(change.eventId), change, span),
      pendingSince: priorByEvent.get(change.eventId)?.pendingSince ?? null,
      write,
    };
    if (isOver(span, now)) {
      write('outside_window');
      // Remembered anyway, and deliberately: an event Hale stayed quiet about is still an
      // event whose time it now knows, so the edit that pulls it back into the fortnight
      // reads as the move it is.
      remember(writes, placed, null);
      return;
    }
    fresh.push(placed);
  });

  const owed: Placed[] = [];
  debts.forEach((row, at) => {
    const write = (outcome: CalendarAlertOutcome) => {
      reofferOutcomes[at] = outcome;
    };
    const placed = revive(row, timeZone, write);
    const ageMs = now.getTime() - row.pendingSince.getTime();
    if (ageMs > CALENDAR_ALERT_PENDING_MAX_DAYS * 86_400_000) {
      write('pending_expired');
      remember(writes, placed, null);
      return;
    }
    if (isOver(placed.span, now)) {
      write('pending_outside_window');
      remember(writes, placed, null);
      return;
    }
    owed.push(placed);
  });
  for (let at = 0; at < owed.length; at += 1) {
    const placed = owed[at];
    if (placed === undefined || placed.pendingSince === null) continue;
    if (
      await quietHoursCalendarDebt(database, familyId, parentUserId, placed.pendingSince)
    ) {
      placed.write('gate_refused:quiet_hours');
      owed.splice(at, 1);
      at -= 1;
    }
  }

  const offers = [
    ...offersOf(owed, integrationId, timeZone, now, writes, 'pending_outside_window').sort(
      (a, b) => (a.pendingSince?.getTime() ?? 0) - (b.pendingSince?.getTime() ?? 0),
    ),
    ...offersOf(fresh, integrationId, timeZone, now, writes, 'outside_window').sort(
      (a, b) => a.startMs - b.startMs,
    ),
  ];
  for (const offer of offers) {
    const outcome = await sendOffer(database, input, parentUserId, offer, ports);
    settle(offer, outcome, writes, now);
  }

  await writeSnapshots(database, integrationId, writes, now);
  const { syncPassportFromCalendarChanges } = await import('~/lib/passport/ingest');
  await syncPassportFromCalendarChanges(database, {
    familyId,
    integrationId,
    parentUserId,
    changes,
    now,
  });
  return { changes: changeOutcomes, reoffers: reofferOutcomes };
}

function logPassportLaneOff(input: CalendarAlertInput): void {
  console.info(
    {
      familyId: input.familyId,
      integrationId: input.integrationId,
      changes: input.changes.length,
      seeding: input.seeding,
      passport: 'lane_off',
    },
    'calendar alert: lane off, no passport stamps from these changes',
  );
}

/**
 * The whole job of a sweep that may alert nobody: write down the SHAPE of a calendar no
 * text is going out about.
 *
 * Two sweeps end here. The first sync of a connection — and the full resync Google forces
 * after a stale syncToken — is the only sighting the memory ever gets of everything that
 * pre-dates it. A sweep for a family still dark behind F14 is the same shape for a
 * different reason: the syncToken advances past those changes regardless, so a dark month
 * that wrote nothing leaves the memory a month stale. Either way, skipping the write costs
 * nothing anyone can see on the day and makes the next edit read as a first sighting —
 * which is the follow-up this module exists to close.
 *
 * A text already owed is left exactly as it was, row and words and instant. A resync is
 * Google losing its place and a dark flag is Hale being told not to speak; neither is Hale
 * giving up on a text it promised — and dropping the debt inside either would end it under
 * an outcome that says "alerted nobody" (rule #11). A hold outstanding when the flag goes
 * off ages out at {@link CALENDAR_ALERT_PENDING_MAX_DAYS} like any other.
 */
async function rememberOnly(
  database: Database,
  input: CalendarAlertInput,
  parentUserId: string,
  ports: CalendarAlertPorts,
  opts: { passport: boolean } = { passport: true },
): Promise<void> {
  const { integrationId, changes, now } = input;
  if (changes.length === 0) return;
  const owed = new Set(
    (await readSnapshots(database, integrationId, [])).map((row) => row.eventId),
  );
  const timeZone = await ports.timeZone(parentUserId);
  const writes = new Map<string, SnapshotWrite>();
  for (const change of changes) {
    if (owed.has(change.eventId)) continue;
    const span = eventSpan(change, timeZone);
    // Nothing to remember about a shape nothing can place: it cannot make the next
    // sighting a move, and it cannot be re-offered either.
    if (span !== null) remember(writes, { change, span }, null);
  }
  await writeSnapshots(database, integrationId, writes, now);
  if (!opts.passport) return;
  const { syncPassportFromCalendarChanges } = await import('~/lib/passport/ingest');
  await syncPassportFromCalendarChanges(database, {
    familyId: input.familyId,
    integrationId,
    parentUserId,
    changes,
    now,
  });
}

/**
 * The retention bound with the lane off. Nothing is re-offered while it is off, so the
 * only place a hold's age is read would otherwise be the first sweep after it is back on —
 * and the parent's own words would sit in the memory for the whole of the lane-off period
 * instead of {@link CALENDAR_ALERT_PENDING_MAX_DAYS}. Same ending, same name, as a debt the
 * live sweep finds too old.
 */
async function expireStaleDebts(
  database: Database,
  input: CalendarAlertInput,
  parentUserId: string,
  ports: CalendarAlertPorts,
): Promise<CalendarAlertOutcome[]> {
  const { integrationId, now } = input;
  const stale = (await readSnapshots(database, integrationId, [])).filter(
    (row): row is PendingSnapshot =>
      isPending(row) &&
      now.getTime() - row.pendingSince.getTime() > CALENDAR_ALERT_PENDING_MAX_DAYS * 86_400_000,
  );
  if (stale.length === 0) return [];
  const timeZone = await ports.timeZone(parentUserId);
  const writes = new Map<string, SnapshotWrite>();
  // The outcome is the return value below, so a revived change has nowhere to write it.
  const returned = () => {};
  for (const row of stale) remember(writes, revive(row, timeZone, returned), null);
  await writeSnapshots(database, integrationId, writes, now);
  return stale.map(() => 'pending_expired');
}

/** Claims a kid change a group text already covered, without a second send. */
async function coverCalendarOffer(
  database: Database,
  input: CalendarAlertInput,
  parentUserId: string,
  offer: Offer,
  lead: Placed,
): Promise<CalendarAlertOutcome> {
  const { familyId, now } = input;
  if (await dedupeActive(offer.dedupeKey, database)) return 'already_sent';
  const [claimed] = await database
    .insert(schema.channelMessages)
    .values({
      familyId,
      parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'calendar_alert',
      templateKey: offer.templateKey,
      dedupeKey: offer.dedupeKey,
      status: acceptedStatus('sms'),
      sentAt: now,
      errorCode: COVERED_BY_COMBINED_NOTICE,
    })
    .onConflictDoNothing()
    .returning({ id: schema.channelMessages.id });
  if (!claimed) return 'already_sent';
  await database.insert(schema.auditLog).values({
    familyId,
    actor: 'system',
    actionTaken: 'calendar_alert_sent',
    targetTable: 'channel_messages',
    targetId: claimed.id,
    after: {
      status: lead.change.status,
      allDay: lead.span.allDay,
      instances: offer.group.length,
      moved: lead.previous !== null,
      googleEventId: lead.change.eventId,
      ...calendarChangeAudit(lead),
    },
  });
  return 'sent';
}

/**
 * Several kid changes that would each text go out as one message. One change
 * stays on the single-text path, so its sentence is the one the writer wrote.
 * A change already told by an email in this window is not texted again.
 */
async function sendKidOffers(
  database: Database,
  input: CalendarAlertInput,
  parentUserId: string,
  offers: readonly Offer[],
  ports: CalendarAlertPorts,
  writes: Map<string, SnapshotWrite>,
): Promise<void> {
  const { familyId, now } = input;
  const cadence = proactiveCadence();
  const telling: Offer[] = [];
  for (const offer of offers) {
    const lead = offer.group[0];
    const eventId = lead?.change.eventId;
    const change =
      lead === undefined
        ? null
        : calendarAlertChangeKind(lead.change.status, lead.previous !== null);
    // Same event and same kind was already told. A different kind stays in the
    // sweep: settling it already_sent would drop the snapshot and never retry.
    if (
      eventId !== undefined &&
      change !== null &&
      (await eventToldInAlertGroup(database, familyId, eventId, now, change))
    ) {
      settle(offer, 'already_sent', writes, now);
      continue;
    }
    telling.push(offer);
  }
  const sendNow = telling.filter((offer) => cadence === 'off' || offer.lane === 'immediate');
  for (const offer of telling) {
    if (sendNow.includes(offer)) continue;
    settle(offer, await sendOffer(database, input, parentUserId, offer, ports), writes, now);
  }
  const first = sendNow[0];
  if (first === undefined) return;
  if (sendNow.length >= ALERT_BURST_MIN && (await recentAlertGroup(database, familyId, now))) {
    for (const offer of sendNow) settle(offer, 'alert_group_waiting', writes, now);
    return;
  }
  if (sendNow.length === 1) {
    settle(first, await sendOffer(database, input, parentUserId, first, ports), writes, now);
    return;
  }
  const written: Array<{ offer: Offer; text: string }> = [];
  for (const offer of sendNow) {
    const text = await offer.write();
    if (text === null) {
      settle(offer, 'notice_unwritten', writes, now);
      continue;
    }
    written.push({ offer, text });
  }
  const lead = written[0];
  if (lead === undefined) return;
  if (written.length === 1) {
    settle(
      lead.offer,
      await sendOffer(
        database,
        input,
        parentUserId,
        { ...lead.offer, write: async () => lead.text },
        ports,
      ),
      writes,
      now,
    );
    return;
  }
  const body = shapeKatAlert(written.map((item) => item.text).join('\n\n'));
  const outcome = await sendOffer(
    database,
    input,
    parentUserId,
    { ...lead.offer, write: async () => body },
    ports,
  );
  settle(lead.offer, outcome, writes, now);
  if (outcome !== 'sent') {
    // The group did not go out. Texting each remaining change on its own is the burst.
    for (const rest of written.slice(1)) settle(rest.offer, 'alert_group_waiting', writes, now);
    return;
  }
  for (const rest of written.slice(1)) {
    settle(
      rest.offer,
      await sendOffer(database, input, parentUserId, rest.offer, ports, 'cover'),
      writes,
      now,
    );
  }
}

async function sendOffer(
  database: Database,
  input: CalendarAlertInput,
  parentUserId: string,
  offer: Offer,
  ports: CalendarAlertPorts,
  mode: 'send' | 'cover' = 'send',
): Promise<CalendarAlertOutcome> {
  const { familyId, now } = input;
  const lead = offer.group[0];
  if (lead === undefined) throw new Error('sendOffer: an offer with no instances');
  if (mode === 'cover') return coverCalendarOffer(database, input, parentUserId, offer, lead);
  if (await dedupeActive(offer.dedupeKey, database)) return 'already_sent';
  // Before the gate and the writer: a tick that already queued this change must not
  // compose it again.
  if (await isQueuedForDecider(database, familyId, offer.dedupeKey)) return 'queued';

  const verdict = await ports.gate({ familyId, parentUserId, kind: 'calendar_alert', now });
  if (!verdict.allowed) {
    // ONE receipt per piece of NEW news the gate refuses, written the moment it is
    // refused — and, for a hold that is a "not yet", half of a promise: the caller writes
    // the other half into the memory, so the syncToken moving past this change no longer
    // means nobody will ever offer it again.
    //
    // A re-offer the gate refuses again is the SAME suppressed text, and a row per attempt
    // would be forty-odd of them per held text per quiet-hours night on the surface a
    // parent reads. Logged instead, never silent (rule #11) — and the outcome is named in
    // the sweep's answer either way.
    //
    // The key stays NULL: the unique index is total over non-null dedupe keys, so a
    // suppression carrying it would block the send it is a record of NOT making.
    if (offer.pendingSince === null) {
      await database.insert(schema.channelMessages).values({
        familyId,
        parentUserId,
        channel: 'sms',
        direction: 'out',
        category: 'calendar_alert',
        templateKey: offer.templateKey,
        dedupeKey: null,
        status: holdStatus(verdict.reason),
      });
    }
    console.warn(
      { familyId, reason: verdict.reason, owedSince: offer.pendingSince?.toISOString() ?? null },
      'calendar alert: held by the outbound gate',
    );
    return `gate_refused:${verdict.reason}`;
  }

  const message = await offer.write();
  if (message === null) {
    console.warn({ familyId }, 'calendar alert: the writer returned no text - nothing sent');
    return 'notice_unwritten';
  }

  const handedOff = await handOffProactive(
    database,
    [
      {
        familyId,
        parentUserId,
        kind: 'calendar_alert',
        category: 'calendar_alert',
        templateKey: offer.templateKey,
        what: message,
        why: 'calendar_alert',
        sourceUrl: null,
        worthlessAfter: offer.worthlessAfter,
        parentRequested: false,
        dedupeKey: offer.dedupeKey,
        payload: { auditVerb: 'calendar_alert_sent' },
      },
    ],
    offer.lane,
  );
  if (handedOff === 'queued') {
    await database.insert(schema.auditLog).values({
      familyId,
      actor: 'system',
      actionTaken: 'proactive_cadence_queued',
      targetTable: 'families',
      targetId: familyId,
      after: { kind: 'calendar_alert' },
    });
    return 'queued';
  }

  // CLAIM FIRST, by the insert rather than by a read a concurrent sweep can race.
  const [claimed] = await database
    .insert(schema.channelMessages)
    .values({
      familyId,
      parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'calendar_alert',
      templateKey: offer.templateKey,
      dedupeKey: offer.dedupeKey,
      status: acceptedStatus('sms'),
      sentAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: schema.channelMessages.id });
  if (!claimed) return 'already_sent';

  const to = await ports.resolvePhone(database, parentUserId);
  if (!to) {
    // The gate just said this parent has a live channel, so this is a contradiction
    // between two readers of the same table. Recorded on the claimed row rather than
    // thrown: leaving it queued forever would read as a text in flight.
    await database
      .update(schema.channelMessages)
      .set({ status: 'failed', errorCode: 'no_send_target' })
      .where(eq(schema.channelMessages.id, claimed.id));
    console.error(
      { familyId, parentUserId },
      'calendar alert: the gate allowed a parent with no sendable number',
    );
    return 'no_send_target';
  }

  let providerMessageId: string;
  let carried: 'sms' | 'imessage' = 'sms';
  let chatId: string | null = null;
  try {
    const sent = await sendResolvingNewChat(ports.transport, {
      to,
      body: withOptOut(message, verdict.optOut),
    });
    providerMessageId = sent.providerMessageId;
    if (sent.transport === 'imessage') {
      carried = 'imessage';
      chatId = sent.chatId ?? null;
    }
  } catch (err) {
    const code = readSendRefusal(err)?.code ?? 'unknown';
    await database
      .update(schema.channelMessages)
      .set(failedSendPatch(code))
      .where(eq(schema.channelMessages.id, claimed.id));
    console.error({ familyId, code }, 'calendar alert: the provider refused the text');
    return 'send_failed';
  }

  await database
    .update(schema.channelMessages)
    .set(
      carried === 'imessage'
        ? {
            providerMessageId,
            channel: 'imessage',
            providerChatId: chatId,
            status: acceptedStatus('imessage'),
          }
        : { providerMessageId },
    )
    .where(eq(schema.channelMessages.id, claimed.id));

  // The composed sentence. The opt-out line is not appended, so this is also the wire
  // body. The coach re-reads this row next turn (channel/thread.ts).
  await ports.threadMessage(database, { familyId, parentUserId, body: message });

  await database.insert(schema.auditLog).values({
    familyId,
    actor: 'system',
    actionTaken: 'calendar_alert_sent',
    targetTable: 'channel_messages',
    targetId: claimed.id,
    // Enums, flags and counts only. Not the title, not the location: an audit row a
    // support agent can read is a copy of the calendar in a table that is never redacted.
    after: {
      status: lead.change.status,
      allDay: lead.span.allDay,
      instances: offer.group.length,
      moved: lead.previous !== null,
      googleEventId: lead.change.eventId,
      ...calendarChangeAudit(lead),
    },
  });

  return 'sent';
}

function calendarChangeAudit(
  lead: Placed,
): { change: 'cancellation' | 'move' } | Record<string, never> {
  const change = calendarAlertChangeKind(lead.change.status, lead.previous !== null);
  return change === null ? {} : { change };
}

/**
 * The outcome reaches the instances it speaks for, and the memory reaches the next sweep.
 *
 * A held text keeps its ORIGINAL `pending_since` — the instant Hale first owed it, not
 * the instant it was refused again — because that is what makes the re-offer queue drain
 * in the order the news arrived instead of shuffling on every sweep.
 */
function settle(
  offer: Offer,
  outcome: CalendarAlertOutcome,
  writes: Map<string, SnapshotWrite>,
  now: Date,
): void {
  offer.group.forEach((member, index) => {
    member.write(index === 0 ? outcome : 'collapsed_into_series');
  });
  if (!HELD_OUTCOMES.has(outcome)) {
    for (const member of offer.group) remember(writes, member, null);
    return;
  }
  const since = offer.pendingSince ?? now;
  for (const member of offer.group) {
    remember(writes, member, {
      since,
      title: offer.heldTitle,
      location: offer.heldLocation,
      movedFrom: member.previous,
    });
  }
}

// ── One text per series ──────────────────────────────────────────────────────

/**
 * What a change about a series is NEWS of: the term as it now stands, or a session that
 * is off.
 *
 * The grouping key and the sentence both read this one function, which is what makes them
 * incapable of disagreeing. Group on the series alone and a batch of five moved instances
 * and one cancelled one collapses into "6 sessions now Tuesdays" — a sentence that tells
 * the parent the cancelled Tuesday is still on. Two kinds of news is two texts.
 */
type SeriesNews = 'live' | 'cancelled';

function seriesNews(change: CalendarChange): SeriesNews {
  return change.status === 'cancelled' ? 'cancelled' : 'live';
}

/**
 * The texts a batch of changes-still-ahead becomes: one per series-and-kind with two or
 * more instances in it, one per everything else.
 *
 * THE FORTNIGHT IS JUDGED ON THE GROUP, not on each instance, and that is the difference
 * between a sentence and a lie. Renaming a weekly class returns the whole year; the
 * sessions already behind are dropped one by one before this (they are not sessions
 * anybody is going to), but the ones ahead are all still true, and "2 sessions now
 * Tuesdays" — because only two of the six fall inside the next fourteen days — describes a
 * term that does not exist. So the LEAD decides whether the news is soon enough to
 * interrupt for, and the count is everything the batch said was coming.
 */
function offersOf(
  placed: readonly Placed[],
  integrationId: string,
  timeZone: string,
  now: Date,
  writes: Map<string, SnapshotWrite>,
  tooFarOff: CalendarAlertOutcome,
): Offer[] {
  const bySeriesNews = new Map<string, Placed[]>();
  const groups: Placed[][] = [];
  for (const one of placed) {
    const series = one.change.recurringEventId;
    if (series === undefined) {
      groups.push([one]);
      continue;
    }
    const key = `${seriesNews(one.change)}:${series}`;
    const existing = bySeriesNews.get(key);
    if (existing) existing.push(one);
    else {
      const started = [one];
      bySeriesNews.set(key, started);
      groups.push(started);
    }
  }
  const offers: Offer[] = [];
  for (const group of groups) {
    group.sort((a, b) => a.span.startMs - b.span.startMs);
    const lead = group[0];
    if (lead === undefined) continue;
    if (!withinAlertWindow(lead.change, lead.span, now)) {
      for (const member of group) {
        member.write(tooFarOff);
        remember(writes, member, null);
      }
      continue;
    }
    offers.push(offerOf(group, integrationId, timeZone, now));
  }
  return offers;
}

function offerOf(
  group: readonly Placed[],
  integrationId: string,
  timeZone: string,
  now: Date,
): Offer {
  const lead = group[0];
  if (lead === undefined) throw new Error('offerOf: an empty group');
  const series = lead.change.recurringEventId;
  const pendingSince = group.reduce<Date | null>(
    (oldest, member) =>
      member.pendingSince === null || (oldest !== null && oldest <= member.pendingSince)
        ? oldest
        : member.pendingSince,
    null,
  );
  if (series === undefined || group.length < SERIES_MIN_INSTANCES) {
    return {
      group,
      dedupeKey: calendarAlertDedupeKey(integrationId, lead.change.eventId, lead.change.updated),
      pendingSince,
      startMs: lead.span.startMs,
      templateKey: CALENDAR_ALERT_TEMPLATE_KEY,
      write: async () => renderCalendarAlert(lead.change, lead.span, timeZone, now, lead.previous),
      heldTitle: eventTitle(lead.change),
      heldLocation: vettedLocation(lead.change),
      ...offerCadence(group, now, timeZone),
    };
  }
  // The LATEST stamp in the group, so the same set of instances always reduces to the same
  // key — which is how a held series re-offered two sweeps later claims the key its hold
  // never spent, rather than minting a second one.
  const stamp = group
    .map((member) => member.change.updated)
    .reduce((latest, one) => (one > latest ? one : latest));
  return {
    group,
    dedupeKey: calendarSeriesAlertDedupeKey(integrationId, series, seriesNews(lead.change), stamp),
    pendingSince,
    startMs: lead.span.startMs,
    templateKey: CALENDAR_ALERT_TEMPLATE_KEY,
    write: async () => renderCalendarSeriesAlert(group, timeZone, now),
    heldTitle: seriesTitle(group),
    // Deliberately none: one sentence about six sessions cannot honestly carry the
    // location of one of them.
    heldLocation: null,
    ...offerCadence(group, now, timeZone),
  };
}

/** The soonest start this text is about — the event as it stands, or the start it
 * moved from — and whether that news is still this parent-day. */
function offerCadence(
  group: readonly Placed[],
  now: Date,
  timeZone: string,
): { worthlessAfter: Date | null; lane: CadenceLane } {
  let earliest: number | null = null;
  for (const member of group) {
    const starts = [member.span.startMs];
    if (member.previous !== null) starts.push(member.previous.startMs);
    for (const start of starts) {
      if (earliest === null || start < earliest) earliest = start;
    }
  }
  if (earliest === null) return { worthlessAfter: null, lane: 'candidate' };
  const worthlessAfter = new Date(earliest);
  return {
    worthlessAfter,
    lane: startsBeforeNextLocalMorning(worthlessAfter, now, timeZone) ? 'immediate' : 'candidate',
  };
}

// ── The memory ───────────────────────────────────────────────────────────────

type SnapshotRow = typeof schema.calendarEventSnapshots.$inferSelect;
/** A row the table's CHECK guarantees is complete: dated, placed in time, and named. */
type PendingSnapshot = SnapshotRow & { pendingSince: Date; startAt: Date; heldTitle: string };

interface SnapshotWrite {
  eventId: string;
  recurringEventId: string | null;
  startAt: Date;
  endAt: Date;
  allDay: boolean;
  transparency: 'opaque' | 'transparent' | null;
  updatedStamp: string;
  status: string;
  pendingSince: Date | null;
  heldTitle: string | null;
  heldLocation: string | null;
  heldMovedFromAt: Date | null;
  heldMovedFromAllDay: boolean | null;
}

export interface PriorStart {
  startMs: number;
  allDay: boolean;
}

function isPending(row: SnapshotRow): row is PendingSnapshot {
  // The three travel together or not at all — `calendar_event_snapshots_held_check`. The
  // narrowing is the database's guarantee restated in the type system, not a filter that
  // could quietly drop work.
  return row.pendingSince !== null && row.startAt !== null && row.heldTitle !== null;
}

/** What Hale last said about the events on this page, and every text it still owes on this
 * connection — in one round trip, because the second half has to be read even when the
 * page is empty. */
async function readSnapshots(
  database: Database,
  integrationId: string,
  changes: readonly CalendarChange[],
): Promise<SnapshotRow[]> {
  const onThisPage = [...new Set(changes.map((change) => change.eventId))];
  const owed = isNotNull(schema.calendarEventSnapshots.pendingSince);
  return database
    .select()
    .from(schema.calendarEventSnapshots)
    .where(
      and(
        eq(schema.calendarEventSnapshots.integrationId, integrationId),
        onThisPage.length === 0
          ? owed
          : or(owed, inArray(schema.calendarEventSnapshots.eventId, onThisPage)),
      ),
    );
}

/** One upsert for the whole sweep. Keyed by event, so a page that mentions an event twice
 * writes the last thing the sweep decided about it rather than conflicting with itself. */
async function writeSnapshots(
  database: Database,
  integrationId: string,
  writes: Map<string, SnapshotWrite>,
  now: Date,
): Promise<void> {
  if (writes.size === 0) return;
  await database
    .insert(schema.calendarEventSnapshots)
    .values([...writes.values()].map((write) => ({ integrationId, ...write, updatedAt: now })))
    .onConflictDoUpdate({
      target: [schema.calendarEventSnapshots.integrationId, schema.calendarEventSnapshots.eventId],
      set: {
        recurringEventId: sql`excluded.recurring_event_id`,
        startAt: sql`excluded.start_at`,
        endAt: sql`excluded.end_at`,
        allDay: sql`excluded.all_day`,
        transparency: sql`excluded.transparency`,
        updatedStamp: sql`excluded.updated_stamp`,
        status: sql`excluded.status`,
        pendingSince: sql`excluded.pending_since`,
        heldTitle: sql`excluded.held_title`,
        heldLocation: sql`excluded.held_location`,
        heldMovedFromAt: sql`excluded.held_moved_from_at`,
        heldMovedFromAllDay: sql`excluded.held_moved_from_all_day`,
        updatedAt: sql`excluded.updated_at`,
      },
    });
}

function remember(
  writes: Map<string, SnapshotWrite>,
  placed: { change: CalendarChange; span: EventSpan },
  hold: {
    since: Date;
    title: string;
    location: string | null;
    movedFrom: PriorStart | null;
  } | null,
): void {
  const movedFrom = hold?.movedFrom ?? null;
  writes.set(placed.change.eventId, {
    eventId: placed.change.eventId,
    recurringEventId: placed.change.recurringEventId ?? null,
    startAt: new Date(placed.span.startMs),
    endAt: new Date(placed.span.endMs),
    allDay: placed.span.allDay,
    transparency: placed.change.transparency ?? null,
    updatedStamp: placed.change.updated,
    status: placed.change.status,
    pendingSince: hold?.since ?? null,
    heldTitle: hold?.title ?? null,
    heldLocation: hold?.location ?? null,
    // The instant and its shape travel together or not at all, which the table's second
    // CHECK is the enforcement of.
    heldMovedFromAt: movedFrom === null ? null : new Date(movedFrom.startMs),
    heldMovedFromAllDay: movedFrom === null ? null : movedFrom.allDay,
  });
}

/**
 * Whether this sighting is a MOVE, and what it moved from.
 *
 * A cancellation never is: "the Friday class was cancelled" is the whole of the news, and
 * "(was Thursday)" on top of it is a second fact the parent did not ask about. Neither is
 * a first sighting, which is what makes the snapshot read load-bearing rather than
 * decorative — remove it and every changed event reads as new.
 */
function movedFrom(
  prior: SnapshotRow | undefined,
  change: CalendarChange,
  span: EventSpan,
): PriorStart | null {
  if (prior === undefined) return null;
  if (change.status === 'cancelled') return null;
  const told = lastTold(prior);
  if (told === null) return null;
  return told.startMs === span.startMs ? null : told;
}

/**
 * The start the parent actually HEARD, which is not always the last one Hale saw.
 *
 * While a text is owed, the row's own `start_at` is the HELD start — true of the calendar
 * and never said to anybody. So a second move arriving before the hold clears has to
 * reach past it to the start the held text was going to say it moved FROM, or the
 * parenthetical names a time the parent was never told. A hold that was not about a move
 * (a first sighting the cap or quiet hours refused) means they have heard nothing at all,
 * and the next sighting is a first sighting again.
 */
function lastTold(prior: SnapshotRow): PriorStart | null {
  if (prior.pendingSince !== null) {
    return prior.heldMovedFromAt === null || prior.heldMovedFromAllDay === null
      ? null
      : { startMs: prior.heldMovedFromAt.getTime(), allDay: prior.heldMovedFromAllDay };
  }
  return prior.startAt === null ? null : { startMs: prior.startAt.getTime(), allDay: prior.allDay };
}

/** A held text, rebuilt from the memory into the shape the renderer takes. Nothing is
 * fetched from Google: the syncToken moved on long ago, and re-reading would only find a
 * calendar that has since changed again. */
function revive(
  row: PendingSnapshot,
  timeZone: string,
  write: (outcome: CalendarAlertOutcome) => void,
): Placed {
  const startAt = row.startAt;
  const endAt = row.endAt ?? startAt;
  const point = (at: Date) =>
    row.allDay ? { date: dayKeyOf(at, timeZone) } : { dateTime: at.toISOString() };
  return {
    change: {
      eventId: row.eventId,
      recurringEventId: row.recurringEventId ?? undefined,
      updated: row.updatedStamp,
      status: row.status === 'cancelled' || row.status === 'tentative' ? row.status : 'confirmed',
      title: row.heldTitle,
      start: point(startAt),
      end: point(endAt),
      location: row.heldLocation ?? undefined,
      standing: null,
    },
    span: { startMs: startAt.getTime(), endMs: endAt.getTime(), allDay: row.allDay },
    // The prior's OWN shape, never this row's: an all-day start is a local midnight, and
    // read back under the current row's flag it renders as a clock of twelve that the
    // calendar never had.
    previous:
      row.heldMovedFromAt === null || row.heldMovedFromAllDay === null
        ? null
        : { startMs: row.heldMovedFromAt.getTime(), allDay: row.heldMovedFromAllDay },
    pendingSince: row.pendingSince,
    write,
  };
}

// ── When it is ───────────────────────────────────────────────────────────────

export interface EventSpan {
  startMs: number;
  /** When the event is over. An all-day `end.date` is EXCLUSIVE in Google's model, and a
   * one-day event that omits it ends 24h after its start. */
  endMs: number;
  allDay: boolean;
}

/** The instants this change is about, or null when Google sent neither a `dateTime` nor
 * a `date` nor an `originalStartTime` — the shape of a deleted SINGLE event on an
 * incremental page, and the only shape that cannot be placed. Resolved ONCE
 * per change and handed to the renderer, so the window decision and the sentence can
 * never disagree about which day this is. */
export function eventSpan(change: CalendarChange, timeZone: string): EventSpan | null {
  const allDay = change.start.date !== undefined;
  const startMs = instantOf(change.start, timeZone);
  if (startMs === null) return null;
  const endMs = instantOf(change.end, timeZone);
  return {
    startMs,
    endMs: endMs === null || endMs <= startMs ? startMs + (allDay ? 86_400_000 : 0) : endMs,
    allDay,
  };
}

function instantOf(point: { dateTime?: string; date?: string }, timeZone: string): number | null {
  if (point.dateTime !== undefined) {
    const ms = Date.parse(point.dateTime);
    return Number.isNaN(ms) ? null : ms;
  }
  return point.date === undefined ? null : dayStartInZone(point.date, timeZone);
}

/**
 * The instant a bare calendar DAY begins in the parent's zone.
 *
 * A Google all-day event carries `date: '2026-09-17'`, which is not an instant: it is the
 * day the parent typed. The web surfaces anchor such a value at UTC midnight so the day
 * round-trips on screen (`formatCalendarDate`), but both questions this module asks are
 * about the parent's wall clock, and UTC answers them a few hours early: at 9 p.m. in
 * Toronto, today's PA day is already yesterday in UTC and would be judged over.
 *
 * Resolved twice because the offset depends on the instant being resolved — the first
 * pass lands within an hour, the second is exact across a DST change.
 */
function dayStartInZone(day: string, timeZone: string): number | null {
  const utcMidnight = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(utcMidnight)) return null;
  const approx = utcMidnight - zoneOffsetMs(utcMidnight, timeZone);
  return utcMidnight - zoneOffsetMs(approx, timeZone);
}

/** How far `timeZone`'s wall clock runs from UTC at this instant. `hourCycle: 'h23'`
 * rather than `hour12: false`, which renders local midnight as hour 24 of the PREVIOUS
 * day under some ICU builds — a whole day of error at exactly the boundary this is for. */
function zoneOffsetMs(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instant));
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? '00';
  const wall = Date.parse(
    `${pick('year')}-${pick('month')}-${pick('day')}T${pick('hour')}:${pick('minute')}:${pick('second')}Z`,
  );
  return wall - instant;
}

/**
 * Whether this change is soon enough to interrupt for.
 *
 * An event already over is never worth a text. Beyond that the two directions differ: a
 * NEW or MOVED event is only interesting inside the fortnight a parent plans against,
 * while a CANCELLATION is interesting however far out it is — the thing the parent has
 * to know is that it is not happening, and that does not get less true in March.
 */
function withinAlertWindow(change: CalendarChange, span: EventSpan, now: Date): boolean {
  if (isOver(span, now)) return false;
  if (change.status === 'cancelled') return true;
  return span.startMs <= now.getTime() + CALENDAR_ALERT_WINDOW_DAYS * 86_400_000;
}

/** An event that already finished, which is never worth a text whatever else is true of
 * it. Judged per INSTANCE and before anything is grouped: renaming a weekly class returns
 * the whole year, and last Tuesday is not a session anybody is going to. */
function isOver(span: EventSpan, now: Date): boolean {
  return span.endMs <= now.getTime();
}

// ── The sentence ─────────────────────────────────────────────────────────────

/** The two clamps that keep the body inside TWO GSM-7 segments once the full opt-out
 * paragraph is appended. Nothing else in the message is variable-length, so these are
 * what make that arithmetic a fact rather than a hope; the property test in this
 * module's suite is the proof. */
const TITLE_MAX = 60;
const LOCATION_MAX = 40;
const UNTITLED = 'Untitled';
/** What a cancellation calls an event it has no name for. A tombstone carries no
 * `summary` at all, and the recurring master's title is not on the incremental page to
 * borrow — "Untitled was cancelled" reads as a bug in Hale rather than as news. */
const UNTITLED_CANCELLED = 'An event';
/** And what a SERIES with nothing named in it is called. "An event: 6 sessions" is a
 * disagreement inside one sentence. */
const UNTITLED_SERIES = 'A repeating event';

/**
 * The text, assembled from Google's fields and nothing else.
 *
 * Deterministic on purpose (rule #2): there is no prompt here and no model call. The
 * calendar already says what is happening; a composer would only give it a chance to say
 * something the calendar did not.
 */
export function renderCalendarAlert(
  change: CalendarChange,
  span: EventSpan,
  timeZone: string,
  now: Date,
  previous: PriorStart | null = null,
): string {
  const title = eventTitle(change);
  // One zone for everything, because an all-day span is already anchored at midnight in
  // it ({@link dayStartInZone}) — the day the parent typed IS the day this names.
  const day = asciiSpaces(formatDayHeading(new Date(span.startMs), timeZone, now));

  if (change.status === 'cancelled') {
    return endSentence(`${title} on ${day} was cancelled`);
  }
  if (previous !== null) return movedSentence(change, span, previous, title, day, timeZone, now);

  const when = span.allDay
    ? dayRange(span, day, timeZone, now)
    : `${day}, ${clockRange(span, timeZone, now)}`;
  return endSentence(`${title} is on your calendar for ${when}${placePhrase(change)}`);
}

/**
 * `Swim lessons moved to Thursday, Sep 17, 4:15-5:00 p.m. (was Wednesday, Sep 16).`
 *
 * The parenthetical is the whole point: an edit the parent made is a fact they already
 * know, and an edit the OTHER parent (or the gym) made is only legible as news if the
 * sentence says what changed. So when the DAY did not move the sentence must not be about
 * the day — "PA day moved to Friday, Sep 18 (was Friday, Sep 18)" names the one thing
 * that stayed the same, twice, and says nothing at all. Same-day edits say what actually
 * changed instead: the clock, or the loss or gain of one.
 *
 *   `Cartwheels Gym moved to 5:00-5:45 p.m. today (was 4:15).`
 *   `PA day moved to 9:00-10:00 a.m. on Friday, Sep 18 (was all day).`
 *   `PA day is now all day on Friday, Sep 18 (was 9:00 a.m.).`
 */
function movedSentence(
  change: CalendarChange,
  span: EventSpan,
  previous: PriorStart,
  title: string,
  day: string,
  timeZone: string,
  now: Date,
): string {
  const sameDay =
    dayKeyOf(new Date(span.startMs), timeZone) === dayKeyOf(new Date(previous.startMs), timeZone);
  if (sameDay) {
    const was = previousWhen(previous, span, timeZone);
    if (span.allDay) {
      // Never "today": "is now all day today" spends two words on the day it just said.
      return endSentence(
        `${title} is now all day on ${dayRange(span, day, timeZone, now)}${placePhrase(change)} (was ${was})`,
      );
    }
    const when =
      dayKeyOf(new Date(span.startMs), timeZone) === dayKeyOf(now, timeZone)
        ? 'today'
        : `on ${day}`;
    return endSentence(
      `${title} moved to ${clockRange(span, timeZone, now)} ${when}${placePhrase(change)} (was ${was})`,
    );
  }
  const when = span.allDay
    ? dayRange(span, day, timeZone, now)
    : `${day}, ${clockRange(span, timeZone, now)}`;
  const wasDay = asciiSpaces(formatDayHeading(new Date(previous.startMs), timeZone, now));
  return endSentence(`${title} moved to ${when}${placePhrase(change)} (was ${wasDay})`);
}

/**
 * What the parenthetical calls the start the parent was last told, on a day that did not
 * move: a clock, or the words for a start that never had one.
 *
 * An all-day start is a local midnight, so a clock is exactly what it must not be given —
 * "(was 12:00)" is a time the calendar never held. The a.m./p.m. is dropped only when the
 * new start is a clock too and says the same one: two of them in seven characters is how
 * a machine writes a time, not how a parent reads one.
 */
function previousWhen(previous: PriorStart, span: EventSpan, timeZone: string): string {
  if (previous.allDay) return 'all day';
  const was = clockParts(previous.startMs, timeZone);
  if (span.allDay) return `${was.clock} ${was.dayPeriod}`;
  const start = clockParts(span.startMs, timeZone);
  return was.dayPeriod === start.dayPeriod ? was.clock : `${was.clock} ${was.dayPeriod}`;
}

/**
 * `Swim lessons moved: 6 sessions now Tuesdays 5:00-5:45 p.m. starting Sep 22.`
 *
 * With `singleEvents=true` one edit to a weekly class is one change per instance, so the
 * only alternative to this sentence is six texts. The count is the instances still AHEAD in this
 * batch, because the ones already behind are not sessions anybody is going to.
 *
 * The weekday-and-clock shape is claimed only when every instance really does share one.
 * A series whose instances scatter says the first one instead — a pattern that is not
 * there is the one thing this sentence must not invent.
 */
function renderCalendarSeriesAlert(group: readonly Placed[], timeZone: string, now: Date): string {
  const lead = group[0];
  if (lead === undefined) throw new Error('renderCalendarSeriesAlert: an empty group');
  const title = seriesTitle(group);
  const count = group.length;
  const from = shortDate(lead.span.startMs, timeZone, now);

  // The group is homogeneous by construction — {@link seriesNews} is its key — so the
  // lead speaks for all of it.
  if (seriesNews(lead.change) === 'cancelled') {
    return endSentence(`${title}: ${count} sessions were cancelled from ${from}`);
  }

  const moved = group.some((member) => member.previous !== null);
  const pattern = seriesPattern(group, timeZone, now);
  if (pattern !== null) {
    return endSentence(
      moved
        ? `${title} moved: ${count} sessions now ${pattern} starting ${from}`
        : `${title}: ${count} sessions on your calendar, ${pattern} starting ${from}`,
    );
  }
  const day = asciiSpaces(formatDayHeading(new Date(lead.span.startMs), timeZone, now));
  const first = lead.span.allDay ? day : `${day}, ${clockRange(lead.span, timeZone, now)}`;
  return endSentence(
    moved
      ? `${title} moved: ${count} sessions, the first on ${first}`
      : `${title}: ${count} sessions on your calendar, the first on ${first}`,
  );
}

/** `Tuesdays 5:00-5:45 p.m.`, `Tuesdays` for an all-day series, or nothing when the
 * instances do not actually share a weekday and a clock. */
function seriesPattern(group: readonly Placed[], timeZone: string, now: Date): string | null {
  const lead = group[0];
  if (lead === undefined) return null;
  const weekday = weekdayIn(lead.span.startMs, timeZone);
  const clock = lead.span.allDay ? '' : clockRange(lead.span, timeZone, now);
  for (const member of group) {
    if (member.span.allDay !== lead.span.allDay) return null;
    if (weekdayIn(member.span.startMs, timeZone) !== weekday) return null;
    if (!lead.span.allDay && clockRange(member.span, timeZone, now) !== clock) return null;
  }
  return clock === '' ? `${weekday}s` : `${weekday}s ${clock}`;
}

/** What to call a series: the first instance in it that carries a usable name. A
 * cancelled instance carries none at all, so a cancelled series often falls through every
 * member to the generic — which is the honest answer, not a hole in the sentence. */
function seriesTitle(group: readonly Placed[]): string {
  for (const member of group) {
    const named = usableTitle(member.change);
    if (named !== null) return named;
  }
  return UNTITLED_SERIES;
}

function weekdayIn(ms: number, timeZone: string): string {
  return asciiSpaces(
    new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone }).format(new Date(ms)),
  );
}

/** `Sep 22`, or `Jan 5, 2027` once the date leaves this year — the same other-year rule
 * `formatDayHeading` applies, without the weekday the surrounding sentence already said. */
function shortDate(ms: number, timeZone: string, now: Date): string {
  const yearOf = (at: Date) => dayKeyOf(at, timeZone).slice(0, 4);
  return asciiSpaces(
    new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      year: yearOf(new Date(ms)) === yearOf(now) ? undefined : 'numeric',
      timeZone,
    }).format(new Date(ms)),
  );
}

/**
 * `Monday, Sep 21`, or `Monday, Sep 21 to Friday, Sep 25` for a camp that runs a week.
 *
 * Google's all-day `end.date` is EXCLUSIVE, so the last day the parent is actually out is
 * the one the final millisecond falls in. A millisecond rather than a day of arithmetic:
 * subtracting 24h lands an hour off across a DST change and can name the wrong day.
 */
function dayRange(span: EventSpan, startDay: string, timeZone: string, now: Date): string {
  const lastDay = asciiSpaces(formatDayHeading(new Date(span.endMs - 1), timeZone, now));
  return lastDay === startDay ? startDay : `${startDay} to ${lastDay}`;
}

/**
 * `4:15-5:00 p.m.`, `11:30 a.m.-1:00 p.m.`, or — once the event crosses midnight — the
 * second day spelled out, because "10:00 p.m.-7:00 a.m." on its own reads as a typo.
 *
 * An event ending AT midnight is not one of those: it belongs to the day it started, and
 * "10:00 p.m. to Saturday, Sep 19, 12:00 a.m." names a day the parent is not out for.
 *
 * The start's `a.m.`/`p.m.` is dropped when it matches the end's: two of them in seven
 * characters of clock is how a machine writes a time, not how a parent reads one.
 */
function clockRange(span: EventSpan, timeZone: string, now: Date): string {
  const start = clockParts(span.startMs, timeZone);
  // Google permits a timed event to carry no `end`, and {@link eventSpan} collapses such a
  // span onto its start. "11:00-11:00 a.m." is a typo where the start alone is the one
  // fact there is.
  if (span.endMs === span.startMs) return `${start.clock} ${start.dayPeriod}`;
  const end = clockParts(span.endMs, timeZone);
  const endDay = asciiSpaces(formatDayHeading(new Date(span.endMs), timeZone, now));
  const startDay = asciiSpaces(formatDayHeading(new Date(span.startMs), timeZone, now));
  if (endDay !== startDay && !endsAtDayStart(span, timeZone)) {
    return `${start.clock} ${start.dayPeriod} to ${endDay}, ${end.clock} ${end.dayPeriod}`;
  }
  const head =
    start.dayPeriod === end.dayPeriod ? start.clock : `${start.clock} ${start.dayPeriod}`;
  return `${head}-${end.clock} ${end.dayPeriod}`;
}

/** Whether the event ends on the stroke of a local day — the one way an end can fall on
 * the next date without the event running into it. */
function endsAtDayStart(span: EventSpan, timeZone: string): boolean {
  return dayStartInZone(dayKeyOf(new Date(span.endMs), timeZone), timeZone) === span.endMs;
}

function clockParts(ms: number, timeZone: string): { clock: string; dayPeriod: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
  }).formatToParts(new Date(ms));
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? '';
  return {
    clock: asciiSpaces(`${pick('hour')}:${pick('minute')}`),
    dayPeriod: asciiSpaces(pick('dayPeriod')),
  };
}

/**
 * ` at Stouffville Leisure Centre`, or nothing.
 *
 * A calendar `location` is a free-text field, and the two things parents actually put in
 * it that must never be read aloud are a joining link with an address in it and a pasted
 * block of directions. Any '@' drops the whole phrase rather than being scrubbed out of
 * it — a mailbox in a text is a mailbox anyone holding the phone can write to — and a
 * long one is dropped rather than truncated, because half a street address helps nobody.
 */
function placePhrase(change: CalendarChange): string {
  const place = vettedLocation(change);
  return place === null ? '' : ` at ${place}`;
}

/** The location the sentence is willing to say, and so the only form of it the memory is
 * allowed to keep. */
function vettedLocation(change: CalendarChange): string | null {
  if (change.location === undefined) return null;
  const place = gsm7(change.location);
  if (place === '' || place.length > LOCATION_MAX || place.includes('@')) return null;
  return place;
}

/** `7 a.m.` and `Sep 17` both already end a sentence; a second full stop reads as a typo. */
function endSentence(text: string): string {
  return text.endsWith('.') ? text : `${text}.`;
}

/**
 * Text the PARENT wrote, made safe to put on a wire Hale is billed for: folded where
 * there is an obvious ASCII equivalent ({@link asciiCopy}), dropped where there is not,
 * whitespace collapsed so a pasted title cannot open a second line under Hale's name.
 *
 * The strict printable-basic test, not `isGsm7`: the basic alphabet contains LF and CR
 * and the extension table costs two septets, so neither belongs in a string whose length
 * is being budgeted one septet per character.
 */
function gsm7(text: string): string {
  let out = '';
  for (const char of asciiCopy(text)) {
    if (isPrintableGsm7Basic(char)) out += char;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * What to call the event, once the parent's own words have been made safe to send.
 *
 * The '@' rule is the location's, for the location's reason: parents write the person
 * they owe a reply to into a title ("Email coach@gym.ca re Leo"), and a mailbox in a text
 * is a mailbox anyone holding the phone can write to (rule #1). Dropped whole rather than
 * scrubbed — a title with the address cut out of it is a sentence with a hole in it.
 */
function eventTitle(change: CalendarChange): string {
  return usableTitle(change) ?? (change.status === 'cancelled' ? UNTITLED_CANCELLED : UNTITLED);
}

/** The event's own name, or nothing when it has none Hale may say. */
function usableTitle(change: CalendarChange): string | null {
  const text = gsm7(change.title ?? '');
  if (text.includes('@')) return null;
  return clampTitle(text) || null;
}

/** Cut to the budget with an explicit ellipsis, so a parent can see that the calendar
 * said more than the text does. */
function clampTitle(text: string): string {
  if (text.length <= TITLE_MAX) return text;
  return `${text.slice(0, TITLE_MAX - 3).trimEnd()}...`;
}
