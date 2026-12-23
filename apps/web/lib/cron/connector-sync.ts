import type { AgentClient } from '@hale/agent';
import type { Database } from '@hale/db';
import { schema } from '@hale/db';
import type { IngestedEventPayload } from '@hale/tools-contracts';
import { ageInMonths } from '@hale/types';
import { eq } from 'drizzle-orm';
import type PgBoss from 'pg-boss';
import { productionActivityFamilyReader } from '~/lib/channel/activity/reader';
import { laneEnabled } from '~/lib/channel/lanes';
import {
  narrateHouseholdMailbox,
  rememberAndNarrateCalendar,
  rememberHouseholdCalendar,
} from '~/lib/channel/linq/household-calendar';
import { assertProactiveSendAllowed, buildOutboundGatePorts } from '~/lib/channel/outbound-gate';
import { createOutboundTransport } from '~/lib/channel/outbound-transport';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { threadProactiveMessage } from '~/lib/channel/thread';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import {
  type CalendarAlertCounts,
  type CalendarAlertPorts,
  alertParentForCalendarChanges,
  emptyCalendarAlertCounts,
} from '~/lib/integrations/calendar-alert';
import {
  type CalendarMirrorCounts,
  type CalendarMirrorKidJudge,
  emptyCalendarMirrorCounts,
  reconcileCalendarMirrors,
} from '~/lib/integrations/calendar-mirror';
import {
  type BookingCounts,
  type EmailAlertCounts,
  type EmailAlertPorts,
  alertParentForGmailSweep,
  emptyBookingCounts,
  emptyEmailAlertCounts,
  gmailAlertSweepInput,
  recordThrownSweepOutcomes,
} from '~/lib/integrations/email-alert';
import { composeAppointmentJudgment } from '~/lib/integrations/email-alert-appointment';
import { composeEmailAlertNotice } from '~/lib/integrations/email-alert-notice';
import {
  type EventNotesReader,
  boundEventNotesReader,
  createEventNotesReader,
} from '~/lib/integrations/event-notes';
import { type GoingCounts, emptyGoingCounts } from '~/lib/integrations/going';
import { refreshAccessToken } from '~/lib/integrations/google-oauth';
import {
  createKatAlertClient,
  katAlertRouteEnv,
  katEmailAlertClient,
} from '~/lib/integrations/kat-alert-model';
import { connectorItemScope } from '~/lib/integrations/kid-relevance/judge';
import { gmailScreenInput, readGmailScreen } from '~/lib/integrations/kid-relevance/screen-mail';
import {
  type ActiveConnectorConnection,
  type SweepableConnectorConnection,
  getSweepableConnectorConnection,
  listActiveConnectorConnections,
  markConnectionError,
  saveConnectionCursor,
  saveConnectionTokensById,
} from '~/lib/integrations/store';
import {
  type CalendarAlertBatch,
  type CalendarMirrorBatch,
  type GmailAlertBatch,
  type GoogleFetch,
  type SyncConnectionResult,
  type SyncDeps,
  readGmailAlertEnvelope,
  syncConnection,
} from '~/lib/integrations/sync';
import { withConnectorDbLock } from '~/lib/integrations/sync-lock';
import { decryptTokens } from '~/lib/integrations/token-vault';
import { budgetedAnthropic, modelConfigured } from '~/lib/pipeline/client';
import {
  type FamilyChildRef,
  classifyChildEventEmail,
  fetchGmailMessageBody,
  loadCorrelationCandidates,
} from '~/lib/sentinel';
import {
  type TravelDetectCounts,
  type TravelDetectPorts,
  detectTravelBookingsForSweep,
  emptyTravelDetectCounts,
} from '~/lib/travel/detect';
import { extractTravelBooking } from '~/lib/travel/extract';
import { HOT_QUEUE_EXPIRE_SECONDS } from './drain';

/**
 * The connector poll sweep: fetch every active gcal/gmail/gdrive connection and
 * sync it (see lib/integrations/sync.ts). Read-only; each item becomes a redacted
 * events.ingested job HELD for approval downstream (rule #4).
 *
 * All I/O is injected so the loop is testable without a live DB/queue/Google. The
 * route builds the real deps via `connectorSyncDeps`.
 */

/** The real Google REST fetch: a bearer GET, normalized to the injectable shape. */
export const googleGetFetch: GoogleFetch = async (url, accessToken) => {
  const res = await fetch(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${accessToken}` },
  });
  return { ok: res.ok, status: res.status, json: () => res.json() };
};

/** SyncDeps minus childNames — the per-connection redaction list is supplied by
 * the loop from the connection's family. */
type BaseSyncDeps = Omit<SyncDeps, 'childNames'>;

export interface RunConnectorSyncDeps {
  listConnections: () => Promise<SweepableConnectorConnection[]>;
  /** Decrypt one row's token blob — called INSIDE the per-connection isolation so
   * a corrupted blob errs that row only. Injectable for tests. */
  decryptTokens: (enc: string) => ActiveConnectorConnection['tokens'];
  loadChildNames: (familyId: string) => Promise<string[]>;
  buildDeps: () => BaseSyncDeps;
  syncOne: (
    connection: ActiveConnectorConnection,
    deps: BaseSyncDeps,
    childNames: readonly string[],
  ) => Promise<SyncConnectionResult>;
}

export interface ConnectorSyncSummary {
  connections: number;
  /** One count per named email-alert outcome (rule #11). Every envelope the sweep looked
   * at lands in exactly one bucket, including the ones it declined to look at — a sweep
   * that alerted nobody has to be able to say WHY, and "dark" reads very differently from
   * "not_parenting". */
  emailAlerts: EmailAlertCounts;
  /** One count per named BOOKING outcome, for the envelopes that reached the booking
   * decision at all (rule #11). Its own tally and not a widening of the one above,
   * because an envelope has two independent answers: whether a text went, and whether a
   * place the family now holds was written down. `booked_dark` is this flag's off state -
   * never `dark`, which is F14's. */
  bookings: BookingCounts;
  /** One count per named GOING outcome (rule #11) - the third axis. Its own tally, because
   * an envelope has three independent answers: whether a text went, whether a place the
   * family now holds was written down, and whether a number about OTHER households was
   * spoken. `below_floor` will be the answer ten thousand times, and that is exactly why
   * it is a counter rather than a column on the audit row. */
  going: GoingCounts;
  /** The same, for the calendar. Its own tally rather than a shared one: the two
   * connectors fail in different ways, and a sweep where every calendar change is
   * `outside_window` reads nothing like one where every email is `not_parenting`. */
  calendarAlerts: CalendarAlertCounts;
  /** Calendar items no sweep could key, because Google sent them with no `id`. They have
   * no alert outcome to count — they never reached the alert path — so without this line
   * a page of un-keyable items reads as a quiet week (rule #11). */
  calendarDroppedNoId: number;
  /** One count per named travel-detect outcome (rule #11). Its own tally, and the surface
   * the founder reads Decision #1's miss rate off week to week: `no_child_evidence`
   * beside `trip_written` is the precision trade, counted once per email rather than
   * re-counted hourly by a send sweep. `dark` is this feature's own flag, never F14's. */
  travelDetections: TravelDetectCounts;
}

/**
 * Sync every active connector connection. A per-connection failure is isolated —
 * it never aborts the sweep — so one revoked/broken connection can't starve the
 * rest. syncConnection already marks its own row errored on failure; the guard
 * here is a belt-and-suspenders against an unexpected throw in child-name loading.
 */
export async function runConnectorSync(deps: RunConnectorSyncDeps): Promise<ConnectorSyncSummary> {
  const connections = await deps.listConnections();
  const base = deps.buildDeps();
  const childNamesByFamily = new Map<string, string[]>();
  const emailAlerts = emptyEmailAlertCounts();
  const bookings = emptyBookingCounts();
  const going = emptyGoingCounts();
  const calendarAlerts = emptyCalendarAlertCounts();
  const travelDetections = emptyTravelDetectCounts();
  let calendarDroppedNoId = 0;

  for (const connection of connections) {
    try {
      let tokens: ActiveConnectorConnection['tokens'];
      try {
        tokens = deps.decryptTokens(connection.enc);
      } catch {
        // A tampered / key-rotation-leftover blob: err THIS row (so it stops
        // being swept as healthy) and move on — never reject the work-list. It
        // carries its OWN code: no Google call was ever made, so it must not read
        // like a request Hale can retry its way out of (rule #11).
        console.error(
          { integrationId: connection.id, provider: connection.provider, code: 'decrypt_failed' },
          'connector sync: stored token blob unreadable',
        );
        await base.markError(connection.id, 'decrypt_failed').catch(() => {});
        continue;
      }
      let childNames = childNamesByFamily.get(connection.familyId);
      if (!childNames) {
        childNames = await deps.loadChildNames(connection.familyId);
        childNamesByFamily.set(connection.familyId, childNames);
      }
      const result = await deps.syncOne({ ...connection, tokens }, base, childNames);
      for (const outcome of result.emailAlerts) {
        emailAlerts[outcome.alert] += 1;
        // Only the envelopes that actually reached the decision. A null is "the alert
        // never got that far", which is already counted by name on the line above.
        if (outcome.booking !== null) bookings[outcome.booking] += 1;
        // ...and the same rule on the third axis: a null never reached the going decision
        // at all, which the two lines above have already named.
        if (outcome.going !== null) going[outcome.going] += 1;
      }
      for (const outcome of result.calendarAlerts) calendarAlerts[outcome] += 1;
      for (const outcome of result.travelDetections) travelDetections[outcome] += 1;
      calendarDroppedNoId += result.calendarDroppedNoId;
    } catch {
      // Isolate: a failure here must not stop the remaining connections.
    }
  }
  return {
    connections: connections.length,
    emailAlerts,
    bookings,
    going,
    calendarAlerts,
    calendarDroppedNoId,
    travelDetections,
  };
}

/** Wire the real DB + queue into the sync deps. `kidJudge` is the test's scripted
 * client. Production omits it and uses the live client only when a key is set. */
export function connectorSyncDeps(
  database: Database,
  queue: PgBoss,
  kidJudge?: AgentClient,
): RunConnectorSyncDeps {
  const enqueue = async (event: IngestedEventPayload): Promise<void> => {
    await queue.send('events.ingested', event, { expireInSeconds: HOT_QUEUE_EXPIRE_SECONDS });
  };
  // One bounded notes reader per sweep: per-read timeout + sweep-wide read/time budget.
  const readNotes = boundEventNotesReader(createEventNotesReader(eventNotesClient));
  // One kid-judge deadline per sweep, measured from the same start as the notes budget.
  const kidJudgeDeadline = new Date(Date.now() + KID_JUDGE_SWEEP_BUDGET_MS);
  const base: BaseSyncDeps = {
    googleFetch: googleGetFetch,
    enqueue,
    saveCursor: (id, meta) => saveConnectionCursor(database, id, meta),
    markError: (id, code) => markConnectionError(database, id, code),
    refreshTokens: (refreshToken) => refreshAccessToken(refreshToken),
    saveTokens: (id, tokens) => saveConnectionTokensById(database, id, tokens),
    alertGmailEnvelopes: (batch) => alertGmailSweep(database, batch),
    alertCalendarChanges: (batch) => alertCalendarSweep(database, batch, kidJudge),
    detectTravelBookings: (batch) => detectTravelSweep(database, batch),
    mirrorCalendarWindow: (batch) =>
      mirrorCalendarWindow(database, batch, readNotes, kidJudgeDeadline),
    loadCursor: async (id) => {
      const row = await getSweepableConnectorConnection(database, id);
      return row?.providerMetadata ?? null;
    },
    withSyncLock: (id, task) => withConnectorDbLock(database, id, task),
  };
  return {
    listConnections: () => listActiveConnectorConnections(database),
    decryptTokens,
    loadChildNames: (familyId) => loadFamilyChildNames(database, familyId),
    buildDeps: () => base,
    syncOne: (connection, deps, childNames) => syncConnection(connection, { ...deps, childNames }),
  };
}

/** The sweep's half of the email alert: one connection's Gmail envelopes, the real
 * sentinel, and the real outbound chokepoint. Everything below this line is
 * production-only I/O, which is why the alert module itself takes ports. */
async function alertGmailSweep(database: Database, batch: GmailAlertBatch) {
  const input = gmailAlertSweepInput(batch, new Date());
  let result: Awaited<ReturnType<typeof alertParentForGmailSweep>>;
  try {
    result = await alertParentForGmailSweep(
      database,
      input,
      emailAlertPorts(database, batch.connection.familyId, batch.accessToken, batch.connection.id),
    );
  } catch (err) {
    await recordThrownSweepOutcomes(database, input);
    throw err;
  }
  if (batch.pass !== 'backfill' && batch.connection.userId) {
    try {
      await narrateHouseholdMailbox(database, {
        familyId: batch.connection.familyId,
        userId: batch.connection.userId,
        envelopes: batch.envelopes.map((envelope) => ({
          messageId: envelope.messageId,
          subject: envelope.subject,
        })),
        seeding: batch.seeding,
        now: new Date(),
      });
    } catch (err) {
      console.warn(
        { reason: err instanceof Error ? err.name : 'unknown' },
        'household mailbox: narrate failed',
      );
    }
  }
  return result;
}

/**
 * The sweep's half of the travel detection: one connection's Gmail envelopes, the real
 * skill-backed extractor, and the real Gmail body reader bound to this run's token.
 *
 * NO outbound chokepoint here and no transport at all — this pass writes a row and two
 * kinds of audit line, and the text about it is a different sweep an hour or a week later.
 */
function detectTravelSweep(database: Database, batch: GmailAlertBatch) {
  return detectTravelBookingsForSweep(
    database,
    {
      familyId: batch.connection.familyId,
      parentUserId: batch.connection.userId,
      integrationId: batch.connection.id,
      seeding: batch.seeding,
      envelopes: batch.envelopes,
      now: new Date(),
    },
    travelDetectPorts(database, batch.connection.familyId, batch.accessToken, batch.connection.id),
  );
}

/** The real ports. The children's names are read ONCE per connection rather than once per
 * envelope, the `emailAlertPorts` discipline. */
function travelDetectPorts(
  database: Database,
  familyId: string,
  accessToken: string,
  integrationId: string,
): TravelDetectPorts {
  const reader = productionActivityFamilyReader();
  return {
    fetchBody: (messageId) => fetchGmailMessageBody(messageId, accessToken, googleGetFetch),
    extract: (input) => extractTravelBooking(input, katEmailAlertClient()),
    // FIRST NAMES ONLY, and only the children's — the whole family context this lane's
    // one model call is handed.
    childFirstNames: async () => {
      const rows = await database
        .select({ name: schema.children.name })
        .from(schema.children)
        .where(eq(schema.children.familyId, familyId));
      return rows.flatMap((row) => {
        const name = row.name?.trim() ?? '';
        return name.length > 0 ? [name] : [];
      });
    },
    // WIDER than the list above, and deliberately: the parse-boundary refusal asks whether
    // the model wrote a member of this household into the city column, and there is no
    // member — child or parent — whose name belongs there.
    householdNames: () => reader.householdNames(database, familyId),
    timeZone: (parentUserId) => buildOutboundGatePorts(database).parentTimeZone(parentUserId),
    // detect.ts already holds the plain body. gmailScreenInput is the only builder of
    // the text the judge reads. The sweep reaches that same function through readGmailScreen.
    screenFamily: (envelope, body) => {
      const screen = gmailScreenInput(body, envelope.from);
      return judgeGmailScreen(database, {
        familyId,
        integrationId,
        messageId: envelope.messageId,
        from: screen.sender ?? '',
        title: screen.title,
      });
    },
  };
}

/**
 * The sweep's half of the reminder mirror. The connecting parent's timezone places
 * an all-day occasion on their local midnight. No user means nobody to remind, no
 * timezone means no local midnight to place anything on, and the lane switch off means
 * nothing may be mirrored: each absence is logged and the window is held, so mirrors
 * already written stay in place (rule #11).
 *
 * VIL-548: every candidate goes through the kid judge before it is written. With no model
 * key the judge runs on stored verdicts only (a parent's "that's mine" and verdicts already
 * judged for the same input); that absence is logged here and each item it leaves unjudged
 * is counted as `unjudgedNoJudge`.
 */
async function mirrorCalendarWindow(
  database: Database,
  batch: CalendarMirrorBatch,
  readNotes: EventNotesReader,
  kidJudgeDeadline: Date,
): Promise<CalendarMirrorCounts> {
  if (!laneEnabled('parent_calendar_mirror')) {
    console.info(
      { integrationId: batch.connection.id },
      'calendar mirror: parent_calendar_mirror lane off, skipped',
    );
    return emptyCalendarMirrorCounts('lane_off');
  }
  const userId = batch.connection.userId;
  if (!userId) {
    console.info(
      { integrationId: batch.connection.id },
      'calendar mirror: no parent user, skipped',
    );
    return emptyCalendarMirrorCounts('no_parent_user');
  }
  const [parent] = await database
    .select({ timezone: schema.users.timezone })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  const timeZone = parent?.timezone;
  if (!timeZone) {
    console.info(
      { integrationId: batch.connection.id },
      'calendar mirror: no timezone for the family, skipped',
    );
    return emptyCalendarMirrorCounts('no_timezone');
  }
  let kidJudge: CalendarMirrorKidJudge;
  if (modelConfigured()) {
    kidJudge = {
      mode: 'model',
      client: kidJudgeClient(),
      deadline: kidJudgeDeadline,
      jevScreen: true,
    };
  } else {
    console.info(
      { integrationId: batch.connection.id },
      'calendar mirror: no kid judge client, stored verdicts only',
    );
    kidJudge = { mode: 'stored_only', jevScreen: true };
  }
  return reconcileCalendarMirrors(database, {
    familyId: batch.connection.familyId,
    userId,
    integrationId: batch.connection.id,
    items: batch.items,
    timeZone,
    now: batch.now,
    trustWindow: batch.trustWindow,
    readNotes,
    kidJudge,
  });
}

/**
 * VIL-548 · the kid judge's wire budget: the notes reader's, for the same reason. No SDK
 * retry (the judge's own one retry, without thinking, is the retry) and a short timeout, so
 * one started judge call is at most two asks of 20s.
 */
const KID_JUDGE_CLIENT_OPTIONS = { timeout: 20_000, maxRetries: 0 } as const;
/**
 * Past this much sweep time no new kid-judge call starts; the rest come back
 * `judge_deferred` (counted `unjudged`) and are judged next sweep. An infrastructure bound,
 * not a send cadence. The judge checks it only before starting a call, so the worst case is
 * 90s + one in-flight call (2 asks x 20s) = 130s. The notes reads after it share the same
 * sweep start (90s + 20s), so no model call starts after 90s and the last ends by 130s,
 * leaving ~170s of the connector-sync route's maxDuration 300 for Google and DB I/O.
 */
export const KID_JUDGE_SWEEP_BUDGET_MS = 90_000;
let kidJudgeAnthropic: AgentClient | undefined;
/** Lazy: built only once a key is known to be set (budgetedAnthropic throws without one). */
function calendarKidJudge(injected?: AgentClient):
  | {
      kidJudge: { client: AgentClient; deadline: Date; jevScreen: true };
    }
  | Record<string, never> {
  const client = injected ?? (modelConfigured() ? kidJudgeClient() : undefined);
  if (!client) return {};
  return {
    kidJudge: {
      client,
      deadline: new Date(Date.now() + KID_JUDGE_SWEEP_BUDGET_MS),
      jevScreen: true,
    },
  };
}

function kidJudgeClient(): AgentClient {
  // Pin Gemini 4 on GCP and refuse Bedrock failover so the email and calendar
  // kid judge cannot leave GCP.
  kidJudgeAnthropic ??= budgetedAnthropic(KID_JUDGE_CLIENT_OPTIONS, {
    stage: 'classify_event',
    env: katAlertRouteEnv(),
    failover: false,
  });
  return kidJudgeAnthropic;
}

/** The family judge for one Gmail message. `title` is the capped plain-text body. */
function judgeGmailScreen(
  database: Database,
  input: {
    familyId: string;
    integrationId: string;
    messageId: string;
    from: string;
    title: string;
  },
): ReturnType<typeof connectorItemScope> {
  return scopeOrHold(database, {
    familyId: input.familyId,
    integrationId: input.integrationId,
    source: 'gmail',
    itemKey: input.messageId,
    title: input.title,
    sender: input.from,
    now: new Date(),
    deadline: new Date(Date.now() + 20_000),
  });
}

/** No key is not a keyword fallback. The item stays unjudged and the next sweep asks. */
function scopeOrHold(
  database: Database,
  item: Parameters<typeof connectorItemScope>[1],
): ReturnType<typeof connectorItemScope> {
  if (!modelConfigured()) {
    console.info(
      { familyId: item.familyId, source: item.source },
      'connector scope: no kid judge, not surfaced',
    );
    return Promise.resolve('held');
  }
  return connectorItemScope(database, item, kidJudgeClient(), { jevScreen: true });
}

/** No SDK retry and a short wire timeout: the per-hash failure cap is the retry policy. */
const EVENT_NOTES_CLIENT_OPTIONS = { timeout: 20_000, maxRetries: 0 } as const;
let eventNotesAnthropic: AgentClient | undefined;
/** VIL-468. Lazy, so a missing key is a null reading, never a thrown sync. */
function eventNotesClient(): AgentClient {
  eventNotesAnthropic ??= createKatAlertClient(EVENT_NOTES_CLIENT_OPTIONS, {
    stage: 'classify_event',
    taskClass: 'background_classify_extract',
  });
  return eventNotesAnthropic;
}

/** Deps for the connect-time backfill kick. The cursor write merges onto the row
 * so a historyId stored during the kick is kept. */
export function kickGmailBackfillDeps(
  database: Database,
): Pick<SyncDeps, 'googleFetch' | 'alertGmailEnvelopes' | 'saveCursor'> {
  return {
    googleFetch: googleGetFetch,
    alertGmailEnvelopes: (batch) => alertGmailSweep(database, batch),
    saveCursor: async (id, meta) => {
      const [row] = await database
        .select({ providerMetadata: schema.integrations.providerMetadata })
        .from(schema.integrations)
        .where(eq(schema.integrations.id, id))
        .limit(1);
      const current =
        row?.providerMetadata && typeof row.providerMetadata === 'object'
          ? row.providerMetadata
          : {};
      await saveConnectionCursor(database, id, { ...current, ...meta });
    },
  };
}

/** The sweep's half of the calendar alert: one connection's raw changes, the real
 * outbound chokepoint, no classifier (the calendar is the parent's own). */
async function alertCalendarSweep(
  database: Database,
  batch: CalendarAlertBatch,
  kidJudge?: AgentClient,
) {
  const outcomes = await alertParentForCalendarChanges(
    database,
    {
      familyId: batch.connection.familyId,
      parentUserId: batch.connection.userId,
      integrationId: batch.connection.id,
      seeding: batch.seeding,
      changes: batch.changes,
      now: new Date(),
    },
    proactiveSendPorts(database),
  );
  try {
    const household = {
      integrationId: batch.connection.id,
      familyId: batch.connection.familyId,
      userId: batch.connection.userId,
      changes: batch.changes,
      seeding: batch.seeding,
      now: new Date(),
      ...calendarKidJudge(kidJudge),
    };
    if (laneEnabled('calendar_alert')) {
      await rememberAndNarrateCalendar(database, household);
    } else {
      // The group notice is a calendar alert too, so the lane holds it: the changes are
      // remembered and stay unannounced until the lane is back on (rule #11).
      await rememberHouseholdCalendar(database, household);
      console.info(
        { integrationId: batch.connection.id, groupNotice: 'lane_off' },
        'household calendar: calendar_alert lane off, notice skipped',
      );
    }
  } catch (err) {
    console.warn(
      { reason: err instanceof Error ? err.name : 'unknown' },
      'household calendar: narrate failed',
    );
  }
  return outcomes;
}

/**
 * Everything a connector alert needs to ask permission and speak — the chokepoint, the
 * number, the wire, the thread and the clock.
 *
 * ONE copy, spread into the email alert's ports below. Two literals would be two places
 * a `gate:` line could drift, and the failure that drift produces is silent: an alert
 * class wired to something that is not `assertProactiveSendAllowed` still sends.
 */
function proactiveSendPorts(database: Database): CalendarAlertPorts {
  return {
    gate: (request) => assertProactiveSendAllowed(request, buildOutboundGatePorts(database)),
    resolvePhone: resolveSendablePhone,
    transport: createOutboundTransport(),
    threadMessage: threadProactiveMessage,
    // The SAME reader the gate judges quiet hours with, so the hour in the text and the
    // hour the gate refused at can never disagree.
    timeZone: (parentUserId) => buildOutboundGatePorts(database).parentTimeZone(parentUserId),
  };
}

/** The real ports. The family's children and known occasions are read ONCE per
 * connection rather than once per message: ten messages would otherwise be twenty
 * queries answering the same two questions. */
export function emailAlertPorts(
  database: Database,
  familyId: string,
  accessToken: string,
  integrationId?: string,
): EmailAlertPorts {
  let context:
    | {
        children: FamilyChildRef[];
        candidates: Awaited<ReturnType<typeof loadCorrelationCandidates>>;
      }
    | undefined;
  // The RESULT is cached, never the promise: a cached rejection would turn one bad read
  // into `classifier_failed` for all ten of this sweep's messages. The loop below is
  // sequential, so there is no second caller to race the first.
  const loadContext = async () => {
    if (context === undefined) {
      const [children, candidates] = await Promise.all([
        loadFamilyChildRefs(database, familyId),
        loadCorrelationCandidates(database, familyId),
      ]);
      context = { children, candidates };
    }
    return context;
  };

  return {
    ...proactiveSendPorts(database),
    classify: async (envelope, familyTimezone, options) => {
      const { children, candidates } = await loadContext();
      return classifyChildEventEmail(envelope, {
        client: katEmailAlertClient(),
        children,
        fetchBody: (messageId) => fetchGmailMessageBody(messageId, accessToken, googleGetFetch),
        familyTimezone,
        correlationCandidates: candidates,
        screenedFamily: options?.screenedFamily === true,
      });
    },
    familyChildren: async () => (await loadContext()).children,
    parentLanguage: (parentUserId, _now) =>
      readParentLanguage(database, { familyId, parentUserId }),
    readAlertBody: (messageId) => fetchGmailMessageBody(messageId, accessToken, googleGetFetch),
    writeNotice: (facts, family, body) =>
      composeEmailAlertNotice(katEmailAlertClient(), facts, family, body),
    judgeAppointment: (facts, family) =>
      composeAppointmentJudgment(katEmailAlertClient(), facts, family, facts.email.kind),
    rereadEnvelope: (messageId) => readGmailAlertEnvelope(googleGetFetch, accessToken, messageId),
    screenFamily: async (envelope) => {
      if (!integrationId) {
        console.info({ familyId }, 'email alert: no connection, not surfaced');
        return 'held';
      }
      if (!modelConfigured()) {
        return scopeOrHold(database, {
          familyId,
          integrationId,
          source: 'gmail',
          itemKey: envelope.messageId,
          title: '',
          sender: envelope.from,
          now: new Date(),
          deadline: new Date(Date.now() + 20_000),
        });
      }
      const screen = await readGmailScreen(envelope.messageId, accessToken, googleGetFetch);
      if (screen === 'held') return 'held';
      return judgeGmailScreen(database, {
        familyId,
        integrationId,
        messageId: envelope.messageId,
        from: screen.sender ?? '',
        title: screen.title,
      });
    },
  };
}

/** This family's children with their ages — the sentinel's matching context (rule #1:
 * one family's children only). */
export async function loadFamilyChildRefs(
  database: Database,
  familyId: string,
): Promise<FamilyChildRef[]> {
  const rows = await database
    .select({
      id: schema.children.id,
      name: schema.children.name,
      dateOfBirth: schema.children.dateOfBirth,
    })
    .from(schema.children)
    .where(eq(schema.children.familyId, familyId));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    ageInMonths: ageInMonths(row.dateOfBirth),
  }));
}

/** The family's known child names, for rule-#1 redaction. Family-scoped. */
async function loadFamilyChildNames(database: Database, familyId: string): Promise<string[]> {
  const rows = await database
    .select({ name: schema.children.name })
    .from(schema.children)
    .where(eq(schema.children.familyId, familyId));
  return rows.flatMap((row) => (row.name ? [row.name] : []));
}
