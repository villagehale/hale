import { retryOnceOnConnectionError } from '@hale/db';
import {
  type DeepResearchPayload,
  type QueueCreateOptions,
  approvedActionPayloadSchema,
  channelMessageReceivedPayloadSchema,
  channelSendJobPayloadSchema,
  createQueueWithPolicy,
  deepResearchPayloadSchema,
  ingestedEventPayloadSchema,
  rerankJobPayloadSchema,
} from '@hale/tools-contracts';
import {
  defaultExecuteApprovedDeps,
  executeApprovedAction,
  runOrchestrator,
} from '@hale/worker/orchestrator';
import PgBoss from 'pg-boss';
import { captureAgentError, thrownCause } from '~/lib/analytics/server-capture';
import {
  DEEP_RESEARCH_BATCH_SIZE,
  DEEP_RESEARCH_BUDGET_MS,
  DEEP_RESEARCH_DLQ,
  DEEP_RESEARCH_EXPIRE_SECONDS,
  DEEP_RESEARCH_QUEUE,
  DEEP_RESEARCH_RETRY,
} from '~/lib/channel/activity/deep-queue';
import { dispatchAutonomyNotices } from '~/lib/channel/autonomy/dispatch';
import { autonomyNoticePorts } from '~/lib/channel/autonomy/ports';
import {
  CHANNEL_MESSAGE_RECEIVED_BATCH_SIZE,
  CHANNEL_MESSAGE_RECEIVED_DLQ,
  CHANNEL_MESSAGE_RECEIVED_EXPIRE_SECONDS,
  CHANNEL_MESSAGE_RECEIVED_POLICY,
  CHANNEL_MESSAGE_RECEIVED_QUEUE,
  CHANNEL_MESSAGE_RECEIVED_RETRY,
  CHANNEL_SEND_DLQ,
  CHANNEL_SEND_QUEUE,
  CHANNEL_SEND_RETRY,
  SEND_RETRIES_EXHAUSTED,
  TURN_CUTOVER_RETRY,
  TURN_EXPIRED_UNANSWERED,
} from '~/lib/channel/config';
import type { ChannelMessageReceivedJob } from '~/lib/channel/inbound-route';
import { finishLinqIntakeEvent } from '~/lib/channel/linq/intake-event';
import { type LinqIntakeTurnJob, linqIntakeTurnPayloadSchema } from '~/lib/channel/linq/intake-job';
import type { LoopMessage } from '~/lib/channel/types';
import { POLICY_VERSION } from '~/lib/consent';
import {
  bindInboundQueue,
  countDueWithFreeKey,
  inboundRaceIds,
  inboundRaceStillOpen,
  retuneJobRetry,
  runningDeploymentId,
} from '~/lib/cron/singleton-fetch';
import { startBoss } from '~/lib/pg-boss-start';
import { queueSchema } from '~/lib/preview/family-scope';

/**
 * Serverless drain of the two HOT worker queues — `events.ingested` and
 * `actions.approved` — running the orchestrator pipeline from the Vercel
 * `/api/cron/drain` cron (functions in yul1). Without this, jobs enqueued by
 * the accept and approve routes would never be consumed, so "add to my week"
 * would silently do nothing.
 *
 * Every orchestrator gate is preserved because we reuse runOrchestrator /
 * executeApprovedAction verbatim (rule #3 reviewer tool-coverage, #7 spending
 * cap, #1 teen-redaction, #6 audit, plus agent_runs telemetry) — this module is
 * only the queue-drain shell around them.
 *
 * The other periodic queues (memory.inference / digest / discovery) are already
 * their own Vercel crons and are deliberately NOT touched here.
 */

const EVENTS_QUEUE = 'events.ingested';
const ACTIONS_QUEUE = 'actions.approved';
/** Acknowledge already queued rerank jobs without rebuilding the retired catalog. */
const RERANK_QUEUE = 'village.rerank';

/**
 * The queue-policy invariant (audit P0-3): NO queue rides pg-boss defaults, so each of
 * the drain's queues dead-letters somewhere this plan CONSUMES. Data values, like the
 * queue names above them.
 */
const EVENTS_DLQ = 'events.ingested.dead';
const ACTIONS_DLQ = 'actions.approved.dead';
const RERANK_DLQ = 'village.rerank.dead';

/**
 * Explicit retry for the three orchestrator-bound queues. pg-boss's ATTEMPT COUNT (two
 * retries) is kept on purpose — these handlers' idempotency is checkpoint-based
 * (dedup-hash / approvable-state / unchanged-candidate short-circuits), and more
 * at-least-once deliveries is not what any of them wants — but the default ZERO SECONDS
 * between attempts is the audit's bug shape: all three attempts burned inside the same
 * transient blip. Fifteen seconds doubling once spaces them across drain ticks instead.
 */
const HOT_QUEUE_RETRY = { retryLimit: 2, retryDelay: 15, retryBackoff: true } as const;

/** The log outcome for a job that spent every retry on a queue whose dead letter owes
 * nothing more than a count (the ledger-owing one is channel.send — see
 * {@link SEND_RETRIES_EXHAUSTED}). A DATA value: telemetry counts it. */
export const JOB_RETRIES_EXHAUSTED = 'job_retries_exhausted';

/**
 * Per-job expiry, ABOVE the longest a fetched job can legitimately still be running
 * (audit P1-4). Set on queue creation AND mirrored on the producer send.
 *
 * The old 180s was justified as "a killed pipeline re-queues in ~3min" — but pg-boss
 * expiry cannot tell killed from slow, and 180s is INSIDE a live turn's real
 * wall-time: prod coach-channel-sms p95 was 73.2s with a known 120s+ server-tool
 * tail, and a drain run marks a whole batch (up to {@link BATCH_SIZE}) active at
 * fetch then works it sequentially, so a job's active-but-unstarted wait alone can
 * approach the run's 700s budget. An expiry inside that envelope had pg-boss
 * re-offering turns that were STILL RUNNING — the amplifier behind every double-reply
 * seam in the P1-4 audit.
 *
 * 900s is just past the one hard ceiling the platform enforces: a drain invocation
 * dies at maxDuration 800s, and every job is fetched after the invocation starts, so
 * no job can be live past 800s of active time. Above that line, an expiry redelivery
 * can only ever be a KILLED job. The price is killed-crash recovery in up to ~15min
 * (expiry + the queue-maintenance tick) instead of ~3 — the founder's standing trade:
 * a duplicate reply to a live parent is worse than a slow retry of a dead one.
 */
export const HOT_QUEUE_EXPIRE_SECONDS = 900;

/** Bound a single drain run so it stays well under maxDuration 800 and can never
 * block the next tick. Each batch is fetched, processed, then the budget is
 * re-checked before fetching the next. */
const BATCH_SIZE = 10;

/**
 * The inbound queue is claimed one turn at a time ({@link CHANNEL_MESSAGE_RECEIVED_BATCH_SIZE}).
 *
 * pg-boss 10.4.2's own fetch gates a singleton key only inside the fetched batch, so a
 * one-row window that landed on a held key used to come back empty (2026-09-17). The
 * production boss does not use that fetch for this queue: singleton-fetch.ts skips held
 * keys before it claims, so a one-row claim takes the oldest FREE parent. Claiming one at
 * a time is what keeps a claimed job `active` only while its own turn runs, which is the
 * premise of the 180s expiry every drain sweeps before it fetches. A batch fetched ahead
 * of its turns aged the unstarted ones into that sweep.
 *
 * A kicked run no longer lives only as long as the kick (route.ts answers 202 and works in
 * after()), so a burst of turns finishes inside maxDuration. The wall-clock budget is
 * checked before every inbound turn.
 */
const WALL_CLOCK_BUDGET_MS = 700_000;

/**
 * The slice `channel.send` drains under before anything else runs (G7).
 *
 * It is a SLICE, not a priority: a share big enough that a normal outbound backlog
 * clears in the same tick it was enqueued, small enough that a stuck send queue can
 * never become the new thing starving the parent whose text is waiting behind it.
 * Both directions are pinned by test.
 */
const CHANNEL_SEND_BUDGET_MS = 120_000;

/** The minimal pg-boss surface the drain loop uses — injected so the
 * fetch/complete/fail/expiry control flow is unit-testable without a live
 * pg-boss (rule #8: this fakes the QUEUE, never the LLM). */
export interface DrainBoss {
  createQueue(name: string, options?: QueueCreateOptions): Promise<void>;
  /** The convergence half of the queue-policy pair — create_queue is ON CONFLICT DO
   * NOTHING, so update is what moves a queue that already exists off pg-boss defaults. */
  updateQueue(name: string, options?: QueueCreateOptions): Promise<void>;
  fetch<T>(name: string, options: { batchSize: number }): Promise<Array<{ id: string; data: T }>>;
  complete(name: string, id: string): Promise<void>;
  fail(name: string, id: string, data: object): Promise<void>;
  /**
   * Rewrite one active job's retry columns before `fail` copies them. A
   * `turn_timeout` uses this so the deadline miss retries in minutes. Absent is
   * logged by name (rule #11); the fail still happens, on the queue's own window.
   */
  retuneRetry?(
    name: string,
    id: string,
    retry: { retryLimit: number; retryDelay: number; retryBackoff: boolean },
  ): Promise<number>;
  /**
   * Fail or retry active jobs whose expire_in has elapsed, and return how many
   * inbound jobs were in that state. pg-boss only does this from maintain();
   * the drain calls it itself so a stuck turn does not wait on
   * /api/cron/queue-maintenance (VIL-535).
   */
  expire(): Promise<number>;
  /**
   * Jobs an inbound kick must not treat as an empty queue. With no ids: the
   * peer that just claimed, or a row due within a couple of seconds. With ids:
   * which of those are still open. Absent on the test boss, which then returns
   * on an empty fetch the way it always has.
   */
  inboundRace?(queue: string, holding?: readonly string[]): Promise<string[]>;
  /**
   * Due jobs on this queue whose singleton key is free. Absent on the test
   * boss. The production drain uses it after a turn releases its key, so a
   * fetch that came back empty while a text is waiting is tried again.
   */
  dueInbound?(queue: string): Promise<number>;
}

export interface DrainHandlers {
  runOrchestrator: typeof runOrchestrator;
  executeApprovedAction: typeof executeApprovedAction;
  /** Page #ops for an approval that spent every retry. Bound to a db by the caller; a
   * throw re-queues the dead-letter job. */
  approvedActionDead: (actionId: string) => Promise<void>;
  /** Materialize one family's feed rank (upsertFeedRank), bound to a db by the
   * caller — injected so the drain loop is testable without a real ranker/db. */
  rerank: (familyId: string) => Promise<void>;
  /** Dispatch one loop message through the channel seam (consent/quiet/cap/dedupe/
   * ledger), bound to a db + the real adapters by the caller. A transient channel
   * error throws so the job re-queues; a permanent one records a failed row and
   * completes. Injected so the drain loop is testable without a live provider. */
  channelSend: (message: LoopMessage) => Promise<void>;
  /** Record the abandonment of a channel.send job that spent every retry: a terminal
   * `failed` channel_messages row named send_retries_exhausted plus its paired
   * analytics event (dispatch.ts recordAbandonedDispatch) — a ledger row, never a
   * log-only grave (rule #11). Bound to a db by the caller; a throw re-queues the
   * dead-letter job, so a DB blip cannot lose the abandonment record either. */
  channelSendDead: (message: LoopMessage) => Promise<void>;
  /** Route one inbound text through C1 (VIL-220), bound to a db + the real ports by
   * the caller. A throw re-queues the job; the parent's message is already durably on
   * the ledger, so a retry re-reads it rather than losing it. Injected so the drain
   * loop is testable without a transport, a model, or a db. */
  channelMessage: (job: ChannelMessageReceivedJob) => Promise<void>;
  /**
   * VIL-945 — a Linq delivery the webhook only stored. Same queue as
   * channelMessage, a different payload. Optional so a drain test that never
   * fetches one can omit it. A job that arrives without it throws, which
   * retries, rather than dropping the text.
   */
  linqIntake?: (job: LinqIntakeTurnJob) => Promise<void>;
  /**
   * Close the stored event when that turn spent every retry. Sends nothing.
   * Optional: a missing one is logged `skipped_not_configured` and the dead
   * letter still completes.
   */
  linqIntakeDead?: (job: LinqIntakeTurnJob) => Promise<void>;
  /**
   * The ids of the texts folded into an inbound turn (router/burst.ts), read when that
   * turn dead-letters. Their own jobs already stopped at `folded`, so the dead letter's
   * log line is the one place that can still name them. Ids only, never a body.
   */
  foldedInto: (input: { familyId: string; channelMessageId: string }) => Promise<readonly string[]>;
  /**
   * Keep ONE activity promise, now — three concurrent research legs, an Opus merge and
   * an adversarial refutation, bound to a db by the caller.
   *
   * IT NEVER THROWS FOR A BUSINESS OUTCOME. Every way this job can decline to send is a
   * named outcome (deep-job.ts `DeepJobOutcome`), and a promise it did not keep is still
   * OPEN for the hourly sweep — so a throw here means an infrastructure fault and a
   * redelivery is the right answer to it, which is exactly what `boss.fail` buys.
   */
  deepResearch: (job: DeepResearchPayload) => Promise<void>;
  /**
   * Send any turn-on or on-its-own text this family is now owed. A throw is logged
   * and does not fail the approval job: the grant row stays the obligation and the
   * morning sweep still owes the text.
   */
  autonomyNotices: (familyId: string) => Promise<void>;
  /**
   * VIL-662 · after a calendar_move / calendar_cancel from a team-schedule
   * email executes, re-anchor reminders and text the driver. Optional so a
   * drain test that does not care can omit it.
   */
  teamScheduleEffects?: (actionId: string, familyId: string) => Promise<void>;
}

export interface DrainDeps {
  boss: DrainBoss;
  handlers: DrainHandlers;
  log: Pick<Console, 'info' | 'error'>;
  now: () => number;
  /**
   * Page Slack #ops when an inbound turn lands on the dead letter. Optional
   * only so a test can omit it; a run without it logs `skipped_not_configured`
   * and still completes the job. Production wires {@link noteDeadLetteredTurn}.
   * A throw from this must not change the dead-letter outcome.
   */
  pageExpiredTurn?(input: {
    jobId: string;
    familyId: string;
    channelMessageId: string;
  }): Promise<void>;
}

export interface DrainSummary {
  processed: number;
  failed: number;
  dropped: number;
  /** Inbound jobs found active past their expiry, then reaped, before this run
   * fetched. Zero means the sweep looked and found none. */
  expiredActive: number;
}

/**
 * Drive one `events.ingested` job through the orchestrator. A schema-invalid
 * payload is dropped and completed — it can never become valid on a retry, so
 * failing it would only spin pg-boss's retry loop. A handler throw is
 * propagated so the caller fails (not completes) the job — at-least-once
 * redelivery then re-runs it, and the orchestrator's own dedup-hash checkpoint
 * makes that re-run idempotent (no double draft / audit row).
 */
async function processIngestedJob(
  deps: DrainDeps,
  job: { id: string; data: unknown },
): Promise<'processed' | 'dropped'> {
  const parsed = ingestedEventPayloadSchema.safeParse(job.data);
  if (!parsed.success) {
    deps.log.error(
      { queue: EVENTS_QUEUE, jobId: job.id, issues: parsed.error.issues },
      'drain: events.ingested payload failed contract validation — dropping',
    );
    return 'dropped';
  }
  await deps.handlers.runOrchestrator(parsed.data);
  try {
    await deps.handlers.autonomyNotices(parsed.data.family_id);
  } catch (err) {
    deps.log.error(
      {
        err: err instanceof Error ? err.constructor.name : 'unknown',
        familyId: parsed.data.family_id,
      },
      'drain: autonomy notice dispatch failed; the morning sweep still owes the text',
    );
  }
  return 'processed';
}

/** Drive one `actions.approved` job into execution. Same drop-don't-throw policy
 * for a schema-invalid payload; executeApprovedAction itself drops (never
 * throws) a non-approvable action, so a re-run after expiry is idempotent. */
async function processApprovedJob(
  deps: DrainDeps,
  job: { id: string; data: unknown },
): Promise<'processed' | 'dropped'> {
  const parsed = approvedActionPayloadSchema.safeParse(job.data);
  if (!parsed.success) {
    deps.log.error(
      { queue: ACTIONS_QUEUE, jobId: job.id, issues: parsed.error.issues },
      'drain: actions.approved payload failed contract validation — dropping',
    );
    return 'dropped';
  }
  await deps.handlers.executeApprovedAction({
    actionId: parsed.data.action_id,
    familyId: parsed.data.family_id,
    approvedBy: parsed.data.approved_by,
    policyVersion: POLICY_VERSION,
  });
  try {
    await deps.handlers.teamScheduleEffects?.(parsed.data.action_id, parsed.data.family_id);
  } catch (err) {
    deps.log.error(
      {
        err: err instanceof Error ? err.constructor.name : 'unknown',
        familyId: parsed.data.family_id,
      },
      'drain: team schedule effects failed; reminders and the driver text are still owed',
    );
  }
  try {
    await deps.handlers.autonomyNotices(parsed.data.family_id);
  } catch (err) {
    deps.log.error(
      {
        err: err instanceof Error ? err.constructor.name : 'unknown',
        familyId: parsed.data.family_id,
      },
      'drain: autonomy notice dispatch failed; the morning sweep still owes the text',
    );
  }
  return 'processed';
}

/** Drive one `village.rerank` job into background rank materialization. Same
 * drop-don't-throw policy for a schema-invalid payload; upsertFeedRank itself
 * short-circuits an unchanged candidate set (no model call, rule #7), so a re-run
 * after expiry is idempotent and free when nothing changed. */
async function processRerankJob(
  deps: DrainDeps,
  job: { id: string; data: unknown },
): Promise<'processed' | 'dropped'> {
  const parsed = rerankJobPayloadSchema.safeParse(job.data);
  if (!parsed.success) {
    deps.log.error(
      { queue: RERANK_QUEUE, jobId: job.id, issues: parsed.error.issues },
      'drain: village.rerank payload failed contract validation — dropping',
    );
    return 'dropped';
  }
  await deps.handlers.rerank(parsed.data.family_id);
  return 'processed';
}

/** Drive one `channel.send` job into the loop dispatch. Same drop-don't-throw
 * policy for a schema-invalid payload. A handler throw (transient channel error)
 * propagates → boss.fail → redelivery with backoff; a permanent failure records a
 * `failed` ledger row and returns, so the job completes and does not retry. The
 * dedupe key makes a redelivery idempotent (a re-drain can never double-send). */
async function processChannelSendJob(
  deps: DrainDeps,
  job: { id: string; data: unknown },
): Promise<'processed' | 'dropped'> {
  const parsed = channelSendJobPayloadSchema.safeParse(job.data);
  if (!parsed.success) {
    deps.log.error(
      { queue: CHANNEL_SEND_QUEUE, jobId: job.id, issues: parsed.error.issues },
      'drain: channel.send payload failed contract validation — dropping',
    );
    return 'dropped';
  }
  await deps.handlers.channelSend(parsed.data);
  return 'processed';
}

/**
 * Drive one inbound text through the router (VIL-220 · C1). Same drop-don't-throw
 * policy for a schema-invalid payload.
 *
 * A handler throw propagates → boss.fail → redelivery. That is safe to retry because
 * the payload carries only POINTERS: the parent's message is on the channel_messages
 * row A3 wrote, so a re-run re-reads the same text rather than losing it.
 *
 * IT IS ALSO THE DEFER ARC'S ENGINE. The router deliberately throws when the model API
 * is unreachable, or when the turn deadline fires (router/route.ts TurnDeferred),
 * precisely so this fails rather than completes: a retried turn is how a parent gets
 * a real answer once the provider is back or the connections are free. A deadline
 * abort cancels the in-flight queries before this throw, so the re-drive does not
 * inherit them. The retry ceiling and the backoff that shape that wait live with
 * the queue definition (channel/config.ts).
 *
 * The re-drive used to leave two visible artifacts — a duplicated `messages` row for the
 * parent's turn, and a re-sent reply. Both are closed by the router's turn ledger
 * (router/turn-ledger.ts), which keys on the inbound message id and is what makes it
 * safe to retry a turn eight times rather than twice.
 */
async function processChannelMessageJob(
  deps: DrainDeps,
  job: { id: string; data: unknown },
): Promise<'processed' | 'dropped'> {
  const intake = linqIntakeTurnPayloadSchema.safeParse(job.data);
  if (intake.success) {
    if (!deps.handlers.linqIntake) {
      deps.log.error(
        {
          queue: CHANNEL_MESSAGE_RECEIVED_QUEUE,
          jobId: job.id,
          outcome: 'linq_intake_unwired',
        },
        'drain: linq intake handler is not configured',
      );
      throw new Error('drain: linq intake handler is not configured');
    }
    await deps.handlers.linqIntake(intake.data);
    return 'processed';
  }
  const parsed = channelMessageReceivedPayloadSchema.safeParse(job.data);
  if (!parsed.success) {
    deps.log.error(
      { queue: CHANNEL_MESSAGE_RECEIVED_QUEUE, jobId: job.id, issues: parsed.error.issues },
      'drain: channel.message.received payload failed contract validation — dropping',
    );
    return 'dropped';
  }
  // A job queued before the bit existed has no `in_group`; it is passed on as unknown
  // (VIL-463), never as a 1:1 turn. Not a no-op: the schema's `in_group` is optional and
  // the job's is REQUIRED (`boolean | undefined`), so the key is written out explicitly.
  await deps.handlers.channelMessage({ ...parsed.data, in_group: parsed.data.in_group });
  return 'processed';
}

/**
 * Drive one question-time deep pass. Same drop-don't-throw policy for a schema-invalid
 * payload.
 *
 * A handler throw propagates → boss.fail → redelivery, and that is safe for the reason
 * the inbound turn's is: the payload carries only a POINTER. The handler re-reads the
 * commitment and finds it closed if the promise was kept in the meantime, so a redelivery
 * after a successful send drops rather than texting a parent twice.
 */
async function processDeepResearchJob(
  deps: DrainDeps,
  job: { id: string; data: unknown },
): Promise<'processed' | 'dropped'> {
  const parsed = deepResearchPayloadSchema.safeParse(job.data);
  if (!parsed.success) {
    deps.log.error(
      { queue: DEEP_RESEARCH_QUEUE, jobId: job.id, issues: parsed.error.issues },
      'drain: deep.research payload failed contract validation — dropping',
    );
    return 'dropped';
  }
  await deps.handlers.deepResearch(parsed.data);
  return 'processed';
}

/** The texts folded into a dead turn, or `lookup_failed` by name: the dead letter
 * completes either way, and must not re-queue over a log line. */
async function foldedIntoExpiredTurn(
  deps: DrainDeps,
  jobId: string,
  data: { family_id: string; channel_message_id: string },
): Promise<readonly string[] | 'lookup_failed'> {
  try {
    return await deps.handlers.foldedInto({
      familyId: data.family_id,
      channelMessageId: data.channel_message_id,
    });
  } catch (err) {
    deps.log.error(
      {
        queue: CHANNEL_MESSAGE_RECEIVED_DLQ,
        jobId,
        err: err instanceof Error ? err.name : 'unknown',
      },
      'drain: could not read the texts folded into an expired turn',
    );
    return 'lookup_failed';
  }
}

/**
 * THE CEILING — a turn that spent every retry and was never answered.
 *
 * pg-boss moves a job here itself once `retryLimit` is exhausted, by any route: the
 * router deferring through an outage that outlasted the window, or the function dying
 * mid-turn often enough that the timeout sweep used them all up. Consuming that queue is
 * what makes the ceiling a NAMED, COUNTABLE outcome rather than a job that silently
 * stops existing (rule #11).
 *
 * NOTHING IS SENT, deliberately, and it is the sharp end of the founder's trade: a
 * "sorry, couldn't get to that" arriving two hours after a question is worse than
 * silence, because it is a notification that answers nothing and asks the parent to
 * remember what they wanted. Counted as `dropped` for the same reason — the work did not
 * happen.
 */
async function processExpiredTurnJob(
  deps: DrainDeps,
  job: { id: string; data: unknown },
): Promise<'processed' | 'dropped'> {
  const intake = linqIntakeTurnPayloadSchema.safeParse(job.data);
  if (intake.success) {
    // The same ceiling as a conversation turn, and the same trade: send nothing.
    // Closing the event lets the first-reply sweep answer with the model, still
    // inside quiet hours and opt-out. This job does not text the parent.
    deps.log.error(
      {
        queue: CHANNEL_MESSAGE_RECEIVED_DLQ,
        jobId: job.id,
        eventId: intake.data.event_id,
        outcome: TURN_EXPIRED_UNANSWERED,
      },
      'drain: inbound turn ran out of retries — the parent was never answered',
    );
    if (!deps.handlers.linqIntakeDead) {
      deps.log.error(
        {
          queue: CHANNEL_MESSAGE_RECEIVED_DLQ,
          jobId: job.id,
          page: 'skipped_not_configured',
        },
        'drain: expired linq intake was not closed — linqIntakeDead is not configured',
      );
    } else {
      try {
        await deps.handlers.linqIntakeDead(intake.data);
      } catch (err) {
        deps.log.error(
          {
            queue: CHANNEL_MESSAGE_RECEIVED_DLQ,
            jobId: job.id,
            err: err instanceof Error ? err.name : 'unknown',
          },
          'drain: expired linq intake close threw — the dead letter still completes',
        );
      }
    }
    return 'dropped';
  }
  const parsed = channelMessageReceivedPayloadSchema.safeParse(job.data);
  deps.log.error(
    {
      queue: CHANNEL_MESSAGE_RECEIVED_DLQ,
      jobId: job.id,
      // Ids and an outcome enum, never a body — the payload is pointers only (rule #1).
      channelMessageId: parsed.success ? parsed.data.channel_message_id : null,
      familyId: parsed.success ? parsed.data.family_id : null,
      foldedMemberIds: parsed.success
        ? await foldedIntoExpiredTurn(deps, job.id, parsed.data)
        : null,
      outcome: TURN_EXPIRED_UNANSWERED,
    },
    'drain: inbound turn ran out of retries — the parent was never answered',
  );
  if (parsed.success) {
    if (!deps.pageExpiredTurn) {
      deps.log.error(
        {
          queue: CHANNEL_MESSAGE_RECEIVED_DLQ,
          jobId: job.id,
          page: 'skipped_not_configured',
        },
        'drain: expired turn was not paged — pageExpiredTurn is not configured',
      );
    } else {
      try {
        await deps.pageExpiredTurn({
          jobId: job.id,
          familyId: parsed.data.family_id,
          channelMessageId: parsed.data.channel_message_id,
        });
      } catch (err) {
        // The dead letter still completes. A page that throws must not put the
        // job back, and must not send the parent anything.
        deps.log.error(
          {
            queue: CHANNEL_MESSAGE_RECEIVED_DLQ,
            jobId: job.id,
            err: err instanceof Error ? err.name : 'unknown',
          },
          'drain: expired-turn page threw — the dead letter still completes',
        );
      }
    }
  }
  return 'dropped';
}

/**
 * THE OUTBOUND CEILING (audit P0-3) — a composed message that spent every retry and was
 * never sent. Every attempt threw ChannelRetryableError, which writes no ledger row by
 * contract, so WITHOUT this consumer the weekly brief a parent never got would exist
 * nowhere but three log lines. The handler writes the terminal `failed` row named
 * send_retries_exhausted (rule #11: a ledger row, never a log-only grave); a throw from
 * it propagates so the dead-letter job re-queues and the record is eventually written.
 * Counted as `dropped` — the send did not happen.
 */
async function processDeadSendJob(
  deps: DrainDeps,
  job: { id: string; data: unknown },
): Promise<'processed' | 'dropped'> {
  const parsed = channelSendJobPayloadSchema.safeParse(job.data);
  if (!parsed.success) {
    deps.log.error(
      { queue: CHANNEL_SEND_DLQ, jobId: job.id, issues: parsed.error.issues },
      'drain: channel.send dead-letter payload failed contract validation — dropping',
    );
    return 'dropped';
  }
  deps.log.error(
    {
      queue: CHANNEL_SEND_DLQ,
      jobId: job.id,
      familyId: parsed.data.familyId,
      templateKey: parsed.data.templateKey,
      category: parsed.data.category,
      outcome: SEND_RETRIES_EXHAUSTED,
    },
    'drain: channel.send ran out of retries — recording the abandoned message on the ledger',
  );
  await deps.handlers.channelSendDead(parsed.data);
  return 'dropped';
}

/**
 * A yes that spent every retry: a parent approved something and nothing was done. The
 * draft is still theirs to approve again, so #ops hears of it and nothing else is owed. A
 * payload that cannot be read is dropped by name (rule #11).
 */
async function processDeadApproval(
  deps: DrainDeps,
  job: { id: string; data: unknown },
): Promise<'processed' | 'dropped'> {
  const parsed = approvedActionPayloadSchema.safeParse(job.data);
  deps.log.error(
    { queue: ACTIONS_DLQ, jobId: job.id, outcome: JOB_RETRIES_EXHAUSTED },
    'drain: job ran out of retries — dead-lettered',
  );
  if (!parsed.success) return 'dropped';
  await deps.handlers.approvedActionDead(parsed.data.action_id);
  return 'dropped';
}

/**
 * The dead letters that owe a COUNT and nothing more: an orchestrator or rerank job
 * that spent every retry has its own durable residue (the event row, the action row,
 * the open promise the hourly sweep re-selects), so the named outcome here is the
 * whole obligation (rule #11) — what must never happen is the pg-boss default, a job
 * that quietly stops existing. Ids only, never a payload (rule #1).
 */
function processDeadJobFor(queue: string) {
  return async (
    deps: DrainDeps,
    job: { id: string; data: unknown },
  ): Promise<'processed' | 'dropped'> => {
    deps.log.error(
      { queue, jobId: job.id, outcome: JOB_RETRIES_EXHAUSTED },
      'drain: job ran out of retries — dead-lettered',
    );
    return 'dropped';
  };
}

/**
 * Fetch + process a single queue until it drains or the wall-clock budget expires.
 * Each job: complete() on a clean run / drop, fail() on a handler throw — a failed job
 * is NEVER silently completed (recipe #1), so a transient crash re-queues rather than
 * vanishing.
 *
 * EMPTINESS is the only stop condition. A short batch used to end the run as a
 * "queue is nearly empty" heuristic, and that heuristic is FALSE for a singleton
 * queue by construction: pg-boss hands back at most one job per singleton key per
 * fetch, so `channel.message.received` returns a short batch on every fetch and a
 * parent's second text waited for the next cron tick.
 */
/**
 * A thrown error as plain strings. Logged and stored as strings, not as the Error:
 * Next's error inspection hides node_modules and Node-internal frames, so an error
 * thrown inside the database driver printed as a bare header in prod AND in dev
 * (2026-09-08 inbound outage, diagnosed blind for an hour). Strings are not inspected.
 * The same shape is the pg-boss failure payload, so a retrying job carries its diagnosis.
 * No family data: a stack is file paths and line numbers.
 */
const JOB_FAMILY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function familyIdOfJob(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as { family_id?: unknown; familyId?: unknown };
  const raw = record.family_id ?? record.familyId;
  return typeof raw === 'string' && JOB_FAMILY_ID.test(raw) ? raw : null;
}

const DEFERRAL_NAMES = new Set(['TurnDeferred', 'LinqIntakeTurnDeferred']);

/**
 * A turn the drain will re-drive. The name is the class; the reason is the enum
 * the router already chose. Importing those classes would cycle this file through
 * the router, so the check is the name and a token.
 */
function deferralReason(err: unknown): string | null {
  if (!(err instanceof Error) || !DEFERRAL_NAMES.has(err.name)) return null;
  const reason = (err as { reason?: unknown }).reason;
  return typeof reason === 'string' && /^[a-z][a-z0-9_]{0,40}$/.test(reason) ? reason : err.name;
}

function describeThrown(err: unknown): {
  name: string;
  message: string;
  code?: string;
  stack?: string;
} {
  if (!(err instanceof Error)) return { name: 'non-error', message: String(err) };
  const code = (err as { code?: unknown }).code;
  return {
    name: err.name,
    message: err.message,
    ...(typeof code === 'string' ? { code } : {}),
    ...(err.stack ? { stack: err.stack } : {}),
  };
}

/**
 * One more try for a queue declaration, an expiry sweep, or a fetch. Each of
 * those either commits or it does not: a dropped connection or a cancelled
 * statement left no parent message sent. {@link settleJob} is not wrapped —
 * a handler that already texted must not run again in this tick. Outbound
 * dedupe keys still cover a later pg-boss redelivery.
 */
function retryIdempotentDb<T>(run: () => Promise<T>): Promise<T> {
  return retryOnceOnConnectionError(run, { includeStatementCancel: true });
}

/** How long a kick stays open for a peer that already claimed the inbound. */
const INBOUND_PICKUP_WAIT_MS = 45_000;
const INBOUND_PICKUP_POLL_MS = 200;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The gate and the webhook both kick this queue. One claims the job; the other
 * used to see an empty fetch and return, and the gate then polled for a reply
 * the peer had not written yet. Stay until that job is claimable or the peer
 * has finished it. Null when there is nothing to wait for, so an empty queue
 * is still one fetch. A turn another drain has been running for longer than
 * the race window is not this wait. The drain that holds the key claims the
 * next text when that turn ends, so this kick does not sit on a connection
 * until then. The minute cron remains the floor under a claim that failed.
 */
async function waitForInboundPeer(
  deps: DrainDeps,
  queue: string,
  deadlineMs: number,
  batchSize: number,
): Promise<Array<{ id: string; data: unknown }> | null> {
  if (!deps.boss.inboundRace) return null;
  const raced = await deps.boss.inboundRace(queue);
  if (raced.length === 0) return null;
  const started = deps.now();
  const until = Math.min(deadlineMs, started + INBOUND_PICKUP_WAIT_MS);
  const wallStart = Date.now();
  console.info(
    { queue, outstanding: raced.length, waitMs: INBOUND_PICKUP_WAIT_MS },
    'drain: inbound held',
  );
  let open = raced;
  while (open.length > 0 && deps.now() < until && Date.now() - wallStart < INBOUND_PICKUP_WAIT_MS) {
    await sleep(INBOUND_PICKUP_POLL_MS);
    const jobs = await retryIdempotentDb(() => deps.boss.fetch<unknown>(queue, { batchSize }));
    if (jobs.length > 0) {
      console.info(
        { queue, outstanding: open.length, waitMs: deps.now() - started },
        'drain: inbound pickup wait',
      );
      return jobs;
    }
    open = await deps.boss.inboundRace(queue, raced);
  }
  console.info(
    { queue, outstanding: open.length, waitMs: deps.now() - started },
    'drain: inbound pickup wait',
  );
  return [];
}

/** How many times, after a turn releases its key, this run tries to claim the
 * next due text. A connection that died during the model call, or a fetch that
 * missed a row that is already due, must not leave that text for the minute
 * cron. The gap is the same poll the peer wait uses. */
const RELEASED_CLAIM_ATTEMPTS = 5;
const RELEASED_CLAIM_GAP_MS = 200;
const RELEASED_CLAIM_BUDGET_MS = 1_000;

/**
 * The fetch after a finished inbound turn came back empty, or threw. If a due
 * text is waiting on a free key, try again until it is claimed or a second has
 * passed. An empty queue is one count and a return: a quiet tick does not sit
 * here.
 */
async function claimAfterRelease(
  deps: DrainDeps,
  queue: string,
  batchSize: number,
): Promise<Array<{ id: string; data: unknown }>> {
  const started = Date.now();
  let lastErr: unknown;
  for (let attempt = 1; attempt <= RELEASED_CLAIM_ATTEMPTS; attempt += 1) {
    try {
      const jobs = await deps.boss.fetch<unknown>(queue, { batchSize });
      if (jobs.length > 0) {
        deps.log.info(
          { queue, claimed: jobs.length, waitMs: Date.now() - started },
          'drain: claimed the next text after this turn',
        );
        return jobs;
      }
      const due = deps.boss.dueInbound ? await deps.boss.dueInbound(queue) : 0;
      if (due === 0) return [];
    } catch (err) {
      lastErr = err;
    }
    if (attempt === RELEASED_CLAIM_ATTEMPTS || Date.now() - started >= RELEASED_CLAIM_BUDGET_MS) {
      break;
    }
    await sleep(RELEASED_CLAIM_GAP_MS);
  }
  deps.log.error(
    {
      queue,
      ...(lastErr instanceof Error ? { err: lastErr.name } : { reason: 'still_due' }),
    },
    'drain: could not claim the next text after this turn',
  );
  return [];
}

async function drainQueue(
  deps: DrainDeps,
  queue: string,
  process: (
    deps: DrainDeps,
    job: { id: string; data: unknown },
  ) => Promise<'processed' | 'dropped'>,
  deadlineMs: number,
  summary: DrainSummary,
  batchSize: number = BATCH_SIZE,
  waitForPeer = false,
): Promise<void> {
  // Set once this run has finished an inbound job, success or failure. The
  // key is free, and a text that arrived during the turn is claimable now.
  let releasedInbound = false;
  while (deps.now() < deadlineMs) {
    let jobs: Array<{ id: string; data: unknown }> = [];
    let fetchFailed = false;
    try {
      jobs = await retryIdempotentDb(() => deps.boss.fetch<unknown>(queue, { batchSize }));
    } catch (err) {
      // The first fetch of a run still throws, so a kicked run retries the
      // way it always has. A fetch after a turn we already finished must not
      // abandon the next text.
      if (!releasedInbound) throw err;
      fetchFailed = true;
    }
    if (jobs.length === 0) {
      if (releasedInbound) {
        if (!fetchFailed) {
          const due = deps.boss.dueInbound ? await deps.boss.dueInbound(queue) : 0;
          if (due === 0) return;
        }
        jobs = await claimAfterRelease(deps, queue, batchSize);
        if (jobs.length === 0) return;
      } else if (!waitForPeer || summary.processed > 0) {
        return;
      } else {
        const claimed = await waitForInboundPeer(deps, queue, deadlineMs, batchSize);
        if (!claimed || claimed.length === 0) return;
        jobs = claimed;
      }
    }

    for (const job of jobs) {
      await settleJob(deps, queue, process, job, summary);
      if (queue === CHANNEL_MESSAGE_RECEIVED_QUEUE) releasedInbound = true;
    }
  }
}

/** A deadline miss retries on {@link TURN_CUTOVER_RETRY}. Every other deferral keeps
 * the queue policy. A retune that does not land is logged and the fail still runs:
 * the parent is retried on the long window rather than not at all (rule #11). */
async function retuneDeadlineRetry(
  deps: DrainDeps,
  queue: string,
  jobId: string,
  deferred: string,
): Promise<void> {
  if (deferred !== 'turn_timeout') return;
  const retune = deps.boss.retuneRetry;
  if (!retune) {
    deps.log.error(
      { queue, jobId, reason: 'not_configured' },
      'drain: turn_timeout retry not retuned',
    );
    return;
  }
  try {
    const updated = await retune(queue, jobId, TURN_CUTOVER_RETRY);
    if (updated === 0) {
      deps.log.error(
        { queue, jobId, reason: 'not_active' },
        'drain: turn_timeout retry not retuned',
      );
    }
  } catch (err) {
    deps.log.error(
      { queue, jobId, fault: err instanceof Error ? err.name : 'unknown' },
      'drain: turn_timeout retry retune failed',
    );
  }
}

async function settleJob(
  deps: DrainDeps,
  queue: string,
  process: (
    deps: DrainDeps,
    job: { id: string; data: unknown },
  ) => Promise<'processed' | 'dropped'>,
  job: { id: string; data: unknown },
  summary: DrainSummary,
): Promise<void> {
  try {
    const outcome = await process(deps, job);
    await deps.boss.complete(queue, job.id);
    if (outcome === 'processed') summary.processed += 1;
    else summary.dropped += 1;
  } catch (err) {
    summary.failed += 1;
    const failure = describeThrown(err);
    const deferred = deferralReason(err);
    // Fail the job so pg-boss redelivers it. Do not complete it: that would drop
    // the turn. A deferral is the retry, so it is not an error and not an
    // $exception — TurnDeferred is not an Error-named class, and thrownCause
    // used to file it as drain/unclassified.
    if (deferred) {
      deps.log.info(
        { queue, jobId: job.id, deferred },
        'drain: turn deferred — failing job for retry',
      );
      await retuneDeadlineRetry(deps, queue, job.id, deferred);
      await deps.boss.fail(queue, job.id, failure);
      return;
    }
    deps.log.error({ queue, jobId: job.id, err: failure }, 'drain: handler threw — failing job');
    const cause = thrownCause(err);
    await captureAgentError({
      lane: 'drain',
      reason: cause.reason,
      familyId: familyIdOfJob(job.data),
      incidentId: job.id,
      stage: queue,
      ...(cause.httpStatus !== undefined ? { httpStatus: cause.httpStatus } : {}),
      ...(cause.pgCode ? { pgCode: cause.pgCode } : {}),
    });
    await deps.boss.fail(queue, job.id, failure);
  }
}

/**
 * The queues one run drains, IN ORDER, with the slice each may spend.
 *
 * Outbound sends FIRST, under their own slice. These jobs carry a message Hale has
 * ALREADY decided to send — a weekly brief, a reminder — so every second they wait is
 * pure delay on a decision that is finished. They used to drain last, behind two
 * LLM-bound queues sharing one deadline, which meant an inference backlog withheld a
 * composed message for the whole tick and the summary said nothing about it. The slice
 * is what keeps the reordering honest in both directions: a stuck send queue hands the
 * rest of the tick back rather than becoming the new starvation.
 *
 * Inbound turns next. It is the queue with a parent holding a phone waiting on it, and
 * it must precede actions.approved: a texted "YES" enqueues its approval from inside
 * the turn, so approvals drained first would always miss it by a full tick. Then the
 * turns that ran out of retries, right behind the ones that have not — a log line and
 * nothing else, but an unread dead-letter queue is a silent drop, which is the one thing
 * rule #11 does not allow.
 */
const DRAIN_PLAN = [
  { queue: CHANNEL_SEND_QUEUE, process: processChannelSendJob, budgetMs: CHANNEL_SEND_BUDGET_MS },
  // Each dead letter drains right behind its queue — an unread DLQ is a silent drop
  // with extra steps (rule #11). All are near-empty near-free reads on a healthy tick.
  { queue: CHANNEL_SEND_DLQ, process: processDeadSendJob },
  {
    queue: CHANNEL_MESSAGE_RECEIVED_QUEUE,
    process: processChannelMessageJob,
    batchSize: CHANNEL_MESSAGE_RECEIVED_BATCH_SIZE,
  },
  { queue: CHANNEL_MESSAGE_RECEIVED_DLQ, process: processExpiredTurnJob },
  { queue: EVENTS_QUEUE, process: processIngestedJob },
  { queue: EVENTS_DLQ, process: processDeadJobFor(EVENTS_DLQ) },
  { queue: ACTIONS_QUEUE, process: processApprovedJob },
  { queue: ACTIONS_DLQ, process: processDeadApproval },
  { queue: RERANK_QUEUE, process: processRerankJob },
  { queue: RERANK_DLQ, process: processDeadJobFor(RERANK_DLQ) },
  // BEFORE the queue it belongs to, unlike every pair above: the deep queue eats
  // whatever the tick has left, so a dead letter drained after it could starve forever.
  { queue: DEEP_RESEARCH_DLQ, process: processDeadJobFor(DEEP_RESEARCH_DLQ) },
  // LAST, AND ONE AT A TIME. Every queue above it holds jobs measured in seconds; this
  // one holds a job measured in minutes, so it may only have what the tick has left. The
  // batch size is the load-bearing half: `drainQueue` re-checks its deadline between
  // BATCHES, so a batch of ten of these would run for the better part of an hour inside a
  // function with an 800-second ceiling and every job would be killed and redelivered.
  {
    queue: DEEP_RESEARCH_QUEUE,
    process: processDeepResearchJob,
    budgetMs: DEEP_RESEARCH_BUDGET_MS,
    batchSize: DEEP_RESEARCH_BATCH_SIZE,
  },
] as const satisfies ReadonlyArray<{
  queue: string;
  process: (
    deps: DrainDeps,
    job: { id: string; data: unknown },
  ) => Promise<'processed' | 'dropped'>;
  budgetMs?: number;
  batchSize?: number;
}>;

/** Every queue a run may be asked for. A name outside this set is a caller bug, and the
 * route refuses it rather than draining nothing and reporting success. */
export const DRAINABLE_QUEUES: readonly string[] = DRAIN_PLAN.map((step) => step.queue);

export interface DrainOptions {
  /** Restrict the run to this slice of {@link DRAINABLE_QUEUES}; omitted drains all. */
  queues?: readonly string[];
}

/**
 * The injectable core: drain the hot queues under the run's deps. Exposed for
 * tests; the route calls runDrainCron, which builds the real pg-boss deps.
 *
 * A slice declares only the queues it will fetch. Each declaration is four round
 * trips and the drain pool is one connection, so declaring the other five queues
 * sat inside the ~2s before the canary's first fetch. The helper
 * still creates that queue's own dead letter first, so the inbound foreign key is
 * satisfied without those other queues. A full run (no slice) still declares every
 * queue: that is what converges queues that already exist off pg-boss defaults.
 *
 * Every declaration goes through `createQueueWithPolicy` (audit P0-3): an explicit
 * retry policy and a consumed dead letter are the price of a queue existing, and the
 * create+update pair inside the helper is what moves the queues that ALREADY exist on
 * production off pg-boss's defaults.
 */
export async function drainHotQueues(
  deps: DrainDeps,
  options: DrainOptions = {},
): Promise<DrainSummary> {
  const declareQueue: typeof createQueueWithPolicy = (boss, name, spec) =>
    retryIdempotentDb(() => createQueueWithPolicy(boss, name, spec));
  const slice = options.queues;
  const wanted = (name: string) => !slice || slice.includes(name);
  // Only a kicked slice waits out a peer. The minute cron must not sit behind a
  // turn some other run already holds.
  const inboundKick = slice?.includes(CHANNEL_MESSAGE_RECEIVED_QUEUE) ?? false;
  if (wanted(EVENTS_QUEUE))
    await declareQueue(deps.boss, EVENTS_QUEUE, {
      expireInSeconds: HOT_QUEUE_EXPIRE_SECONDS,
      retry: HOT_QUEUE_RETRY,
      deadLetter: EVENTS_DLQ,
    });
  if (wanted(ACTIONS_QUEUE))
    await declareQueue(deps.boss, ACTIONS_QUEUE, {
      expireInSeconds: HOT_QUEUE_EXPIRE_SECONDS,
      retry: HOT_QUEUE_RETRY,
      deadLetter: ACTIONS_DLQ,
    });
  if (wanted(RERANK_QUEUE))
    await declareQueue(deps.boss, RERANK_QUEUE, {
      expireInSeconds: HOT_QUEUE_EXPIRE_SECONDS,
      retry: HOT_QUEUE_RETRY,
      deadLetter: RERANK_DLQ,
    });
  // The audit's P0-3 queue itself: the inbound cure's retry arc, because a transient
  // provider blip must never again out-live two zero-second retries and kill a composed
  // brief — and a dead letter whose consumer writes the failed ledger row.
  if (wanted(CHANNEL_SEND_QUEUE))
    await declareQueue(deps.boss, CHANNEL_SEND_QUEUE, {
      expireInSeconds: HOT_QUEUE_EXPIRE_SECONDS,
      retry: CHANNEL_SEND_RETRY,
      deadLetter: CHANNEL_SEND_DLQ,
    });
  // Its OWN expiry, not the hot constant. The two are equal today — P1-4 raised the hot
  // expiry to the same platform-wall ceiling that already priced this one — but a deep
  // pass's number answers to its own minutes-long budget (deep-queue.ts) and must not
  // silently follow future hot-lane tuning.
  if (wanted(DEEP_RESEARCH_QUEUE))
    await declareQueue(deps.boss, DEEP_RESEARCH_QUEUE, {
      expireInSeconds: DEEP_RESEARCH_EXPIRE_SECONDS,
      retry: DEEP_RESEARCH_RETRY,
      deadLetter: DEEP_RESEARCH_DLQ,
    });
  // The one queue with a POLICY. It is a property of the queue rather than of this
  // loop: pg-boss only enforces a singleton key where the policy says to. Declared here
  // as well as by the producer (inbound-deps.ts) so a cold start in either order
  // lands the same queue.
  if (wanted(CHANNEL_MESSAGE_RECEIVED_QUEUE))
    await declareQueue(deps.boss, CHANNEL_MESSAGE_RECEIVED_QUEUE, {
      expireInSeconds: CHANNEL_MESSAGE_RECEIVED_EXPIRE_SECONDS,
      policy: CHANNEL_MESSAGE_RECEIVED_POLICY,
      retry: CHANNEL_MESSAGE_RECEIVED_RETRY,
      deadLetter: CHANNEL_MESSAGE_RECEIVED_DLQ,
    });

  // Before any fetch. An expired active singleton key otherwise makes pg-boss's
  // own fetch return an empty batch for every family (VIL-535).
  const expiredActive = await retryIdempotentDb(() => deps.boss.expire());
  const startedMs = deps.now();
  const deadlineMs = startedMs + WALL_CLOCK_BUDGET_MS;
  const summary: DrainSummary = { processed: 0, failed: 0, dropped: 0, expiredActive };

  for (const step of DRAIN_PLAN) {
    if (slice && !slice.includes(step.queue)) continue;
    const budgetMs = 'budgetMs' in step ? step.budgetMs : undefined;
    const stepDeadlineMs = budgetMs ? Math.min(startedMs + budgetMs, deadlineMs) : deadlineMs;
    await drainQueue(
      deps,
      step.queue,
      step.process,
      stepDeadlineMs,
      summary,
      'batchSize' in step ? step.batchSize : undefined,
      inboundKick && step.queue === CHANNEL_MESSAGE_RECEIVED_QUEUE,
    );
  }

  deps.log.info({ ...summary, queues: slice ?? 'all' }, 'drain: run complete');
  return summary;
}

/**
 * The database refused a new connection — Postgres `53300 too_many_connections`
 * ("sorry, too many clients already"), or the Supabase pooler's "max clients reached".
 *
 * It is the one drain failure that must not be retried, so the route answers it with a
 * 503 and the kicker turns that into a back-off (lib/cron/kick-drain.ts). Matched on the
 * SQLSTATE where the driver gives us one and on the message where it does not — a
 * connection refused before a client exists surfaces as a plain Error on some paths, and
 * a miss here would put the retry amplifier straight back.
 */
export function isConnectionExhaustion(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  if ((err as { code?: unknown }).code === '53300') return true;
  const message = (err as { message?: unknown }).message;
  return (
    typeof message === 'string' &&
    /too many clients|too many connections|max clients reached/i.test(message)
  );
}

/** The production {@link DrainBoss} over a started pg-boss: the inbound queue claims
 * through {@link bindInboundQueue}, every other call is pg-boss's own. */
export function drainBossFrom(boss: PgBoss): DrainBoss {
  const inbound = bindInboundQueue(boss);
  // P0-3: createQueueWithPolicy is the only caller. Pass the methods through;
  // queue-policy-guard rejects an invocation written in this file.
  const queueBoss = boss as unknown as DrainBoss;
  return {
    createQueue: queueBoss.createQueue.bind(queueBoss),
    updateQueue: queueBoss.updateQueue.bind(queueBoss),
    fetch: (name, options) => inbound.fetch(name, options),
    complete: async (name, id) => {
      await boss.complete(name, id);
    },
    fail: async (name, id, data) => {
      await boss.fail(name, id, data);
    },
    retuneRetry: (name, id, retry) => retuneJobRetry(boss.getDb(), queueSchema(), name, id, retry),
    expire: () => inbound.expire(),
    inboundRace: (queue, holding) =>
      holding
        ? inboundRaceStillOpen(boss.getDb(), queueSchema(), holding)
        : inboundRaceIds(boss.getDb(), queueSchema(), queue, runningDeploymentId()),
    dueInbound: (queue) =>
      countDueWithFreeKey(boss.getDb(), queueSchema(), queue, runningDeploymentId()),
  };
}

/**
 * The drain's pg-boss options, one source for the run and the launch load probe
 * (scripts/drain-load-probe.ts), so the probe measures the pool production opens.
 *
 * ONE connection, let go of as soon as it is idle, and no scheduler. The session pooler
 * behind DATABASE_DIRECT_URL has 15 server connections, and every web function's
 * transaction-mode queries share them; a session client holds one for as long as it is
 * open. pg-boss's default pool of ten per instance meant two concurrent runs could
 * exhaust it (EMAXCONNSESSION, 2026-09-17). Two, kept for pg's default ten idle seconds,
 * still did at launch load: a run holds its client through the start of every turn,
 * and a burst of texts is a burst of runs (launch load probe, VIL-314: 30 runs refused,
 * 32 webhook enqueues refused, p95 drain delay 126 s with 60 families texting inside a
 * minute). A run claims, works and completes one statement at a time, so one connection
 * is all it can use, and dropping it after {@link DRAIN_POOL_IDLE_MS} gives it back for
 * the model time of the turn, which is most of the run.
 *
 * The scheduler is pg-boss's cron Timekeeper, which this repo never uses (vercel.json is
 * the schedule) and which kept a poller alive past the run's end, crashing the process
 * on the way out ("Unhandled Rejection … Timekeeper.onCron").
 */
export function drainBossConfig(
  connectionString: string,
): PgBoss.ConstructorOptions & { idleTimeoutMillis: number } {
  return {
    connectionString,
    schema: queueSchema(),
    supervise: false,
    schedule: false,
    max: 1,
    // pg-boss hands its config to pg.Pool, which reads this.
    idleTimeoutMillis: DRAIN_POOL_IDLE_MS,
  };
}

/** How long a drain run keeps an idle session connection. Short against a turn's model
 * time (tens of seconds), long against the gap between a run's own statements. */
export const DRAIN_POOL_IDLE_MS = 1_000;

/**
 * Connection (recipe #4): pg-boss requires prepared statements, which Supabase's
 * TRANSACTION pooler (port 6543) breaks. We connect via DATABASE_DIRECT_URL —
 * the direct/session 5432 URL already used for DDL/migrations — falling back to
 * DATABASE_URL only when it is unset. `supervise: false` (recipe #1): no
 * background maintenance loop in the drain function. The run calls
 * `boss.expire()` once before it fetches, so a stuck active job is failed or
 * retried without waiting for the queue-maintenance cron. That cron still owns
 * archive and purge, on the schedule in vercel.json — this does not change it.
 */
/** Start loading one half of the inbound turn. A failure is logged by name and
 * does not reject: the handler loads the same module again and reports its own
 * error. The two calls run together. */
async function preloadInboundIntake(which: 'turn' | 'deps'): Promise<void> {
  try {
    if (which === 'turn') await import('~/lib/channel/linq/intake-turn');
    else await import('~/lib/channel/linq/deps');
  } catch (err: unknown) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'drain: intake preload failed',
    );
  }
}

export async function runDrainCron(options: DrainOptions = {}): Promise<DrainSummary> {
  const connectionString = process.env.DATABASE_DIRECT_URL ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_DIRECT_URL or DATABASE_URL must be set to drain the queue');
  }

  // The intake graph is the first thing an inbound job runs. Start loading it
  // now so it overlaps the other imports and the queue declares, instead of
  // sitting between the claim and the turn. Still dynamic: a static import
  // pulls the graph into every route that only needs a drain constant, and it
  // binds routeInboundText before a door test can replace it. The handler
  // awaits its own import() rather than this promise: a destructured
  // Promise.all of the two modules is an array to the recipient scan, and it
  // then follows a locality on that array into a phone send. `.catch` on the
  // import() is the same class of problem (an unknown caller of every export),
  // so a rejection is caught here instead of becoming an unhandled rejection.
  if (!options.queues || options.queues.includes(CHANNEL_MESSAGE_RECEIVED_QUEUE)) {
    void preloadInboundIntake('turn');
    void preloadInboundIntake('deps');
  }

  // Lazily imported here, not at module top: upsertFeedRank pulls the village
  // read chain (queries → family → auth) which drags next-auth into every test
  // that imports a drain constant. The runtime entrypoint is the only place that
  // needs the real handler, so the import stays scoped to it.
  const { db } = await import('~/lib/db');
  // Drain pre-migration queued rank jobs without rebuilding a retired catalog.
  const upsertFeedRank = async (_database: unknown, familyId: string) => {
    console.info({ familyId }, 'retired village rerank job: skipped');
  };

  // The channel seam pulls the loop dispatch + adapters (and the db-backed ports);
  // scoped to the runtime entrypoint so importing a drain constant stays test-light.
  const { routeInboundChannelMessage } = await import('~/lib/channel/router/wiring');
  const { noteDeadLetteredTurn } = await import('~/lib/monitoring/failure-page');
  const { foldedMemberIds } = await import('~/lib/channel/router/burst');
  const { keepPromiseNow } = await import('~/lib/channel/activity/deep-job');
  const { buildDispatchPorts } = await import('~/lib/channel/wiring');
  const { abandonAndSettleReminder, dispatchAndReleaseHold } = await import(
    '~/lib/loop/reminders/held-at-send'
  );
  const { loopTemplateRenderer } = await import('~/lib/loop/templates/registry');
  const { productionCalendarCancelVoice } = await import('~/lib/loop/voice/calendar-cancel-voice');
  const { productionCalendarInviteVoice } = await import('~/lib/loop/voice/calendar-invite-voice');
  const { productionChannels } = await import('~/lib/channel/adapters/production');
  const { createCalendarInviteSender } = await import('~/lib/loop/calendar-invite');
  const { createGoogleCalendarPlacement } = await import(
    '~/lib/integrations/google-calendar-placement'
  );
  const { createGmailEmailSender } = await import('~/lib/integrations/gmail-send-service');

  const channels = productionChannels(db());

  // VIL-249 — the executor's invite port, bound to the SAME adapters the loop sends
  // through. Both execution paths get it: an approved placement (actions.approved) and
  // an autonomous one (events.ingested). Unbound, a placement would land on Hale's
  // calendar and nowhere else, which is the hole this closes.
  const { productionCalendarWriteNoticePorts, withCalendarWriteNotice } = await import(
    '~/lib/channel/calendar-write/send'
  );
  // VIL-454 (T6): the parent hears how the write to their own calendar went. The
  // decorator returns the report untouched and only texts when
  // CALENDAR_WRITE_NOTICE_ENABLED is exactly `true` (default off).
  const googlePlacement = withCalendarWriteNotice(
    createGoogleCalendarPlacement(db()),
    productionCalendarWriteNoticePorts(db()),
  );
  const { productionGroupPlanReportPorts, withGroupPlanReport } = await import(
    '~/lib/channel/group-plan/send'
  );
  // VIL-443 (T17): a plan the family group made is reported back to that group, one
  // AI-written text with the add-to-calendar link, instead of a link to each parent.
  // Only when GROUP_PLAN_CALENDAR_REPORT_ENABLED is exactly `true` (default off).
  const { withInviteUnwrittenPage } = await import('~/lib/loop/calendar-invite-page');
  const { failurePageOpsPager } = await import('~/lib/monitoring/failure-page');
  // VIL-719: an invite text the model could not write tells #ops (only while
  // ASK_POLICY_TIERS_ENABLED is exactly `true`); the report is returned untouched.
  const calendarInvites = withGroupPlanReport(
    withInviteUnwrittenPage(
      createCalendarInviteSender(db(), {
        channels,
        renderer: loopTemplateRenderer,
        inviteVoice: productionCalendarInviteVoice(),
        cancelVoice: productionCalendarCancelVoice(),
      }),
      failurePageOpsPager(db),
    ),
    productionGroupPlanReportPorts(db()),
  );
  // Approved send_email actions leave from the approving parent's own Gmail.
  const sendEmail = createGmailEmailSender(db());

  const boss = await startBoss(() => new PgBoss(drainBossConfig(connectionString)));
  try {
    return await drainHotQueues(
      {
        boss: drainBossFrom(boss),
        handlers: {
          runOrchestrator: (job) =>
            runOrchestrator(job, { calendarInvites, googleCalendar: googlePlacement, sendEmail }),
          executeApprovedAction: (input) =>
            executeApprovedAction(input, {
              ...defaultExecuteApprovedDeps(),
              calendarInvites,
              googleCalendar: googlePlacement,
              sendEmail,
            }),
          approvedActionDead: (actionId) =>
            failurePageOpsPager(db)
              .page({ site: 'approved_action_dead', facts: {}, ref: actionId })
              .then(() => undefined),
          rerank: (familyId) => upsertFeedRank(db(), familyId).then(() => undefined),
          channelSend: (message) =>
            dispatchAndReleaseHold(
              db(),
              message,
              buildDispatchPorts(db(), { channels, renderer: loopTemplateRenderer }),
            ).then(() => undefined),
          // VIL-730 · the abandoned send's failed row, then a reminder's rows go back to
          // the run (never left looking sent).
          channelSendDead: (message) =>
            abandonAndSettleReminder(
              db(),
              message,
              buildDispatchPorts(db(), { channels, renderer: loopTemplateRenderer }),
            ).then(() => undefined),
          channelMessage: (job) => routeInboundChannelMessage(db(), job),
          linqIntake: async (job) => {
            const { runPersistedLinqIntake } = await import('~/lib/channel/linq/intake-turn');
            const { linqInboundDeps } = await import('~/lib/channel/linq/deps');
            return runPersistedLinqIntake(db(), job, linqInboundDeps());
          },
          linqIntakeDead: (job) => finishLinqIntakeEvent(db(), job.event_id, new Date()),
          foldedInto: ({ familyId, channelMessageId }) =>
            foldedMemberIds(db(), { familyId, anchorId: channelMessageId }),
          deepResearch: (job) => keepPromiseNow(db(), job).then(() => undefined),
          autonomyNotices: (familyId) =>
            dispatchAutonomyNotices(
              db(),
              { now: new Date(), familyId, slot: 'now' },
              autonomyNoticePorts(db()),
            ).then(() => undefined),
          teamScheduleEffects: async (actionId, familyId) => {
            const { applyTeamScheduleEffects, teamSchedulePortsFor } = await import(
              '~/lib/integrations/team-schedule'
            );
            const { createOutboundTransport } = await import('~/lib/channel/outbound-transport');
            const ports = teamSchedulePortsFor(
              db(),
              createOutboundTransport(),
              familyId,
              new Date(),
            );
            await applyTeamScheduleEffects(db(), { actionId, familyId }, ports.driver);
          },
        },
        log: console,
        now: () => Date.now(),
        pageExpiredTurn: (input) => noteDeadLetteredTurn(db(), input).then(() => undefined),
      },
      options,
    );
  } finally {
    await boss.stop({ graceful: true });
  }
}
