import type { AgentClient } from '@hale/agent';
import { type Database, householdFamilyEvent, schema } from '@hale/db';
import { isEnabled } from '@hale/flags';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  not,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { captureAgentError, thrownCause } from '~/lib/analytics/server-capture';
import { schoolBreakEnabled } from '~/lib/care/school-break/flag';
import {
  WEEKDAY_AFTER_SCHOOL_TEMPLATE_KEY,
  WEEKDAY_BREAK_TEMPLATE_KEY,
  WEEKDAY_CARE_ASK_TEMPLATE_KEY,
  type WeekdayCareContext,
  loadWeekdayCareContext,
} from '~/lib/care/weekday';
import { splitBlankLineBubbles } from '~/lib/channel/blank-line-bubbles';
import { recordCheckInAsk } from '~/lib/channel/checkin/cadence';
import {
  type FamilyTextRecipient,
  TEXTABLE_ROLES,
  loadFamilyTextRecipients,
} from '~/lib/channel/family-recipients';
import { familySendKey } from '~/lib/channel/family-send-key';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { familySendSpent } from '~/lib/channel/ledger';
import {
  type FamilyOutboundTarget,
  deliverFamilyOutbound,
  familyOutboundTarget,
  householdCopies,
} from '~/lib/channel/linq/family-outbound';
import type { ListChatHandles } from '~/lib/channel/linq/roster';
import { LinqSendError, listLinqParticipantHandles } from '~/lib/channel/linq/transport';
import { onCheckbackClock } from '~/lib/channel/next-day-checkback/clock';
import {
  type OpenAskClosedReason,
  type RecheckOpenAsk,
  defaultRecheckOpenAsk,
} from '~/lib/channel/next-day-checkback/recheck';
import { withOptOut } from '~/lib/channel/opt-out';
import {
  type OutboundGatePorts,
  PROACTIVE_CATEGORY,
  PROACTIVE_QUIET_HOURS,
  type ProactiveHoldReason,
  type ProactiveSendKind,
  assertProactiveSendAllowed,
  buildOutboundGatePorts,
} from '~/lib/channel/outbound-gate';
import { createOutboundTransport, previewCaptureLine } from '~/lib/channel/outbound-transport';
import { readParentLanguage } from '~/lib/channel/parent-language';
import {
  CONTENT_CLASSES,
  type CaregiverRole,
  type ContentClass,
  isCaregiverRole,
  teenChildIds,
} from '~/lib/channel/role-scope';
import { threadProactiveMessage } from '~/lib/channel/thread';
import {
  SCHOOL_BREAK_ASK_TEMPLATE_KEY,
  eventKeyFromWeekdayBreakDedupe,
} from '~/lib/channel/weekday-care/key';
import { WEEKDAY_QUESTION_TEMPLATE_KEYS } from '~/lib/channel/weekday-care/question';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import { fulfillCommitment } from '~/lib/commitments/ledger';
import { MAX_FAMILIES_PER_RUN } from '~/lib/cron/families';
import { dayKeyOf } from '~/lib/format/datetime';
import { isWithinQuietHours } from '~/lib/loop/prefs';
import { type OpsPage, pageOps } from '~/lib/monitoring/failure-page';
import { postOpsSlack } from '~/lib/monitoring/ops-slack';
import {
  type IncidentFailure,
  type ProviderHealthDeps,
  abortsSendWindow,
  providerPreflight,
} from '~/lib/monitoring/provider-health';
import {
  CRON_SWEEP_CLIENT_OPTIONS,
  budgetedAnthropic,
  modelConfigured,
} from '~/lib/pipeline/client';
import { addDaysToKey, zonedLocalInstant } from '~/lib/plan/spine';
import { previewFamilyScope } from '~/lib/preview/family-scope';
import { REGISTRATION_OPENING_KIND } from '~/lib/registration/city/context';
import { ownCityRegistrationEnabled } from '~/lib/registration/city/flag';
import { closeBriefedTrip, tripIdFromBriefDedupeKey } from '~/lib/travel/sweep';
import { applyCandidateAfterSend, payloadOf, releaseEmailAlertReservationsFor } from './after-send';
import { isAlertGroupKind, shapeKatAlert } from './alert-group';
import {
  type BatchDropReason,
  combinedSendFits,
  draftInFamilyLanguage,
  sendShapeRefusal,
  shapeProactiveBatch,
} from './batch-shape';
import { type WriterResult, composeProactiveBatch } from './compose';
import {
  type DecideResult,
  type DecideSkip,
  type DeciderDecision,
  decideForFamily,
} from './decide';
import {
  type SendFinalizerPorts,
  finalizeProactiveSend,
  recordProactiveSend,
  writeProactiveAudit,
} from './finalize';
import {
  type ProactiveCadence,
  familyDecisionCapEnabled,
  proactiveBatchWriterEnabled,
  proactiveCadence,
  proactiveNoRepeatEnabled,
  proactiveReviewGuardsEnabled,
  queuedLineContentClassEnabled,
  requestedCadence,
  unroutedKinds,
} from './flag';
import { type OpenCandidate, planHourlyReview } from './hold';
import { sendingLineE164 } from './line-health';
import { type CadenceNotKept, type CadencePreference, cadencePreference } from './preference';
import { errorLabel } from './queue';
import { FLORIDA_OKLAHOMA_QUIET_START } from './quiet';
import { recentAssistantTexts } from './recent-texts';
import {
  type FamilySnapshot,
  SNAPSHOT_DAYS,
  loadFamilyContext,
  loadFamilySnapshot,
} from './snapshot';
import { type ToolCandidate, boundedLine } from './tools';
import { isVerbatimKind } from './verbatim';
import { volumeIsUnusual } from './volume';

/**
 * VIL-226 · the hourly review. Off reads no family and sends nothing (VIL-705): the
 * decider-only lanes wait until shadow or live. Shadow decides and records, and still
 * sends an evening check-in. Live composes and sends what the decider chose, through
 * the same red lines every proactive send crosses: the gate (consent, opt-out, quiet
 * hours), the sending line's health, and a sendable number. Every hold and drop is a
 * named reason on the row and an audit row (rules #6 and #11).
 *
 * VIL-701 · when `PROACTIVE_REVIEW_GUARDS_ENABLED` is exactly `true`, a provider
 * probe runs first and a low balance or a provider failure returns before any family
 * is read. A billing-class miss mid-run stops the families still waiting. At most
 * `MAX_FAMILIES_PER_RUN.proactiveReview` families are reviewed, oldest due first.
 * Live decider failures page #ops once per run. When
 * `PROACTIVE_FAMILY_DECISION_CAP_ENABLED` is exactly `true`, a family past its local
 * day's decision cap is not sent to the model.
 */

export interface ProactiveReviewSummary {
  /** What PROACTIVE_CADENCE asked for. Differs from `mode` while live cannot arm yet. */
  requested: ProactiveCadence;
  mode: ProactiveCadence;
  families: number;
  decided: number;
  sent: number;
  shadowed: number;
  held: number;
  dropped: number;
  /** Batches whose drop the code refused because the parent asked for an item in them. */
  dropRefused: number;
  /** Batches where a drop of an asked-for item stood: its own parent's new text was read. */
  requestedDropped: number;
  /** Batches whose unbounded hold the code refused over an item the parent asked for. */
  holdRefused: number;
  /** Rows whose kind the outbound gate has no class for, dropped by name before review. */
  unknownKind: number;
  /** Rows already past their `worthlessAfter`, dropped by name before review. */
  expired: number;
  /** Rows whose parent holds no seat in the row's family any more, dropped by name. */
  parentNotInFamily: number;
  /** Families with more actionable rows than `FAMILY_ROWS`: their newest wait for a later run. */
  familiesCut: number;
  /** Families with more holds still on their clock than `WAITING_ROWS`: their oldest unread. */
  waitingCut: number;
  /** Due families left for a later hour: past the per-run cap, or behind a mid-run abort. */
  familiesDeferred: number;
  /** Families the daily decision cap kept off the model. */
  decisionsCapped: number;
  /**
   * Set when the run stopped short. `preflight` paged the provider incident.
   * `mid_run` is a billing-class decider failure; the one #ops page for those
   * failures is separate.
   */
  aborted?: { where: 'preflight' | 'mid_run'; failure: IncidentFailure; alerted: boolean };
  skipped: number;
  failed: number;
}

export interface ProactiveReviewDeps {
  client: AgentClient | null;
  transport: ChannelTransport;
  decide(input: {
    snapshot: FamilySnapshot;
    client: AgentClient | null;
    familyId?: string;
  }): Promise<DecideResult>;
  compose(input: {
    items: readonly ToolCandidate[];
    client: AgentClient | null;
    language?: string | null;
    recentTexts?: readonly string[];
    familyId?: string;
    /** The parent's wall clock, passed only with the batch writer on. */
    localNow?: string | null;
  }): Promise<WriterResult>;
  buildGate(database: Database): OutboundGatePorts;
  resolveSendablePhone(database: Database, parentUserId: string): Promise<string | null>;
  lineHold(database: Database): Promise<LineHold | null>;
  /** Every parent seat with a live number: who a claimed group's one bubble reaches. */
  loadRecipients(database: Database, familyId: string): Promise<FamilyTextRecipient[]>;
  outboundTarget(
    database: Database,
    familyId: string,
    options?: { contentClass?: ContentClass; listChatHandles?: ListChatHandles },
  ): Promise<FamilyOutboundTarget>;
  /** The sweep's own thread write (finalize.ts). Required: a send with no thread is a
   * sentence the parent's reply has no antecedent for (rule #11). */
  threadMessage: typeof threadProactiveMessage;
  /** The sweep's own close of the first-find promise. Required, as in the sweep. */
  fulfillCommitment: typeof fulfillCommitment;
  /** VIL-681 · is a next-day check-back still unfinished at send time. Required: a
   * check-back sent without it could text a parent about something they already did. */
  recheckOpenAsk: RecheckOpenAsk;
  /** Pages #ops when a live decision fails. Defaults to failure-page.ts. */
  page?(page: OpsPage): Promise<unknown>;
  /**
   * Probe and #ops sender for the credit preflight. Unset uses the real probe
   * and the Slack sender. A test counts the page here.
   */
  providerHealth?: ProviderHealthDeps;
  /**
   * Families this run may review once the guards flag is on. Unset uses
   * {@link MAX_FAMILIES_PER_RUN.proactiveReview}.
   */
  familyCap?: number;
  fetch?: typeof fetch;
}

/**
 * The hourly review is a cron (`maxDuration` 300). It must not share the
 * 30s SMS-lane budget on `voiceClient`. Gemini's client maps
 * AbortSignal.timeout to APIConnectionTimeoutError, so a review that
 * outlasts 30s on yul1 looks like a connection failure and the items
 * stay queued. Inbound SMS composition stays on the 30s client.
 */
export const PROACTIVE_REVIEW_CLIENT_OPTIONS = CRON_SWEEP_CLIENT_OPTIONS;

export function reviewModelClient(): AgentClient | null {
  if (!modelConfigured() || !isEnabled('voice')) return null;
  return budgetedAnthropic(PROACTIVE_REVIEW_CLIENT_OPTIONS, { stage: 'voice' });
}

export function defaultProactiveReviewDeps(): ProactiveReviewDeps {
  return {
    client: reviewModelClient(),
    transport: createOutboundTransport(),
    decide: decideForFamily,
    compose: composeProactiveBatch,
    buildGate: buildOutboundGatePorts,
    resolveSendablePhone,
    // A Preview proof run has the capture door's stand-in line, and no other.
    lineHold: (database) => readLineHold(database, previewCaptureLine() ?? sendingLineE164()),
    loadRecipients: loadFamilyTextRecipients,
    outboundTarget: familyOutboundTarget,
    threadMessage: threadProactiveMessage,
    fulfillCommitment,
    recheckOpenAsk: defaultRecheckOpenAsk(),
  };
}

/** Why Hale's sending line (`LINQ_FROM_E164`) carries no unrequested send right now. */
export type LineHold = 'line_health' | 'no_sending_line';

/**
 * `line_health` when Linq has flagged or throttled the sending line. With no sending line
 * configured Linq's status for it is stored nowhere (the door's `no_sending_line`), and a
 * claimed group's bubble needs no `from` to leave, so nothing could pause it: held by that
 * name instead.
 */
export async function readLineHold(
  database: Database,
  sendingLine: string | null = sendingLineE164(),
): Promise<LineHold | null> {
  if (sendingLine === null) return 'no_sending_line';
  const [row] = await database
    .select({ paused: schema.linqLineHealth.paused })
    .from(schema.linqLineHealth)
    .where(
      and(
        eq(schema.linqLineHealth.phoneNumber, sendingLine),
        eq(schema.linqLineHealth.paused, true),
      ),
    )
    .limit(1);
  return row !== undefined ? 'line_health' : null;
}

interface QueuedItem extends OpenCandidate {
  familyId: string;
  kind: ProactiveSendKind;
  category: (typeof schema.channelMessages.$inferInsert)['category'];
  templateKey: string;
  dedupeKey: string;
  payload: Record<string, unknown> | null;
  /** The class the line's sweep stored, or null for a line with none (VIL-776). */
  contentClass: ContentClass | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** The skips where the snapshot, parent texts included, reached the model before the miss. */
const SENT_TO_MODEL: readonly DecideSkip[] = ['model_failed', 'unparsed'];
/**
 * An infra bound, not a send rule: the actionable rows (queued, or held with no clock or a
 * clock already past) one family's review reads, oldest first. The nudge sweep, the one
 * producer today, queues at most one row per parent in its one local slot a day, so a
 * two-parent household reaches 40 only after weeks no review resolved. A runaway sweep in
 * one family then cannot stall the hourly run for every other family; the rows past it
 * wait for a later review, by name. Holds still on their clock are never in this count,
 * so they cannot keep a fresh row out of the review.
 */
export const FAMILY_ROWS = 40;
/**
 * How long a hold the code placed after `send_now` waits before the next review tries
 * again. Quiet hours pass their own end. A pause, a refused gate, or a missed delivery
 * otherwise never reopens.
 */
export const CODE_HOLD_REOPEN_MS = 60 * 60 * 1000;
/**
 * An infra bound on the holds still on their clock that one review reads, newest first.
 * They are never offered; they only show the decider its prior holds and anchor the
 * fresh-signal check (latestHold), so the oldest past it go unread, by name.
 */
export const WAITING_ROWS = 40;
/**
 * Model calls one family may make on its local day while
 * `PROACTIVE_FAMILY_DECISION_CAP_ENABLED` is exactly `true`. A decision and a
 * call that failed or did not parse both count: each one spent the model.
 * Compose after a send is the writer's own call and is not a second decision.
 */
export const PROACTIVE_DAILY_DECISION_CAP = 8;
/** The rate_limits route that claims one decision slot per family per local day. */
export const PROACTIVE_DECISION_CAP_ROUTE = 'proactive:decision';
const GONE: schema.LinqRosterMemberStatus[] = ['left', 'removed'];

interface ReviewBudget {
  guards: boolean;
  failures: { model_failed: number; unparsed: number };
  abort: IncidentFailure | null;
}

/**
 * Families with a row the review can act on now, oldest such row first. Ids only.
 *
 * A hold still in the future, and a row whose own lane is switched off, are not
 * due. Counting them would fill the cap with families the model never sees, and
 * a family behind them would wait until those rows expired.
 */
async function dueFamilyIds(database: Database, now: Date, onlyDue: boolean): Promise<string[]> {
  const open = inArray(schema.proactiveCandidates.status, ['queued', 'held']);
  const actionable = or(
    eq(schema.proactiveCandidates.status, 'queued'),
    and(
      eq(schema.proactiveCandidates.status, 'held'),
      or(
        isNull(schema.proactiveCandidates.holdUntil),
        lte(schema.proactiveCandidates.holdUntil, now),
      ),
    ),
  );
  const scope = previewFamilyScope();
  const rows = await database
    .select({ familyId: schema.proactiveCandidates.familyId })
    .from(schema.proactiveCandidates)
    .where(
      and(
        scope === null ? undefined : inArray(schema.proactiveCandidates.familyId, scope),
        onlyDue
          ? and(
              actionable,
              ownCityRegistrationEnabled()
                ? undefined
                : not(eq(schema.proactiveCandidates.kind, REGISTRATION_OPENING_KIND)),
              schoolBreakEnabled()
                ? undefined
                : not(
                    inArray(schema.proactiveCandidates.templateKey, [
                      ...SCHOOL_BREAK_TEMPLATE_KEYS,
                    ]),
                  ),
            )
          : open,
      ),
    )
    .groupBy(schema.proactiveCandidates.familyId)
    .orderBy(
      sql`min(${schema.proactiveCandidates.createdAt}) asc`,
      asc(schema.proactiveCandidates.familyId),
    );
  return rows.map((row) => row.familyId);
}

/**
 * Claims one of this family's local-day decision slots before the model is called.
 *
 * The upsert is the cap: two overlapping reviews cannot both pass a count they
 * both read as seven. A crash after the claim and before the call spends the
 * slot, which is the safe side of the bound. Old windows are deleted here so
 * the table does not keep a row per family per day.
 */
async function claimDecisionSlot(
  database: Database,
  familyId: string,
  timeZone: string,
  now: Date,
): Promise<boolean> {
  const start = zonedLocalInstant(dayKeyOf(now, timeZone), '00:00', timeZone);
  await database
    .delete(schema.rateLimits)
    .where(
      and(
        eq(schema.rateLimits.route, PROACTIVE_DECISION_CAP_ROUTE),
        lt(schema.rateLimits.windowStart, new Date(start.getTime() - 2 * DAY_MS)),
      ),
    );
  const claimed = (await database.execute(sql`
    insert into rate_limits (identifier, route, window_start, count)
    values (${familyId}, ${PROACTIVE_DECISION_CAP_ROUTE}, ${start}, 1)
    on conflict (identifier, route, window_start)
    do update set count = rate_limits.count + 1
    where rate_limits.count < ${PROACTIVE_DAILY_DECISION_CAP}
    returning count
  `)) as { rows?: unknown[] } | unknown[];
  const rows = Array.isArray(claimed) ? claimed : (claimed.rows ?? []);
  return rows.length > 0;
}

async function pageDeciderFailures(
  database: Database,
  deps: ProactiveReviewDeps,
  failures: ReviewBudget['failures'],
): Promise<void> {
  const total = failures.model_failed + failures.unparsed;
  if (total === 0) return;
  const page = deps.page ?? ((opsPage: OpsPage) => pageOps(database, opsPage));
  const reason = failures.model_failed > 0 ? 'model_failed' : 'unparsed';
  await page({ site: 'proactive_decider_failed', facts: { reason }, count: total });
}

export async function runProactiveReview(
  database: Database,
  deps: ProactiveReviewDeps,
  now: Date,
): Promise<ProactiveReviewSummary> {
  const requested = requestedCadence();
  const mode = proactiveCadence();
  if (requested !== mode) {
    console.warn(
      { requested, mode, unrouted: unroutedKinds() },
      'proactive review: live requested, but these classes still send on their own - running shadow',
    );
  }
  const summary: ProactiveReviewSummary = {
    requested,
    mode,
    families: 0,
    decided: 0,
    sent: 0,
    shadowed: 0,
    held: 0,
    dropped: 0,
    dropRefused: 0,
    requestedDropped: 0,
    holdRefused: 0,
    unknownKind: 0,
    expired: 0,
    parentNotInFamily: 0,
    familiesCut: 0,
    waitingCut: 0,
    familiesDeferred: 0,
    decisionsCapped: 0,
    skipped: 0,
    failed: 0,
  };
  const guards = proactiveReviewGuardsEnabled();
  if (guards) {
    const preflight = await providerPreflight(
      database,
      'proactive_review',
      deps.client,
      now,
      deps.providerHealth,
    );
    if (!preflight.proceed && abortsSendWindow(preflight.abort.failure)) {
      return {
        ...summary,
        aborted: {
          where: 'preflight',
          failure: preflight.abort.failure,
          alerted: preflight.abort.alerted,
        },
      };
    }
  }
  // Off is the kill switch for this review: no family read, no decider, no send.
  // The probe above, when the guards flag is on, is the only call an off hour makes.
  if (mode === 'off') return summary;

  const due = await dueFamilyIds(database, now, guards);
  const cap = guards ? (deps.familyCap ?? MAX_FAMILIES_PER_RUN.proactiveReview) : due.length;
  const chosen = due.slice(0, Math.max(0, cap));
  summary.familiesDeferred = due.length - chosen.length;
  const budget: ReviewBudget = {
    guards,
    failures: { model_failed: 0, unparsed: 0 },
    abort: null,
  };
  for (let index = 0; index < chosen.length; index += 1) {
    const familyId = chosen[index] as string;
    try {
      const items = await loadOpenItems(database, familyId, now, mode, summary);
      if (items.length === 0) continue;
      summary.families += 1;
      // An evening check-in has no sweep left to send it. A household whose open rows
      // are only that kind is decided as live, so the model can keep a pace it heard.
      // A nudge sitting beside it stays on the shadow path. Off never reaches here.
      const familyMode: 'shadow' | 'live' =
        mode === 'shadow' && items.every((item) => DECIDER_ONLY_KINDS.includes(item.kind))
          ? 'live'
          : mode;
      await reviewFamily(database, deps, {
        familyId,
        items,
        now,
        mode: familyMode,
        summary,
        budget,
      });
      if (budget.abort) {
        summary.familiesDeferred += chosen.length - index - 1;
        summary.aborted = { where: 'mid_run', failure: budget.abort, alerted: false };
        break;
      }
    } catch (err) {
      summary.failed += 1;
      // Never the message: a postgres-js message can carry a constraint's key values.
      console.error({ err: errorLabel(err), familyId }, 'proactive review: family failed');
      const cause = thrownCause(err);
      await captureAgentError({
        lane: 'proactive',
        reason: err instanceof LinqSendError ? 'send_failed' : cause.reason,
        familyId,
        stage: 'review',
        ...(cause.httpStatus !== undefined ? { httpStatus: cause.httpStatus } : {}),
        ...(cause.pgCode ? { pgCode: cause.pgCode } : {}),
      });
    }
  }
  if (guards) await pageDeciderFailures(database, deps, budget.failures);
  return summary;
}

/**
 * This family's actionable rows, oldest first and at most `FAMILY_ROWS` of them, then its
 * holds still on their clock, newest first and at most `WAITING_ROWS` of them.
 */
async function loadOpenItems(
  database: Database,
  familyId: string,
  now: Date,
  mode: 'shadow' | 'live',
  summary: ProactiveReviewSummary,
): Promise<QueuedItem[]> {
  const actionable = await database
    .select()
    .from(schema.proactiveCandidates)
    .where(
      and(
        eq(schema.proactiveCandidates.familyId, familyId),
        or(
          eq(schema.proactiveCandidates.status, 'queued'),
          and(
            eq(schema.proactiveCandidates.status, 'held'),
            or(
              isNull(schema.proactiveCandidates.holdUntil),
              lte(schema.proactiveCandidates.holdUntil, now),
            ),
          ),
        ),
      ),
    )
    .orderBy(asc(schema.proactiveCandidates.createdAt), asc(schema.proactiveCandidates.id))
    .limit(FAMILY_ROWS + 1);
  if (actionable.length > FAMILY_ROWS) {
    summary.familiesCut += 1;
    console.warn({ familyId, bound: FAMILY_ROWS }, 'proactive review: family rows cut');
  }
  const waiting = await database
    .select()
    .from(schema.proactiveCandidates)
    .where(
      and(
        eq(schema.proactiveCandidates.familyId, familyId),
        eq(schema.proactiveCandidates.status, 'held'),
        gt(schema.proactiveCandidates.holdUntil, now),
      ),
    )
    .orderBy(desc(schema.proactiveCandidates.decidedAt), desc(schema.proactiveCandidates.id))
    .limit(WAITING_ROWS + 1);
  if (waiting.length > WAITING_ROWS) {
    summary.waitingCut += 1;
    console.warn({ familyId, bound: WAITING_ROWS }, 'proactive review: waiting holds cut');
  }
  const seated = await seatedParents(database, familyId);
  const items: QueuedItem[] = [];
  for (const row of [...actionable.slice(0, FAMILY_ROWS), ...waiting.slice(0, WAITING_ROWS)]) {
    if (row.status !== 'queued' && row.status !== 'held') continue;
    if (!seated.has(row.parentUserId)) {
      // A parent who left keeps their rows here (depart.ts removes the seat, not these),
      // and the gate reads enrolment and consent per user, in any family: without this
      // they could be texted this household's text from a seat they hold elsewhere.
      await mark(database, familyId, [row.id], {
        status: 'dropped',
        reason: 'parent_not_in_family',
        decision: null,
        holdUntil: null,
        now,
      });
      await audit(database, familyId, 'proactive_cadence_skipped', {
        reason: 'parent_not_in_family',
        itemId: row.id,
        mode,
      });
      summary.parentNotInFamily += 1;
      continue;
    }
    if (laneSwitchedOff(row.kind, row.templateKey)) {
      // Its lane's kill switch is off: the row is left as it is, neither offered nor
      // settled, and the next review after the switch is back on takes it up.
      continue;
    }
    if (!isProactiveSendKind(row.kind)) {
      // The gate has no class for it, so no send of it can be gated: never offered.
      await mark(database, familyId, [row.id], {
        status: 'dropped',
        reason: 'unknown_kind',
        decision: null,
        holdUntil: null,
        now,
      });
      await audit(database, familyId, 'proactive_cadence_skipped', {
        reason: 'unknown_kind',
        itemId: row.id,
        kind: boundedLine(row.kind),
        mode,
      });
      summary.unknownKind += 1;
      continue;
    }
    if (row.worthlessAfter !== null && row.worthlessAfter.getTime() < now.getTime()) {
      // Past the moment it stops being worth sending: the model never sees it, so no
      // decision can send it late, and the composed text goes with the row's settling.
      await mark(database, familyId, [row.id], {
        status: 'dropped',
        reason: 'expired',
        decision: null,
        holdUntil: null,
        now,
      });
      await audit(database, familyId, 'proactive_cadence_skipped', {
        reason: 'expired',
        itemId: row.id,
        mode,
      });
      summary.expired += 1;
      continue;
    }
    items.push({
      id: row.id,
      familyId: row.familyId,
      parentUserId: row.parentUserId,
      kind: row.kind,
      category: row.category,
      templateKey: row.templateKey,
      dedupeKey: row.dedupeKey,
      payload: row.payload ?? null,
      contentClass: storedContentClass(row.contentClass),
      what: row.what,
      why: row.why,
      decision: row.decision,
      sourceUrl: row.sourceUrl,
      worthlessAfter: row.worthlessAfter ? row.worthlessAfter.toISOString() : null,
      parentRequested: row.parentRequested,
      status: row.status,
      reason: row.reason,
      holdUntil: row.holdUntil ? row.holdUntil.toISOString() : null,
      decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    });
  }
  return items;
}

/**
 * Kinds with no sweep of their own left to send them: the evening check-in, the VIL-393
 * mid-activity ask, the VIL-681 next-day check-back, the VIL-684 own-city registration
 * opening and the VIL-685 winter-break ask. Under shadow, a household whose open rows
 * are only these kinds is decided as live. Under off, the review does not read them.
 */
const DECIDER_ONLY_KINDS: readonly ProactiveSendKind[] = [
  'evening_check_in',
  'mid_activity_ask',
  'next_day_checkback',
  'registration_opening',
  'school_break_ask',
];

/** VIL-685 · the winter-break ask and the break question both stop with SCHOOL_BREAK_ENABLED. */
const SCHOOL_BREAK_TEMPLATE_KEYS: readonly string[] = [
  SCHOOL_BREAK_ASK_TEMPLATE_KEY,
  WEEKDAY_BREAK_TEMPLATE_KEY,
];

/** A row whose own lane has a kill switch, and it is off. */
export function laneSwitchedOff(kind: string, templateKey: string | null): boolean {
  if (kind === REGISTRATION_OPENING_KIND && !ownCityRegistrationEnabled()) return true;
  return SCHOOL_BREAK_TEMPLATE_KEYS.includes(templateKey ?? '') && !schoolBreakEnabled();
}

function isProactiveSendKind(kind: string): kind is ProactiveSendKind {
  return Object.hasOwn(PROACTIVE_CATEGORY, kind);
}

/** The users who hold a seat Hale texts (`TEXTABLE_ROLES`) in this family right now. */
async function seatedParents(database: Database, familyId: string): Promise<Set<string>> {
  const rows = await database
    .select({ userId: schema.familyMembers.userId })
    .from(schema.familyMembers)
    .where(
      and(
        eq(schema.familyMembers.familyId, familyId),
        inArray(schema.familyMembers.role, [...TEXTABLE_ROLES]),
      ),
    );
  return new Set(rows.map((row) => row.userId));
}

/** The review runs once an hour (vercel.json): a row held to an instant wakes at the first
 * review at or after it, up to this much later. */
const REVIEW_INTERVAL_MS = 60 * 60_000;

/** The quiet window as the earliest any number starts it (a Florida or Oklahoma line's
 * 20:00, quiet.ts): a hold is for a family, not one number, so it wakes inside every
 * parent's day. */
const EARLIEST_QUIET = { start: FLORIDA_OKLAHOMA_QUIET_START, end: PROACTIVE_QUIET_HOURS.end };

function inEarliestQuiet(at: Date, timeZone: string): boolean {
  return isWithinQuietHours(at, timeZone, EARLIEST_QUIET.start, EARLIEST_QUIET.end);
}

/** The most recent start of that quiet window at or before `at`, in this zone. */
function quietStartBefore(at: Date, timeZone: string): Date {
  const today = dayKeyOf(at, timeZone);
  const start = zonedLocalInstant(today, EARLIEST_QUIET.start, timeZone);
  if (start.getTime() <= at.getTime()) return start;
  return zonedLocalInstant(addDaysToKey(today, -1), EARLIEST_QUIET.start, timeZone);
}

/**
 * The last moment a held item may wake and still be sent before `worthlessAfter`: the
 * review it wakes at must come before that instant and outside the quiet hours of any
 * number. A tell whose value ends at 6:30 a.m. wakes by 19:00 the evening before, never
 * at 6:30, when the next review could only drop it as expired.
 */
export function lastSendBefore(worthlessAfter: Date, timeZone: string): Date {
  const before = (ms: number) => new Date(worthlessAfter.getTime() - ms);
  const quietInReach =
    inEarliestQuiet(before(REVIEW_INTERVAL_MS), timeZone) || inEarliestQuiet(before(1), timeZone);
  const edge = quietInReach ? quietStartBefore(before(1), timeZone) : worthlessAfter;
  return new Date(edge.getTime() - REVIEW_INTERVAL_MS);
}

/**
 * A hold never outlives what it holds. Past the last moment the chosen items can still be
 * sent (lastSendBefore) the row would wake only to expire, or sit in the waiting set
 * (hold.ts), where no signal reopens it. When that moment has already gone, nothing can
 * send it later and the hold is `no_time_left`: the caller drops it by name. And whatever
 * the items' windows, a hold never reaches past the days the decider could see
 * (`SNAPSHOT_DAYS`), so a far-off clock cannot park the row out of every review.
 */
function clampHold(
  holdUntil: string | null,
  items: readonly QueuedItem[],
  now: Date,
  timeZone: string,
): {
  holdUntil: string | null;
  clamped: 'worthless_after' | 'snapshot_window' | 'no_time_left' | null;
} {
  if (holdUntil === null) return { holdUntil, clamped: null };
  const bounds = items
    .map((item) => item.worthlessAfter)
    .filter((at): at is string => at !== null)
    .map((at) => lastSendBefore(new Date(at), timeZone).getTime())
    .sort((a, b) => a - b);
  const earliest = bounds[0];
  const edge = new Date(now.getTime() + SNAPSHOT_DAYS * DAY_MS);
  if (earliest !== undefined && earliest <= edge.getTime()) {
    if (Date.parse(holdUntil) <= earliest) return { holdUntil, clamped: null };
    if (earliest <= now.getTime()) return { holdUntil: null, clamped: 'no_time_left' };
    return { holdUntil: new Date(earliest).toISOString(), clamped: 'worthless_after' };
  }
  if (Date.parse(holdUntil) <= edge.getTime()) return { holdUntil, clamped: null };
  return { holdUntil: edge.toISOString(), clamped: 'snapshot_window' };
}

async function audit(
  database: Database,
  familyId: string,
  actionTaken: string,
  after: Record<string, unknown>,
): Promise<void> {
  await database.insert(schema.auditLog).values({
    familyId,
    actor: 'system',
    actionTaken,
    targetTable: 'families',
    targetId: familyId,
    after,
  });
}

/** The names a settled row can carry. The decider's own words are never one of them. */
type SettledReason =
  | 'unknown_kind'
  | 'expired'
  | 'parent_not_in_family'
  | 'already_sent'
  | 'already_asked'
  | 'requested_drop_after_parent_text'
  | 'hold_past_last_send'
  | 'repeat'
  | 'past_event'
  | 'repeat_event'
  | 'stale_or_repeat'
  | OpenAskClosedReason;

/**
 * Moves this family's candidate rows. The family is in the write, not only the caller.
 * The composed text lives on a row only while it is queued or held, where the writer may
 * still need it: a row that settles keeps none, since dedupe reads only its key, and a
 * text that went is already in the parent's own thread (finalize.ts). The decider's
 * reason lives there as long and no longer: the next review shows it its prior holds
 * (hold.ts), and no retention sweep reads this table, so a settled row carries a name
 * the code gave it or nothing.
 */
export async function mark(
  database: Database,
  familyId: string,
  ids: readonly string[],
  set: {
    decision: DeciderDecision['action'] | null;
    holdUntil: string | null;
    now: Date;
  } & (
    | { status: 'held'; reason: string }
    | { status: 'dropped' | 'sent' | 'shadowed'; reason: SettledReason | null }
  ),
): Promise<void> {
  if (ids.length === 0) return;
  await database
    .update(schema.proactiveCandidates)
    .set({
      status: set.status,
      ...(set.status === 'held' ? {} : { what: '' }),
      reason: set.reason,
      decision: set.decision,
      holdUntil: set.holdUntil ? new Date(set.holdUntil) : null,
      decidedAt: set.now,
    })
    .where(
      and(
        eq(schema.proactiveCandidates.familyId, familyId),
        inArray(schema.proactiveCandidates.id, [...ids]),
      ),
    );
  if (set.status === 'dropped') {
    await releaseEmailAlertReservationsFor(database, familyId, ids);
  }
}

/**
 * A named hold that the decider did not choose: the red lines at send time. The decider
 * chose `send_now`, and the row keeps that, so the hourly plan (hold.ts) does not hand it
 * back to the model on the day turning. Quiet hours carry their end as the clock. Every
 * other hold carries an hour, so a pause or a refused gate sends on its own once it lifts.
 */
async function holdByName(
  database: Database,
  familyId: string,
  items: readonly QueuedItem[],
  reason: string,
  now: Date,
  held: { holdUntil?: Date; parentUserId?: string } = {},
): Promise<void> {
  const itemIds = items.map((item) => item.id);
  const reopenAt = held.holdUntil ?? new Date(now.getTime() + CODE_HOLD_REOPEN_MS);
  await mark(database, familyId, itemIds, {
    status: 'held',
    reason,
    decision: 'send_now',
    holdUntil: reopenAt.toISOString(),
    now,
  });
  await audit(database, familyId, 'proactive_cadence_held', {
    reason,
    itemIds,
    ...(held.parentUserId ? { parentUserId: held.parentUserId } : {}),
    mode: 'live',
  });
}

/** A refusal's code as Hale or Linq names one: `timeout`, `http_429`, a numeric code. */
const DELIVERY_CODE = /^[a-z0-9_]{1,32}$/i;

/**
 * Why a text did not leave, as a name. A skipped send carries the provider's own code
 * string, which nothing else bounds: only a short code is stored, and anything else is
 * `other`, so no provider wording reaches the row or the audit trail.
 */
function deliveryHold(reason: string): string {
  return `delivery_${DELIVERY_CODE.test(reason) ? reason : 'other'}`;
}

/** The next end of the gate's quiet window, in this parent's own zone. */
function quietHoursEnd(now: Date, timeZone: string): Date {
  const today = dayKeyOf(now, timeZone);
  const end = zonedLocalInstant(today, PROACTIVE_QUIET_HOURS.end, timeZone);
  if (end.getTime() > now.getTime()) return end;
  return zonedLocalInstant(addDaysToKey(today, 1), PROACTIVE_QUIET_HOURS.end, timeZone);
}

/** A weekday-care ask is once per household ever (lib/care/weekday), whoever it went to. */
function askedAlready(context: WeekdayCareContext, item: QueuedItem): boolean {
  switch (item.templateKey) {
    case WEEKDAY_CARE_ASK_TEMPLATE_KEY:
      return context.askedBefore;
    case WEEKDAY_AFTER_SCHOOL_TEMPLATE_KEY:
      return context.askedAfterSchool === true;
    case WEEKDAY_BREAK_TEMPLATE_KEY: {
      const eventKey = eventKeyFromWeekdayBreakDedupe(item.dedupeKey);
      return eventKey !== null && (context.askedBreakKeys ?? []).includes(eventKey);
    }
    default:
      return false;
  }
}

const WEEKDAY_ASK_KEYS: readonly string[] = [
  WEEKDAY_CARE_ASK_TEMPLATE_KEY,
  WEEKDAY_AFTER_SCHOOL_TEMPLATE_KEY,
  WEEKDAY_BREAK_TEMPLATE_KEY,
];

/**
 * The ledger is the last word on whether a text already went. A candidate queued in
 * shadow (where the old path still sent it) or by a sweep that sent it since is dropped
 * by name, not texted twice; the sweep reads the same two answers before it hands off.
 */
async function dropAlreadySent(
  database: Database,
  familyId: string,
  items: readonly QueuedItem[],
  now: Date,
  summary: ProactiveReviewSummary,
): Promise<QueuedItem[]> {
  const care = items.some((item) => WEEKDAY_ASK_KEYS.includes(item.templateKey))
    ? await loadWeekdayCareContext(database, familyId, now)
    : null;
  const dropped = new Map<'already_sent' | 'already_asked', QueuedItem[]>();
  const kept: QueuedItem[] = [];
  // VIL-740 · a kept item carries the family's key, because the ledger write after Linq
  // accepts has no conflict clause. Two rows for one text can both map to that key, so
  // the first is kept and the second dropped by name.
  const claimed = new Set<string>();
  for (const item of items) {
    const sendKey = familySendKey(item.dedupeKey, familyId);
    const reason =
      claimed.has(sendKey.dedupeKey) || (await familySendSpent(database, familyId, sendKey))
        ? 'already_sent'
        : care && askedAlready(care, item)
          ? 'already_asked'
          : null;
    if (reason) {
      dropped.set(reason, [...(dropped.get(reason) ?? []), item]);
    } else {
      claimed.add(sendKey.dedupeKey);
      kept.push({ ...item, dedupeKey: sendKey.dedupeKey });
    }
  }
  for (const [reason, group] of dropped) {
    const itemIds = group.map((item) => item.id);
    await mark(database, familyId, itemIds, {
      status: 'dropped',
      reason,
      decision: 'send_now',
      holdUntil: null,
      now,
    });
    await audit(database, familyId, 'proactive_cadence_skipped', { reason, itemIds, mode: 'live' });
    summary.dropped += group.length;
  }
  return kept;
}

/**
 * VIL-681 · a next-day check-back is read again at send time: still the ask the sweep
 * queued, the parent still quiet, and not already signed up for somewhere Hale did not
 * see. A closed ask is dropped by its name before the writer; one that could not be read
 * is held with no clock. The rest of the batch goes on. An owed ask comes back with its
 * asker's clock, which the gate's quiet floor reads for that parent.
 */
async function dropClosedAsks(
  database: Database,
  deps: ProactiveReviewDeps,
  familyId: string,
  items: readonly QueuedItem[],
  now: Date,
  summary: ProactiveReviewSummary,
): Promise<{ kept: QueuedItem[]; clocks: Map<string, string> }> {
  const kept: QueuedItem[] = [];
  const clocks = new Map<string, string>();
  for (const item of items) {
    if (item.kind !== 'next_day_checkback') {
      kept.push(item);
      continue;
    }
    const recheck = await deps.recheckOpenAsk(database, {
      familyId,
      parentUserId: item.parentUserId,
      dedupeKey: item.dedupeKey,
      payload: item.payload,
      now,
    });
    if (recheck.verdict === 'owed') {
      kept.push(item);
      clocks.set(item.parentUserId, recheck.timeZone);
      continue;
    }
    if (recheck.verdict === 'unchecked') {
      await holdByName(database, familyId, [item], recheck.reason, now);
      summary.held += 1;
      continue;
    }
    await mark(database, familyId, [item.id], {
      status: 'dropped',
      reason: recheck.reason,
      decision: 'send_now',
      holdUntil: null,
      now,
    });
    await audit(database, familyId, 'proactive_cadence_skipped', {
      reason: recheck.reason,
      itemIds: [item.id],
      mode: 'live',
    });
    summary.dropped += 1;
  }
  return { kept, clocks };
}

/**
 * A parent's reply answers the one weekday question their newest text asked
 * (weekday-care/question.ts), and every row of one text shares its time. So a text
 * carries at most one weekday question per parent: the first chosen goes, and any other
 * waits as the decider's own unchosen items do, offered again the next day or on news.
 */
async function holdSecondQuestions(
  database: Database,
  familyId: string,
  items: readonly QueuedItem[],
  now: Date,
  summary: ProactiveReviewSummary,
): Promise<QueuedItem[]> {
  const asking = new Set<string>();
  const kept: QueuedItem[] = [];
  const waiting: QueuedItem[] = [];
  for (const item of items) {
    if (!WEEKDAY_QUESTION_TEMPLATE_KEYS.includes(item.templateKey)) kept.push(item);
    else if (asking.has(item.parentUserId)) waiting.push(item);
    else {
      asking.add(item.parentUserId);
      kept.push(item);
    }
  }
  if (waiting.length === 0) return kept;
  const itemIds = waiting.map((item) => item.id);
  await mark(database, familyId, itemIds, {
    status: 'held',
    reason: 'one_question_per_text',
    decision: null,
    holdUntil: null,
    now,
  });
  await audit(database, familyId, 'proactive_cadence_held', {
    reason: 'one_question_per_text',
    itemIds,
    mode: 'live',
  });
  summary.held += 1;
  return kept;
}

/**
 * The seat is read again at send time: a parent can leave between the load and the send,
 * and the gate would not notice (it reads per user, in any family). Their chosen rows are
 * dropped by name, not texted.
 */
async function dropUnseated(
  database: Database,
  familyId: string,
  items: readonly QueuedItem[],
  now: Date,
  summary: ProactiveReviewSummary,
): Promise<QueuedItem[]> {
  const seated = await seatedParents(database, familyId);
  const gone = items.filter((item) => !seated.has(item.parentUserId));
  if (gone.length === 0) return [...items];
  const itemIds = gone.map((item) => item.id);
  await mark(database, familyId, itemIds, {
    status: 'dropped',
    reason: 'parent_not_in_family',
    decision: 'send_now',
    holdUntil: null,
    now,
  });
  await audit(database, familyId, 'proactive_cadence_skipped', {
    reason: 'parent_not_in_family',
    itemIds,
    mode: 'live',
  });
  summary.parentNotInFamily += gone.length;
  return items.filter((item) => seated.has(item.parentUserId));
}

/**
 * A queued spot-open may skip the proactive_watch grant only when every item of
 * that class names a live hand-promised watch owned by this parent. A missing
 * payload, a released row, or a mixed copy fails closed.
 */
async function handPromisedVipCopy(
  database: Database,
  familyId: string,
  parentUserId: string,
  kind: ProactiveSendKind,
  items: readonly QueuedItem[],
): Promise<boolean> {
  if (kind !== 'spot_open' && kind !== 'spot_open_instant') return false;
  const ofKind = items.filter((item) => item.kind === kind);
  if (ofKind.length === 0) return false;
  const spotIds: string[] = [];
  for (const item of ofKind) {
    const spotId = payloadOf(item.payload)?.spotOpen?.spotId;
    if (typeof spotId !== 'string' || spotId.length === 0) return false;
    spotIds.push(spotId);
  }
  const rows = await database
    .select({
      id: schema.watchedSpots.id,
      familyId: schema.watchedSpots.familyId,
      parentUserId: schema.watchedSpots.parentUserId,
      handPromised: schema.watchedSpots.handPromised,
      releasedAt: schema.watchedSpots.releasedAt,
    })
    .from(schema.watchedSpots)
    .where(inArray(schema.watchedSpots.id, spotIds));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return spotIds.every((spotId) => {
    const row = byId.get(spotId);
    return (
      row !== undefined &&
      row.familyId === familyId &&
      row.parentUserId === parentUserId &&
      row.handPromised &&
      row.releasedAt === null
    );
  });
}

/** Every member a copy reaches may be texted, or the first refusal by name. */
async function gateCopy(
  database: Database,
  gate: OutboundGatePorts,
  familyId: string,
  copy: { members: readonly string[]; items: readonly QueuedItem[] },
  now: Date,
): Promise<
  { refused: { reason: ProactiveHoldReason; parentUserId: string } } | { optOutFull: boolean }
> {
  let optOutFull = false;
  for (const parentUserId of copy.members) {
    for (const kind of new Set(copy.items.map((item) => item.kind))) {
      const handPromisedVip = await handPromisedVipCopy(
        database,
        familyId,
        parentUserId,
        kind,
        copy.items,
      );
      const verdict = await assertProactiveSendAllowed(
        { familyId, parentUserId, kind, now, handPromisedVip },
        gate,
      );
      if (!verdict.allowed) return { refused: { reason: verdict.reason, parentUserId } };
      if (verdict.optOut === 'full') optOutFull = true;
    }
  }
  return { optOutFull };
}

function writerItem(item: QueuedItem): ToolCandidate {
  return {
    id: item.id,
    what: item.what,
    why: item.why,
    sourceUrl: item.sourceUrl,
    worthlessAfter: item.worthlessAfter,
    parentRequested: item.parentRequested,
  };
}

/**
 * One bubble when the lines still read as a short note, including a group copy.
 * Calendar openers stacked in one text, or a note past the length cap, go out as
 * one bubble each. One line is that line.
 */
function verbatimBubbles(
  items: readonly QueuedItem[],
): Array<{ items: QueuedItem[]; message: string }> {
  if (items.length === 0) return [];
  const alerts = items.filter((item) => isAlertGroupKind(item.kind));
  const rest = items.filter((item) => !isAlertGroupKind(item.kind));
  const bubbles: Array<{ items: QueuedItem[]; message: string }> = [];
  const onlyAlert = alerts[0];
  if (alerts.length === 1 && onlyAlert) {
    bubbles.push({ items: [onlyAlert], message: onlyAlert.what });
  } else if (alerts.length > 1) {
    bubbles.push({
      items: alerts,
      message: shapeKatAlert(alerts.map((item) => item.what).join('\n\n')),
    });
  }
  if (rest.length === 0) return bubbles;
  const message = rest.map((item) => item.what).join('\n\n');
  if (combinedSendFits(message, rest.length)) bubbles.push({ items: [...rest], message });
  else for (const item of rest) bubbles.push({ items: [item], message: item.what });
  return bubbles;
}

/**
 * Drops a past offer and a second telling of the same event, and holds anything past
 * the cap, before a copy is voiced. What remains is what this parent may be sent.
 */
async function applyBatchShape(
  database: Database,
  familyId: string,
  items: readonly QueuedItem[],
  now: Date,
  timeZone: string,
  summary: ProactiveReviewSummary,
): Promise<QueuedItem[]> {
  const shaped = shapeProactiveBatch({
    items: items.map((item) => ({
      id: item.id,
      kind: item.kind,
      what: item.what,
      queuedAt: item.createdAt,
      parentRequested: item.parentRequested,
    })),
    now,
    timeZone,
  });
  const byId = new Map(items.map((item) => [item.id, item]));
  const dropped = new Map<BatchDropReason, QueuedItem[]>();
  for (const entry of shaped.drop) {
    const row = byId.get(entry.id);
    if (!row) continue;
    const group = dropped.get(entry.reason) ?? [];
    group.push(row);
    dropped.set(entry.reason, group);
  }
  for (const [reason, rows] of dropped) {
    const itemIds = rows.map((row) => row.id);
    await mark(database, familyId, itemIds, {
      status: 'dropped',
      reason,
      decision: 'send_now',
      holdUntil: null,
      now,
    });
    await audit(database, familyId, 'proactive_cadence_skipped', {
      reason,
      itemIds,
      mode: 'live',
    });
    summary.dropped += rows.length;
  }
  const heldByReason = new Map<string, QueuedItem[]>();
  for (const entry of shaped.hold) {
    const row = byId.get(entry.id);
    if (!row) continue;
    heldByReason.set(entry.reason, [...(heldByReason.get(entry.reason) ?? []), row]);
  }
  for (const [reason, rows] of heldByReason) {
    await holdByName(database, familyId, rows, reason, now);
    summary.held += 1;
  }
  return shaped.send.flatMap((entry) => {
    const row = byId.get(entry.id);
    return row ? [row] : [];
  });
}

/**
 * A combined text that stacks calendar openers, or runs past the writer's length,
 * does not go out. A script the family does not read does not go out either, when
 * the writer was translating a sweep line or rewriting lines that were already in
 * the family's script. A nudge is notes for the writer: the send still trusts the
 * text it returns, which is what a parent's own language tag was built for.
 */
function writerRefusal(
  message: string,
  items: readonly QueuedItem[],
  language: string | null,
): 'wrong_language' | 'stacked_openers' | 'over_length' | null {
  const refusal = sendShapeRefusal(message, items.length, language);
  if (refusal !== 'wrong_language') return refusal;
  const translating = items.some(
    (item) => isVerbatimKind(item.kind) && !draftInFamilyLanguage(item.what, language),
  );
  if (translating) return refusal;
  const sourcesInLanguage = items.every((item) => draftInFamilyLanguage(item.what, language));
  return sourcesInLanguage ? refusal : null;
}

async function reviewFamily(
  database: Database,
  deps: ProactiveReviewDeps,
  input: {
    familyId: string;
    items: QueuedItem[];
    now: Date;
    mode: 'shadow' | 'live';
    summary: ProactiveReviewSummary;
    budget: ReviewBudget;
  },
): Promise<void> {
  const { familyId, items, now, mode, summary, budget } = input;
  const context = await loadFamilyContext(database, familyId, now);
  if (!context) {
    summary.skipped += 1;
    await audit(database, familyId, 'proactive_cadence_skipped', {
      reason: 'no_primary_parent',
      mode,
    });
    return;
  }
  const anchor = latestHold(items);
  const externalSignal = anchor ? await freshSignalSince(database, familyId, anchor) : false;
  const plan = planHourlyReview({ items, now, timeZone: context.timeZone, externalSignal });
  if (plan.skipModel) {
    summary.skipped += 1;
    return;
  }
  if (
    familyDecisionCapEnabled() &&
    !(await claimDecisionSlot(database, familyId, context.timeZone, now))
  ) {
    summary.decisionsCapped += 1;
    await audit(database, familyId, 'proactive_cadence_skipped', {
      reason: 'daily_decision_cap',
      mode,
    });
    return;
  }
  const offered = new Set(plan.candidates.map((candidate) => candidate.id));
  const { snapshot, textAuthors, textsRead } = await loadFamilySnapshot(database, {
    familyId,
    context,
    candidates: plan.candidates,
    candidateParents: [
      ...new Set(items.filter((item) => offered.has(item.id)).map((item) => item.parentUserId)),
    ],
    priorDecisions: plan.priorDecisions,
    mode,
    now,
  });
  const { decision, skipped, failure } = await deps.decide({
    snapshot,
    client: deps.client,
    familyId,
  });
  if (!decision) {
    summary.skipped += 1;
    // A call that failed or did not parse still handed the snapshot to the model. In
    // shadow the read mark goes on this row, so the same texts are not sent again next
    // hour: shadow keeps nothing from them, so nothing is lost. Live writes none: a
    // parent's pace request stays unread until a decision that can keep it has read it.
    const readInShadow = mode === 'shadow' && skipped !== null && SENT_TO_MODEL.includes(skipped);
    await audit(database, familyId, 'proactive_cadence_skipped', {
      reason: skipped,
      ...(readInShadow && textsRead ? { parentTextsRead: textsRead } : {}),
      mode,
    });
    // Under live the old path is gone. A decision that did not come back leaves the
    // lane queued and retried every hour, which is an outage unless #ops is told.
    // With the guards flag on, the run pages once at the end with the count, and a
    // billing-class miss stops the families still waiting.
    if (mode === 'live' && (skipped === 'model_failed' || skipped === 'unparsed')) {
      if (budget.guards) {
        budget.failures[skipped] += 1;
      } else {
        const page = deps.page ?? ((opsPage: OpsPage) => pageOps(database, opsPage));
        await page({ site: 'proactive_decider_failed', facts: { reason: skipped } });
      }
    }
    if (budget.guards && failure && abortsSendWindow(failure)) {
      budget.abort = failure;
    }
    return;
  }
  summary.decided += 1;
  // Model free text, written with parent texts and calendar titles in view: one bounded
  // line, and only on a held candidate row (mark). Never on an audit row, which is
  // immutable and outside the message retention sweep.
  const reason = boundedLine(decision.reason);

  const chosen = items.filter((item) => offered.has(item.id) && decision.itemIds.includes(item.id));
  // The batch decider read each line's words and age, and named the ones whose moment has
  // passed or that repeat another. What the parent asked for is not dropped on that word
  // alone: it stays open with the rest, as an unchosen drop does (rule #3).
  const dropIds = new Set(decision.dropItemIds ?? []);
  const staleOrRepeat = items.filter(
    (item) =>
      offered.has(item.id) &&
      dropIds.has(item.id) &&
      !chosen.includes(item) &&
      !item.parentRequested,
  );
  const unchosen = items.filter(
    (item) => offered.has(item.id) && !chosen.includes(item) && !staleOrRepeat.includes(item),
  );
  const hold = clampHold(decision.holdUntil, chosen, now, context.timeZone);
  const cadence = keptCadence(decision, mode, textAuthors, snapshot.parentTextsWithheld);
  // The decision row is where a cadence preference is kept (preference.ts), and the
  // reason it was not, by name. It also says whose texts it read (snapshot.ts), how many
  // it left unread past the bound, and why it read none when it was not allowed any.
  await audit(database, familyId, 'proactive_cadence_decision', {
    action: decision.action,
    itemIds: chosen.map((item) => item.id),
    unchosen: unchosen.map((item) => item.id),
    holdUntil: hold.holdUntil,
    ...(staleOrRepeat.length > 0 ? { dropped: staleOrRepeat.map((item) => item.id) } : {}),
    ...(hold.clamped ? { holdClamped: hold.clamped, askedHoldUntil: decision.holdUntil } : {}),
    ...(cadence ? { cadencePreference: cadence } : {}),
    ...(textsRead ? { parentTextsRead: textsRead } : {}),
    ...(snapshot.parentTextsCut ? { parentTextsCut: snapshot.parentTextsCut } : {}),
    ...(snapshot.parentTextsWithheld ? { parentTextsWithheld: snapshot.parentTextsWithheld } : {}),
    mode,
  });
  await mark(
    database,
    familyId,
    unchosen.map((item) => item.id),
    { status: 'held', reason: 'not_chosen', decision: null, holdUntil: null, now },
  );
  if (staleOrRepeat.length > 0) {
    const droppedIds = staleOrRepeat.map((item) => item.id);
    await mark(database, familyId, droppedIds, {
      status: 'dropped',
      reason: 'stale_or_repeat',
      decision: 'drop',
      holdUntil: null,
      now,
    });
    await audit(database, familyId, 'proactive_cadence_skipped', {
      reason: 'stale_or_repeat',
      itemIds: droppedIds,
      mode,
    });
    summary.dropped += staleOrRepeat.length;
  }

  if (chosen.length === 0) return;

  const ids = chosen.map((item) => item.id);
  if (decision.action === 'drop') {
    // What the parent asked for is not dropped on the model's word alone (rule #3). One
    // thing lets the drop stand: this review showed the decider a new text from the
    // parent who asked, so "they said it is handled" was its to judge from their own
    // words. That drop is kept under its own name. With no such text the code refuses
    // that part of the drop by name, and the decider sees it again.
    const asked = chosen.filter((item) => item.parentRequested);
    const answered = asked
      .filter((item) => textAuthors.includes(item.parentUserId))
      .map((item) => item.id);
    if (answered.length > 0) {
      await mark(database, familyId, answered, {
        status: 'dropped',
        reason: 'requested_drop_after_parent_text',
        decision: 'drop',
        holdUntil: null,
        now,
      });
      await audit(database, familyId, 'proactive_cadence_skipped', {
        reason: 'requested_drop_after_parent_text',
        itemIds: answered,
        mode,
      });
      summary.requestedDropped += 1;
    }
    const requested = asked.map((item) => item.id).filter((id) => !answered.includes(id));
    if (requested.length > 0) {
      await mark(database, familyId, requested, {
        status: 'held',
        reason: 'drop_refused_parent_requested',
        decision: 'drop',
        holdUntil: null,
        now,
      });
      await audit(database, familyId, 'proactive_cadence_held', {
        reason: 'drop_refused_parent_requested',
        itemIds: requested,
        mode,
      });
      summary.dropRefused += 1;
    }
    const droppable = chosen.filter((item) => !item.parentRequested).map((item) => item.id);
    if (droppable.length === 0) return;
    await mark(database, familyId, droppable, {
      status: 'dropped',
      reason: null,
      decision: 'drop',
      holdUntil: null,
      now,
    });
    summary.dropped += droppable.length;
    return;
  }
  if (decision.action === 'hold' && hold.clamped === 'no_time_left') {
    // Held past the last moment it could still be sent: no later review can send it, so it
    // is settled now under its own name rather than left to expire.
    await mark(database, familyId, ids, {
      status: 'dropped',
      reason: 'hold_past_last_send',
      decision: 'hold',
      holdUntil: null,
      now,
    });
    await captureAgentError({
      lane: 'proactive',
      reason: 'send_late',
      familyId,
      ...(ids[0] ? { incidentId: ids[0] } : {}),
      stage: 'hold_past_last_send',
    });
    await audit(database, familyId, 'proactive_cadence_skipped', {
      reason: 'hold_past_last_send',
      itemIds: ids,
      mode,
    });
    return;
  }
  if (decision.action === 'hold') {
    // A clock no `worthlessAfter` bounds would park what the parent asked for in the
    // waiting set, out of every review until then: the code holds it open instead, by
    // name, and the next review offers it again (hold.ts).
    const unbounded = hold.holdUntil !== null && !chosen.some((item) => item.worthlessAfter);
    const requested = unbounded
      ? chosen.filter((item) => item.parentRequested).map((item) => item.id)
      : [];
    if (requested.length > 0) {
      await mark(database, familyId, requested, {
        status: 'held',
        reason: 'hold_refused_parent_requested_unbounded',
        decision: 'hold',
        holdUntil: null,
        now,
      });
      await audit(database, familyId, 'proactive_cadence_held', {
        reason: 'hold_refused_parent_requested_unbounded',
        itemIds: requested,
        mode,
      });
      summary.holdRefused += 1;
    }
    const holdable = ids.filter((id) => !requested.includes(id));
    if (holdable.length === 0) return;
    await mark(database, familyId, holdable, {
      status: 'held',
      reason,
      decision: 'hold',
      holdUntil: hold.holdUntil,
      now,
    });
    summary.held += 1;
    return;
  }
  if (mode === 'shadow') {
    // A check-in in a mixed batch has no old path left. The rest of the batch is
    // still shadowed: lighting shadow must not start sending nudges.
    const checkIns = chosen.filter((item) => DECIDER_ONLY_KINDS.includes(item.kind));
    const rest = chosen.filter((item) => !DECIDER_ONLY_KINDS.includes(item.kind));
    if (rest.length > 0) {
      await mark(
        database,
        familyId,
        rest.map((item) => item.id),
        {
          status: 'shadowed',
          reason: null,
          decision: 'send_now',
          holdUntil: null,
          now,
        },
      );
      summary.shadowed += 1;
    }
    if (checkIns.length > 0) {
      await sendChosen(database, deps, {
        familyId,
        chosen: checkIns,
        now,
        summary,
        language: context.language,
        localNow: snapshot.localNow,
        timeZone: context.timeZone,
      });
    }
    return;
  }
  await sendChosen(database, deps, {
    familyId,
    chosen,
    now,
    summary,
    language: context.language,
    localNow: snapshot.localNow,
    timeZone: context.timeZone,
  });
}

/**
 * What the decision row says about a pace the decider heard. Live keeps its direction,
 * never the words, for the one parent whose new texts it read. The snapshot reads texts
 * only from the parent who owns every candidate, so that author is the owner and the pace
 * is never another parent's (rule #5). The snapshot also showed the owner's stored pace,
 * which the decider may restate with no new text. Anything not kept is named, never a
 * silent skip.
 */
function keptCadence(
  decision: DeciderDecision,
  mode: 'shadow' | 'live',
  textAuthors: readonly string[],
  withheld: FamilySnapshot['parentTextsWithheld'],
): CadencePreference | CadenceNotKept | null {
  const heard = decision.frequencyPreference;
  if (!heard) return null;
  if (mode === 'shadow') return 'not_written_shadow';
  if (withheld) return `not_written_${withheld}`;
  const [author] = textAuthors;
  if (author === undefined) return 'not_written_no_new_text';
  return cadencePreference(author, heard.direction);
}

/** Each class's own sent verb, so the trail reads a decider send as its sweep's. */
const SEND_VERB: Partial<Record<ProactiveSendKind, string>> = {
  nudge: 'proactive_nudge_sent',
  evening_check_in: 'evening_check_in_sent',
  co_parent_departed: 'co_parent_departure_notice_sent',
  travel_brief: 'travel_brief_sent',
  village_intro: 'village_intro_card_sent',
  followup: 'followup_activity_asked',
  plan_check_in: 'coach_plan_check_in_sent',
  activity_followup: 'activity_followup_sent',
  spot_open: 'watched_spot_opened_sent',
  email_alert: 'email_alert_sent',
  calendar_alert: 'calendar_alert_sent',
  duty_ask: 'proactive_cadence_sent',
};

/** The trail verb for one sent batch. A mixed batch stays the generic cadence send. */
function sendAuditVerb(items: readonly QueuedItem[]): string {
  const kinds = new Set(items.map((item) => item.kind));
  const [only] = kinds;
  if (kinds.size !== 1 || only === undefined) return 'proactive_cadence_sent';
  const fromPayload = payloadOf(items[0]?.payload)?.auditVerb;
  return fromPayload ?? SEND_VERB[only] ?? 'proactive_cadence_sent';
}

/**
 * What a class's own sweep does after its text leaves, done here for a decider send:
 * a travel brief closes its trip and the trips it overlaps (travel/sweep.ts).
 */
async function afterClassSend(
  database: Database,
  items: readonly QueuedItem[],
  channelMessageId: string,
  now: Date,
): Promise<void> {
  for (const item of items) {
    if (item.kind === 'travel_brief') {
      const tripId = tripIdFromBriefDedupeKey(item.dedupeKey);
      if (tripId === null) throw new Error('proactive review: a travel brief with no trip key');
      await closeBriefedTrip(database, { tripId, channelMessageId, now });
    }
    await applyCandidateAfterSend(database, {
      familyId: item.familyId,
      parentUserId: item.parentUserId,
      channelMessageId,
      payload: payloadOf(item.payload),
      now,
    });
  }
}

async function sendChosen(
  database: Database,
  deps: ProactiveReviewDeps,
  input: {
    familyId: string;
    chosen: QueuedItem[];
    now: Date;
    summary: ProactiveReviewSummary;
    /** The family's stored language tag, for the writer (VIL-393). */
    language?: string | null;
    /** The parent's wall clock from the snapshot, for the batch writer. */
    localNow?: string | null;
    /** The family's zone. "today" in a queued line is a day in this zone. */
    timeZone: string;
  },
): Promise<void> {
  const { familyId, now, summary } = input;
  const seated = await dropUnseated(database, familyId, input.chosen, now, summary);
  const unsent = await dropAlreadySent(database, familyId, seated, now, summary);
  const { kept: ready, clocks } = await dropClosedAsks(
    database,
    deps,
    familyId,
    unsent,
    now,
    summary,
  );
  const chosen = await holdSecondQuestions(database, familyId, ready, now, summary);
  if (chosen.length === 0) return;
  // Same-day email and calendar alerts — an event that starts before the next local
  // morning — send on their own path and never sit in this queue. What remains can
  // wait, so a flagged line holds the whole batch.
  const lineHold = await deps.lineHold(database);
  if (lineHold !== null) {
    await holdByName(database, familyId, chosen, lineHold, now);
    summary.held += 1;
    return;
  }

  const baseGate = onCheckbackClock(deps.buildGate(database), clocks);
  const byClass = queuedLineContentClassEnabled();
  const gate = byClass ? withCaregiverConsent(database, familyId, baseGate) : baseGate;
  const routes = byClass
    ? await classRoutes(database, deps, gate, { familyId, chosen, now })
    : [{ target: await deps.outboundTarget(database, familyId), items: chosen }];
  // A claimed group is one bubble for the household, so its one copy carries every
  // item routed to it and reaches every member: each of them is gated, and one refusal
  // holds the copy. Without a group each parent gets their own copy of their own items.
  const copies: Array<{
    parentUserId: string;
    items: QueuedItem[];
    members: string[];
    target: FamilyOutboundTarget;
  }> = [];
  for (const { target, items: routed } of routes) {
    const byParent = new Map<string, QueuedItem[]>();
    for (const item of routed) {
      byParent.set(item.parentUserId, [...(byParent.get(item.parentUserId) ?? []), item]);
    }
    const perParent = [...byParent.entries()].map(([parentUserId, items]) => ({
      parentUserId,
      items,
    }));
    if (target.channel === 'group') {
      const members = await groupCopyMembers(database, deps, familyId, target.chatId, routed);
      for (const copy of householdCopies(target, perParent)) {
        copies.push({ ...copy, items: routed, members, target });
      }
    } else {
      for (const copy of perParent) {
        copies.push({ ...copy, members: [copy.parentUserId], target });
      }
    }
  }

  const gated: Array<{
    parentUserId: string;
    items: QueuedItem[];
    members: string[];
    target: FamilyOutboundTarget;
    optOutFull: boolean;
  }> = [];
  for (const copy of copies) {
    const verdict = await gateCopy(database, gate, familyId, copy, now);
    if ('refused' in verdict) {
      const { reason, parentUserId } = verdict.refused;
      const holdUntil =
        reason === 'quiet_hours'
          ? quietHoursEnd(now, await gate.parentTimeZone(parentUserId))
          : undefined;
      await holdByName(database, familyId, copy.items, reason, now, { holdUntil, parentUserId });
      summary.held += 1;
      continue;
    }
    gated.push({
      parentUserId: copy.parentUserId,
      items: copy.items,
      members: copy.members,
      target: copy.target,
      optOutFull: verdict.optOutFull,
    });
  }
  if (gated.length === 0) return;

  // One text per distinct set of items: parents who share the same items share one
  // composition, and a parent is never texted about an item that is not theirs.
  // VIL-612 · a class that queued its own CTA, in the family's script, is sent as that
  // sentence. The writer must not rewrite it. A group copy is one bubble, and so is
  // any set of those sentences that still fits as a short note. A stack of calendar
  // openers, or a note past the length cap, is one bubble per line: joining them is
  // what put ten paragraphs on one phone (2026-12-07).
  const writtenFor = new Map<string, WriterResult>();
  const voiced: Array<(typeof gated)[number] & { message: string }> = [];
  for (const copy of gated) {
    const kept = await applyBatchShape(
      database,
      familyId,
      copy.items,
      now,
      input.timeZone,
      summary,
    );
    if (kept.length === 0) continue;
    // With the batch writer on, every line still going out is one text, the sweep's own
    // sentences included. Off, a sweep-written line in the family's script is sent as
    // written, and anything else (a nudge, a line in another script) goes to the writer.
    const batchWriter = proactiveBatchWriterEnabled();
    // VIL-572 · a parent's own copy is written in that parent's proactive language. The
    // household's one group copy stays in the family's.
    const language =
      copy.target.channel === 'group'
        ? (input.language ?? null)
        : await readParentLanguage(database, { familyId, parentUserId: copy.parentUserId });
    const inLanguage = (item: QueuedItem) => draftInFamilyLanguage(item.what, language);
    const paste = batchWriter
      ? []
      : kept.filter((item) => isVerbatimKind(item.kind) && inLanguage(item));
    const rewrite = batchWriter ? kept : kept.filter((item) => !paste.includes(item));
    for (const bubble of verbatimBubbles(paste)) {
      voiced.push({ ...copy, ...bubble });
    }
    if (rewrite.length === 0) continue;
    const distinct = new Map<string, ToolCandidate>();
    for (const item of rewrite) {
      const key = `${item.kind}\n${item.what}`;
      if (!distinct.has(key)) distinct.set(key, writerItem(item));
    }
    // A group copy is read by every member. The 1:1 thread is that parent's alone
    // (rule #5), so it is not material for a text the group will see.
    const recentTexts =
      proactiveNoRepeatEnabled() && copy.target.channel !== 'group'
        ? await recentAssistantTexts(database, {
            familyId,
            parentUserId: copy.parentUserId,
            now,
          })
        : [];
    const setKey = `${language ?? ''}\n\n${[...distinct.keys()].sort().join('\n\n')}${
      recentTexts.length > 0 ? `\n\n${recentTexts.join('\n')}` : ''
    }`;
    let written = writtenFor.get(setKey);
    if (!written) {
      written = await deps.compose({
        items: [...distinct.values()],
        client: deps.client,
        language,
        familyId,
        ...(recentTexts.length > 0 ? { recentTexts } : {}),
        ...(batchWriter && input.localNow ? { localNow: input.localNow } : {}),
      });
      writtenFor.set(setKey, written);
    }
    if ('skipped' in written) {
      if (written.skipped === 'repeat') {
        const itemIds = rewrite.map((item) => item.id);
        await mark(database, familyId, itemIds, {
          status: 'dropped',
          reason: 'repeat',
          decision: 'send_now',
          holdUntil: null,
          now,
        });
        await audit(database, familyId, 'proactive_cadence_skipped', {
          reason: 'repeat',
          itemIds,
          mode: 'live',
        });
        summary.dropped += rewrite.length;
        continue;
      }
      await holdByName(database, familyId, rewrite, `unvoiced:${written.skipped}`, now);
      summary.held += 1;
      continue;
    }
    const refusal = writerRefusal(written.message, rewrite, language);
    if (refusal !== null) {
      // The combined text is the stack, or the wrong script. An in-language line the
      // sweep already wrote can still go as its own bubble. The rest waits, by name.
      const fallback = rewrite.filter((item) => isVerbatimKind(item.kind) && inLanguage(item));
      const stuck = rewrite.filter((item) => !fallback.includes(item));
      for (const bubble of verbatimBubbles(fallback)) {
        voiced.push({ ...copy, ...bubble });
      }
      if (stuck.length > 0) {
        await holdByName(database, familyId, stuck, `unvoiced:${refusal}`, now);
        summary.held += 1;
      }
      continue;
    }
    voiced.push({ ...copy, items: rewrite, message: written.message });
  }

  const finalizer: SendFinalizerPorts = {
    recordSend: recordProactiveSend,
    audit: writeProactiveAudit,
    threadMessage: deps.threadMessage,
  };
  let firstMessageId: string | null = null;
  for (const copy of voiced) {
    const to = await deps.resolveSendablePhone(database, copy.parentUserId);
    if (!to) {
      await holdByName(database, familyId, copy.items, 'no_send_target', now);
      summary.held += 1;
      continue;
    }
    const body = withOptOut(copy.message, copy.optOutFull ? 'full' : 'short');
    // One email alert: the notice model's blank lines are the bubbles. A group of
    // alerts stays the one note shapeKatAlert already made. Other kinds stay one body.
    const only = copy.items.length === 1 ? copy.items[0] : undefined;
    const modelBubbles = only?.kind === 'email_alert' ? splitBlankLineBubbles(body) : [];
    const delivered = await deliverFamilyOutbound(database, {
      familyId,
      body,
      to,
      legacy: deps.transport,
      target: copy.target,
      fetch: deps.fetch,
      now,
      ...(modelBubbles.length >= 2 ? { bubbles: modelBubbles } : {}),
      pages: copy.items.flatMap((item) => (item.sourceUrl ? [item.sourceUrl] : [])),
    });
    if (delivered.status !== 'sent') {
      if (delivered.status === 'skipped') {
        await captureAgentError({
          lane: 'proactive',
          reason: 'send_failed',
          familyId,
          ...(copy.items[0] ? { incidentId: copy.items[0].id } : {}),
          stage: 'send',
          // The transport capture already paged this refusal. not_configured
          // does not page, and must not page once per family from here either.
          paged: true,
        });
      }
      await holdByName(database, familyId, copy.items, deliveryHold(delivered.reason), now);
      summary.held += 1;
      continue;
    }
    const covered = copy.items;
    const coveredIds = covered.map((item) => item.id);
    const labels = [...new Set(covered.map((item) => item.why))];
    // The sweep's own verb, so the trail reads a decider send the same way.
    const messageId = await finalizeProactiveSend(database, finalizer, {
      familyId,
      recipientUserId: copy.parentUserId,
      channel: delivered.channel === 'imessage' ? 'imessage' : 'sms',
      providerMessageId: delivered.providerMessageId,
      providerChatId: delivered.chatId,
      sentAt: now,
      items: covered,
      composed: copy.message,
      audit: {
        actionTaken: sendAuditVerb(covered),
        after: {
          ...(labels.length === 1 ? { kind: labels[0] } : {}),
          kinds: labels,
          itemIds: coveredIds,
          mode: 'live',
        },
      },
    });
    if (firstMessageId === null) firstMessageId = messageId;
    await afterClassSend(database, covered, messageId, now);
    if (covered.some((item) => item.kind === 'evening_check_in')) {
      // The ask clock starts when the text leaves, not when it was queued. A review
      // that holds tonight does not count as an ask.
      await recordCheckInAsk(database, { familyId, silentStreak: 0, now });
    }
    await mark(database, familyId, coveredIds, {
      status: 'sent',
      reason: null,
      decision: 'send_now',
      holdUntil: null,
      now,
    });
    summary.sent += 1;
  }
  if (firstMessageId !== null) {
    await deps.fulfillCommitment(database, {
      familyId,
      kind: 'first_find',
      channelMessageId: firstMessageId,
      now,
    });
  }
  await alertVolume(database, familyId, now);
}

/**
 * Refusals that say a member may not be texted at all. A group copy stopped by one would
 * never leave, so its lines take their own parent's 1:1. Every other refusal lifts on its
 * own, and the copy waits for it.
 */
const MEMBER_NOT_TEXTABLE: readonly ProactiveHoldReason[] = ['not_enrolled', 'no_watch_consent'];

/**
 * VIL-776 · where each chosen line goes. A line goes to the claimed group only when the
 * group-audience rule admits the class its sweep stored, asked against the chat as it is
 * now, and everyone in it may be texted; every other line, a line with no class among
 * them, takes the family's target with no class, which is 1:1, and so does every line of a
 * household with a teen. Lines the group may hear share its one bubble.
 */
async function classRoutes(
  database: Database,
  deps: ProactiveReviewDeps,
  gate: OutboundGatePorts,
  input: { familyId: string; chosen: readonly QueuedItem[]; now: Date },
): Promise<Array<{ target: FamilyOutboundTarget; items: QueuedItem[] }>> {
  const { familyId, chosen, now } = input;
  const listChatHandles: ListChatHandles = (read) =>
    listLinqParticipantHandles({ ...read, fetch: deps.fetch });
  const children = await database
    .select({ id: schema.children.id, dateOfBirth: schema.children.dateOfBirth })
    .from(schema.children)
    .where(eq(schema.children.familyId, familyId));
  // The stored class is hours or days old and names no child, so nothing here can show that
  // a line is not about a child who is a teen by now (rule #1).
  const classed =
    teenChildIds(children, now).size > 0 ? [] : chosen.filter((item) => item.contentClass !== null);
  let group: Extract<FamilyOutboundTarget, { channel: 'group' }> | null = null;
  const admitted = new Set<ContentClass>();
  for (const contentClass of new Set(classed.map((item) => item.contentClass))) {
    if (contentClass === null) continue;
    const target = await deps.outboundTarget(database, familyId, { contentClass, listChatHandles });
    if (target.channel !== 'group') continue;
    group = target;
    admitted.add(contentClass);
  }
  const routes: Array<{ target: FamilyOutboundTarget; items: QueuedItem[] }> = [];
  let toParents = [...chosen];
  if (group !== null) {
    const heard = classed.filter((item) => item.contentClass && admitted.has(item.contentClass));
    const members = await groupCopyMembers(database, deps, familyId, group.chatId, heard);
    const verdict = await gateCopy(database, gate, familyId, { members, items: heard }, now);
    if ('refused' in verdict && MEMBER_NOT_TEXTABLE.includes(verdict.refused.reason)) {
      console.info(
        { familyId, reason: verdict.refused.reason, items: heard.length },
        'proactive review: someone in the group may not be texted - its lines go 1:1',
      );
    } else {
      routes.push({ target: group, items: heard });
      toParents = chosen.filter((item) => !heard.includes(item));
    }
  }
  if (toParents.length > 0) {
    routes.push({ target: await deps.outboundTarget(database, familyId), items: toParents });
  }
  return routes;
}

/** Everyone one group bubble reaches: each of them is gated before it leaves. */
async function groupCopyMembers(
  database: Database,
  deps: ProactiveReviewDeps,
  familyId: string,
  chatId: string,
  items: readonly QueuedItem[],
): Promise<string[]> {
  const seats = await deps.loadRecipients(database, familyId);
  return [
    ...new Set([
      ...seats.map((seat) => seat.parentUserId),
      ...items.map((item) => item.parentUserId),
      ...(await chatMemberUserIds(database, chatId)),
    ]),
  ];
}

/**
 * A caregiver in the group is gated by the consent they gave, `caregiver_scoped_messages`
 * for this household and their seat's role: they hold no watch answer and never will. A
 * parent's answer stays the watch answer.
 */
function withCaregiverConsent(
  database: Database,
  familyId: string,
  gate: OutboundGatePorts,
): OutboundGatePorts {
  return {
    ...gate,
    watchConsentGranted: async (userId) => {
      const role = await caregiverRoleOf(database, familyId, userId);
      if (role === null) return gate.watchConsentGranted(userId);
      const [latest] = await database
        .select({
          granted: schema.consentRecords.granted,
          revokedAt: schema.consentRecords.revokedAt,
        })
        .from(schema.consentRecords)
        .where(
          and(
            eq(schema.consentRecords.userId, userId),
            eq(schema.consentRecords.familyId, familyId),
            eq(schema.consentRecords.consentType, 'caregiver_scoped_messages'),
            eq(schema.consentRecords.consentScope, `caregiver:${role}`),
          ),
        )
        .orderBy(desc(schema.consentRecords.grantedAt), desc(schema.consentRecords.id))
        .limit(1);
      return latest?.granted === true && latest.revokedAt === null;
    },
  };
}

async function caregiverRoleOf(
  database: Database,
  familyId: string,
  userId: string,
): Promise<CaregiverRole | null> {
  const [seat] = await database
    .select({ role: schema.familyMembers.role })
    .from(schema.familyMembers)
    .where(
      and(eq(schema.familyMembers.familyId, familyId), eq(schema.familyMembers.userId, userId)),
    )
    .limit(1);
  return seat && isCaregiverRole(seat.role) ? seat.role : null;
}

/** A stored class this build knows, or null: an unknown value is never read as a class. */
function storedContentClass(value: string | null): ContentClass | null {
  if (value === null || !(CONTENT_CLASSES as readonly string[]).includes(value)) return null;
  return value as ContentClass;
}

/**
 * Every Hale user still in the chat. The recipient list drops a parent whose own 1:1
 * line is revoked, but a 1:1 STOP does not take their seat in the group, so the chat's
 * roster is who the bubble actually reaches.
 */
async function chatMemberUserIds(database: Database, chatId: string): Promise<string[]> {
  const rows = await database
    .select({
      userId: schema.linqGroupRosterMembers.userId,
      knownUserId: schema.linqGroupRosterMembers.knownUserId,
    })
    .from(schema.linqGroupRosterMembers)
    .where(
      and(
        eq(schema.linqGroupRosterMembers.chatId, chatId),
        notInArray(schema.linqGroupRosterMembers.status, GONE),
      ),
    );
  return rows.flatMap((row) =>
    [row.userId, row.knownUserId].filter((id): id is string => id !== null),
  );
}

function latestHold(items: readonly OpenCandidate[]): Date | null {
  const times = items
    .filter((item) => item.status === 'held' && item.decidedAt !== null)
    .map((item) => Date.parse(item.decidedAt as string));
  if (times.length === 0) return null;
  return new Date(Math.max(...times));
}

/**
 * A parent reply, a Gmail offer, a household occasion, a calendar edit, or a status
 * webhook for Hale's sending line since `since`.
 */
async function freshSignalSince(
  database: Database,
  familyId: string,
  since: Date,
): Promise<boolean> {
  const [inbound] = await database
    .select({ id: schema.channelMessages.id })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, familyId),
        eq(schema.channelMessages.direction, 'in'),
        gte(schema.channelMessages.createdAt, since),
      ),
    )
    .limit(1);
  if (inbound) return true;
  const [mail] = await database
    .select({ id: schema.emailAlertOffers.id })
    .from(schema.emailAlertOffers)
    .where(
      and(
        eq(schema.emailAlertOffers.familyId, familyId),
        gte(schema.emailAlertOffers.createdAt, since),
      ),
    )
    .limit(1);
  if (mail) return true;
  const [occasion] = await database
    .select({ id: schema.familyEvents.id })
    .from(schema.familyEvents)
    .where(
      and(
        eq(schema.familyEvents.familyId, familyId),
        householdFamilyEvent(),
        gte(schema.familyEvents.createdAt, since),
      ),
    )
    .limit(1);
  if (occasion) return true;
  const [calendar] = await database
    .select({ eventId: schema.calendarEventSnapshots.eventId })
    .from(schema.calendarEventSnapshots)
    .innerJoin(
      schema.integrations,
      eq(schema.calendarEventSnapshots.integrationId, schema.integrations.id),
    )
    .where(
      and(
        eq(schema.integrations.familyId, familyId),
        gte(schema.calendarEventSnapshots.updatedAt, since),
      ),
    )
    .limit(1);
  if (calendar) return true;
  const sendingLine = sendingLineE164();
  if (sendingLine === null) return false;
  const [line] = await database
    .select({ phoneNumber: schema.linqLineHealth.phoneNumber })
    .from(schema.linqLineHealth)
    .where(
      and(
        eq(schema.linqLineHealth.phoneNumber, sendingLine),
        gte(schema.linqLineHealth.updatedAt, since),
      ),
    )
    .limit(1);
  return line !== undefined;
}

/** An alert, not a cap: the send already left. */
async function alertVolume(database: Database, familyId: string, now: Date): Promise<void> {
  const [row] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, familyId),
        eq(schema.channelMessages.direction, 'out'),
        gte(schema.channelMessages.createdAt, new Date(now.getTime() - DAY_MS)),
      ),
    );
  const count = row?.count ?? 0;
  if (!volumeIsUnusual(count)) return;
  console.error({ familyId, count }, 'proactive cadence: unusual family volume');
  await postOpsSlack(
    `Proactive volume alert: one family has ${count} outbound texts in 24h. This is an alert, not a cap.`,
  );
}
