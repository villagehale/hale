import { type Database, schema } from '@hale/db';
import { isEnabled } from '@hale/flags';
import { and, desc, eq, lte } from 'drizzle-orm';
import { captureAgentError } from '~/lib/analytics/server-capture';
import { f14Allowlist, f14Enabled } from '~/lib/channel/f14';
import { acceptReplyLanguage } from '~/lib/channel/language';
import { acceptedStatus, dedupeActive } from '~/lib/channel/ledger';
import {
  type OutboundGatePorts,
  type ProactiveHoldReason,
  assertProactiveSendAllowed,
  buildOutboundGatePorts,
} from '~/lib/channel/outbound-gate';
import { createOutboundTransport } from '~/lib/channel/outbound-transport';
import { parentLanguage } from '~/lib/channel/parent-language';
import { refuseUnbackedSend } from '~/lib/channel/reconcile/gate';
import { threadProactiveMessage } from '~/lib/channel/thread';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import {
  type DueCommitment,
  deferCommitment,
  fulfillCommitment,
  loadDueCommitments,
} from '~/lib/commitments/ledger';
import { activityClient, pipelineClient } from '~/lib/pipeline/client';
import {
  type WatchCalendarCheck,
  closeWatchOnCalendar,
  createWatchCalendarCheck,
  createWatchCalendarReader,
} from './calendar-check';
import { acceptFindDay, acceptFindTimeOfDay } from './catalog-keyword';
import {
  ACTIVITY_WATCH_DUE_HOURS,
  cancelActivityPromise,
  defaultActivityPromisePorts,
  recordActivityPromise,
} from './commitment';
import { type DeepResearcher, createDeepResearcher } from './deep';
import { deidentifyActivityQuery } from './deidentify';
import {
  type FollowUpDelivery,
  type FollowUpRecipient,
  deliverFollowUp,
  learnedSomethingNew,
  noEvidence,
  textSlots,
} from './deliver';
import type { PageVerdict } from './evidence';
import { type FollowUpPick, createFollowUpComposer } from './followup-note';
import type { EmptySearch } from './lane';
import { type ActivityFinder, createActivityFinder } from './lane';
import {
  type ActivityFamilyReader,
  householdAgeMonthsFromFit,
  productionActivityFamilyReader,
} from './reader';
import { SLOTS_IN_TEXT } from './share-page';
import { isTorontoTown } from './toronto-rec';

/**
 * THE SWEEP THAT KEEPS THE PROMISE.
 *
 * Every "I'll come back to you" the coach says is a row on the open-loops ledger
 * (commitment.ts). This is the thing that makes that row mean something: within the day,
 * every open promise gets an answer — the finds, or an honest account of not finding them.
 *
 * NOT FINDING IS AN OUTCOME THE PARENT HEARS, and that is the load-bearing part. A sweep
 * that texted only when the search succeeded would silently drop every disappointing
 * promise, which is a worse version of the defect this whole arc exists to fix: the parent
 * would be left waiting for something Hale had quietly decided not to send. So a
 * `no_picks` search composes and sends the empty-handed message and CLOSES the promise as
 * kept — because the promise was to come back, not to succeed (rule #11).
 *
 * WHAT LEAVES IT OPEN, deliberately: a hold (quiet hours, a family over budget), a
 * composer that could not produce a sendable sentence, and a thrown send. All three come
 * back on the next tick. What CLOSES it without a message is exactly one thing: a family
 * that no longer has a sendable channel, which is cancelled with a reason — a debt nothing
 * can ever discharge must not sit in the ledger forever reading as one Hale is ignoring.
 *
 * IT RIDES THE HOURLY NUDGE CRON, the way the plan check-in and the village intros do, and
 * for their reasons: that cron already exists to decide whether to interrupt a parent, it
 * already runs at the cadence this needs, and a second Vercel slot would be a second
 * failure budget and a second place to forget the dark-launch flag.
 *
 * THE LEDGER IS THE STATE MACHINE. Due is a query (`due_at <= now` on an open row),
 * sent-once is the dedupe key, and kept is `fulfilled_at`. Nothing here writes a status
 * that could disagree with any of the three, and a tick that dies halfway is picked up by
 * the next one.
 */

/** Filter first, then cap — a cap-then-filter would starve every family past the oldest N
 * forever. The ledger keeps this list short by construction (one open promise per family). */
const MAX_FOLLOWUPS_PER_RUN = 100;

/**
 * How many promises get the DEEP pass in one tick.
 *
 * ONE, and the number is the cron slot rather than a preference. It was TWO while the
 * research turn was assumed to run "between 50 and 130 seconds" — an estimate taken from
 * a leg that, as it turned out, never completed at all: every production deep pass was
 * timing out at 50s and falling back to the shallow search (see deep.ts on why it is
 * streamed now). Measured properly, streamed, on the real API 2026-08-22: 88.8s of
 * research plus ~13s of extract, so one pass is ~100 seconds of a 300-second Vercel
 * function (api/cron/nudge, `maxDuration = 300`) that this sweep enters LAST, behind the
 * nudge, the intros, the follow-up asks and the plan check-in. Two would be a sweep that
 * reliably dies halfway.
 *
 * It is not a cap on FOLLOW-UPS — every due promise is still kept this tick. It is a cap
 * on the expensive instrument: past the first, a promise falls back to the shallow
 * search, which is a worse answer and still an answer. And the ledger's
 * one-open-promise-per-family index keeps the queue short enough that "past the first"
 * is rare.
 */
const MAX_DEEP_PER_RUN = 1;

export interface ActivityFollowUpResult {
  /** False when neither the flag nor the allowlist armed the sweep. */
  enabled: boolean;
  due: number;
  sent: number;
  /** Sent, and the honest empty-handed half — counted separately because a run that is
   * all bad news is a signal about the lane, not about the sweep. */
  sentEmptyHanded: number;
  held: Record<ProactiveHoldReason, number>;
  /** Due, but nothing on the row could be turned into a search — an empty subject, or a
   * recipient who no longer resolves. Named rather than counted as held: a hold is a
   * policy decision and this is a broken row. */
  unsendable: number;
  /** Promises voided because the family can no longer be texted at all. */
  cancelled: number;
  /** Due and allowed, but nothing sendable came back from the composer. The promise stays
   * open for the next tick — never a canned sentence in its place. */
  deferred: number;
  /**
   * Composed, gated, appended to — and the body that came out the other end still asked
   * the parent something, so it was refused at the send boundary.
   *
   * Its own count and not folded into `deferred`, because the two mean opposite things
   * about where the fault is: `deferred` is the model failing to write a sendable
   * sentence, and this is CODE having put a question into a sentence the gates had
   * already passed. A run with a non-zero here has a bug in the append path, and that
   * must not be readable as the composer having a bad day (rule #11).
   */
  refusedAtSend: number;
  failed: number;
  /** How many promises the deep pass actually researched — pages opened, not snippets
   * read. Counted because the difference between this and `sent` is the difference
   * between the sweep this product promises and the one it used to be. */
  deepRead: number;
  /** Deep passes that reached the web and could not open a single page (every fetch
   * refused or unreachable). Named, not folded into a failure: the run happened, it just
   * knows nothing about what those pages carry (rule #11). */
  deepUnread: number;
  /**
   * Deep passes that never ran — no client, no skill, an ungrounded turn, a research or
   * extract leg that threw.
   *
   * COUNTED, and it was not. `unavailable` incremented neither `deepRead` nor
   * `deepUnread`, so a leg that was failing on EVERY tick — which is exactly what the
   * un-streamed research turn was doing (deep.ts) — showed up in this result as a run
   * where the deep pass simply had not been reached. The differentiator was dead for a
   * day and the only number that would have said so did not exist (rule #11).
   */
  deepUnavailable: number;
  /**
   * Follow-ups that left something open and REGISTERED the continuation promise for it —
   * the row behind "I'll keep watching and text you when they post".
   */
  watching: number;
  /**
   * Follow-ups whose message says Hale is still watching and whose row did not get
   * written. The worst outcome this sweep has, so it is a count and not a log line: the
   * parent has been told Hale is on it and nothing in the system knows.
   */
  watchUnrecorded: number;
  /**
   * Watches whose next look found nothing the parent has not already been told — no new
   * time, price, date or opening. Nothing was sent and the watch was moved to its next
   * look (VIL-564). Its own count, never `deferred`: that one is the composer failing,
   * and this is the sweep deciding a repeat is not worth a text.
   */
  nothingNew: number;
  /** Watches closed because the family's calendar already holds the activity. Nothing
   * was searched or sent (VIL-564). */
  onCalendar: number;
  /** Watches whose calendar check gave no answer — no household clock, an unreadable
   * calendar, a failed read, or an unsure one. The watch went on as before; counted so a
   * check that never answers is visible (rule #11). */
  calendarUnchecked: number;
}

function emptyResult(enabled: boolean): ActivityFollowUpResult {
  return {
    enabled,
    due: 0,
    sent: 0,
    sentEmptyHanded: 0,
    held: {
      not_enrolled: 0,
      opt_out_unread: 0,
      no_watch_consent: 0,
      quiet_hours: 0,
      sends_paused: 0,
    },
    unsendable: 0,
    cancelled: 0,
    deferred: 0,
    refusedAtSend: 0,
    failed: 0,
    deepRead: 0,
    deepUnread: 0,
    deepUnavailable: 0,
    watching: 0,
    watchUnrecorded: 0,
    nothingNew: 0,
    onCalendar: 0,
    calendarUnchecked: 0,
  };
}

/**
 * WHAT THE SWEEP NEEDS, on top of what a delivery needs.
 *
 * It EXTENDS {@link FollowUpDelivery} rather than restating it: the nine effects between
 * a set of picks and a parent's phone belong to the delivery, both callers hand over the
 * same object, and a second declaration of them is the seam a second implementation grows
 * out of. What is left here is what makes this the SWEEP — the due query, the recipient
 * read, the two researchers, the outbound gate and the cancellation.
 */
export interface ActivityFollowUpDeps extends FollowUpDelivery {
  loadDue: typeof loadDueCommitments;
  /** The parent who was actually texted the promise, read back off the row that carried
   * it. Never a household lookup: a co-parent did not ask this question. */
  resolveRecipient(database: Database, promise: OwedPromise): Promise<FollowUpRecipient | null>;
  reader: ActivityFamilyReader;
  /** REQUIRED (rule #11). The whole point of the sweep is that the search actually runs. */
  finder: ActivityFinder;
  /**
   * THE DIFFERENTIATOR, and required for the same reason the finder is. Without it this
   * sweep is a re-run of the same snippet search a day later, which is what it was and
   * what produced the benchmark defect. A sweep that could be wired with the deep pass
   * absent is a sweep that can silently be the old one.
   */
  deep: DeepResearcher;
  buildGate(database: Database): OutboundGatePorts;
  dedupeActive: typeof dedupeActive;
  cancelPromise: typeof cancelActivityPromise;
  /** Moves a watch whose look found nothing new to its next look. Required: without it a
   * silent watch stays due and is re-researched every hour (rule #11). */
  deferWatch: typeof deferCommitment;
  /** Reads whether the family's calendar already holds a watch's activity. Required: a
   * sweep wired without it would keep texting about a class the family already has. */
  calendarCheck: WatchCalendarCheck;
  /** Voids the one watch the check found on the calendar. */
  closeWatch: typeof closeWatchOnCalendar;
}

async function followUpAgeMonths(
  database: Database,
  reader: ActivityFamilyReader,
  familyId: string,
  childId: string | null,
): Promise<number[]> {
  if (!reader.familyFit) return [];
  try {
    const fit = await reader.familyFit(database, familyId, 'every_adult');
    return householdAgeMonthsFromFit(fit, childId);
  } catch (err) {
    console.error(
      { familyId, reason: err instanceof Error ? err.name : 'unknown' },
      'activity follow-up: family ages unread - catalog search runs without an age cut',
    );
    return [];
  }
}

/** Re-run the same catalog search the live find used: ages, day, time, and level. */
export async function findFollowUpCatalog(
  database: Database,
  deps: Pick<ActivityFollowUpDeps, 'finder' | 'reader'>,
  commitment: DueCommitment,
  query: Parameters<ActivityFinder['find']>[0],
): ReturnType<ActivityFinder['find']> {
  const stored = commitment.findConstraints ?? null;
  const ageMonths = await followUpAgeMonths(
    database,
    deps.reader,
    commitment.familyId,
    commitment.subjectChildId,
  );
  const day = acceptFindDay(stored?.day);
  const timeOfDay = acceptFindTimeOfDay(stored?.time);
  const level = stored?.level?.trim() || null;
  return deps.finder.find(query, {
    ...(ageMonths.length > 0 ? { ageMonths } : {}),
    ...(day ? { day } : {}),
    ...(timeOfDay ? { timeOfDay } : {}),
    ...(level ? { level } : {}),
  });
}

export async function runActivityFollowUpSweep(
  database: Database,
  deps: ActivityFollowUpDeps = defaultActivityFollowUpDeps(),
  now: Date = new Date(),
): Promise<ActivityFollowUpResult> {
  const allFamilies = f14Enabled();
  const allowlist = f14Allowlist();
  // The same dark-launch gate the other coach sweeps use, and for the same reason: this
  // message only exists for a family already texting Hale, so there is no world in which
  // F14 is off and this should still fire.
  if (!allFamilies && allowlist.size === 0) return emptyResult(false);

  const result = emptyResult(true);
  const due = (
    await deps.loadDue(database, 'activity_followup', now, MAX_FOLLOWUPS_PER_RUN)
  ).filter((row) => allFamilies || allowlist.has(row.familyId));
  result.due = due.length;

  for (const commitment of due) {
    try {
      await keepOne(database, deps, commitment, result, now);
    } catch (err) {
      result.failed += 1;
      // The promise stays OPEN, so the next tick tries again. Never the subject or the
      // body — the log carries ids and enums (rule #1).
      console.error(
        { err, commitmentId: commitment.id },
        'activity follow-up: send failed - promise left open for the next tick',
      );
      // A promise Hale made and did not keep is the failure this whole sweep exists to
      // prevent, and it retries silently — so the same row can fail every tick for a day
      // with nothing but log lines to show for it. Counted per household and per kind of
      // promise; the topic (which is the parent's own words) never travels.
      await captureAgentError({
        lane: 'commitments',
        kind: 'activity_followup',
        familyId: commitment.familyId,
      });
    }
  }
  return result;
}

async function keepOne(
  database: Database,
  deps: ActivityFollowUpDeps,
  commitment: DueCommitment,
  result: ActivityFollowUpResult,
  now: Date,
): Promise<void> {
  const subject = commitment.topic?.trim() ?? '';
  if (subject === '') {
    result.unsendable += 1;
    console.error(
      { commitmentId: commitment.id },
      'activity follow-up: the promise names no subject, nothing to search',
    );
    return;
  }
  const recipient = await deps.resolveRecipient(database, commitment);
  if (!recipient) {
    result.unsendable += 1;
    console.error(
      { commitmentId: commitment.id },
      'activity follow-up: the message that carried the promise no longer resolves to a parent',
    );
    return;
  }

  const verdict = await assertProactiveSendAllowed(
    {
      familyId: commitment.familyId,
      parentUserId: recipient.parentUserId,
      kind: 'activity_followup',
      now,
    },
    deps.buildGate(database),
  );
  if (!verdict.allowed) {
    // A family with no live channel can never be come back to, so the promise is VOIDED
    // with a reason rather than left to sit open forever reading as a debt Hale is
    // ignoring. Every other hold is temporary — quiet hours end, a week rolls over — so
    // those leave it open for the next tick.
    if (verdict.reason === 'not_enrolled') {
      await deps.cancelPromise(database, { familyId: commitment.familyId, now });
      result.cancelled += 1;
      return;
    }
    result.held[verdict.reason] += 1;
    return;
  }

  const dedupeKey = `activity_followup:${commitment.id}`;
  if (await deps.dedupeActive(dedupeKey, database)) return;

  // A WATCH ENDS WHEN THE FAMILY HAS THE ACTIVITY. Read before any search, so a class
  // already on their calendar costs neither a research pass nor a text. Only a watch
  // (heard facts set) is checked: the coach's first promise answers a question the
  // parent asked just now, whatever their calendar says.
  if (commitment.heardFacts !== null) {
    const calendar = await deps.calendarCheck.check(database, {
      familyId: commitment.familyId,
      parentUserId: recipient.parentUserId,
      subjectChildId: commitment.subjectChildId,
      subject,
      heardFacts: commitment.heardFacts,
      now,
    });
    if (calendar.outcome === 'on_calendar') {
      const closed = await deps.closeWatch(database, {
        commitmentId: commitment.id,
        familyId: commitment.familyId,
        now,
      });
      result.onCalendar += 1;
      console.info(
        { commitmentId: commitment.id, outcome: 'on_calendar', close: closed.status },
        'activity follow-up: the activity is already on the family calendar - watch closed, nothing sent',
      );
      return;
    }
    if (calendar.outcome === 'calendar_unchecked') {
      result.calendarUnchecked += 1;
      console.warn(
        { commitmentId: commitment.id, outcome: 'calendar_unchecked', reason: calendar.reason },
        'activity follow-up: the calendar check gave no answer - the watch goes on',
      );
    }
  }

  // Searched only AFTER the gate and the dedupe: a family who is over their budget or has
  // already been answered must not cost a web search (the per-search provider bill is the
  // reason this ordering is not merely tidy).
  const [place, stage, householdNames] = await Promise.all([
    deps.reader.place(database, commitment.familyId),
    deps.reader.stage(database, commitment.familyId, commitment.subjectChildId),
    deps.reader.householdNames(database, commitment.familyId),
  ]);
  // Phase 0 AGAIN, a day later. The subject cleared it when the promise was made, but the
  // household can have changed since — a child added this morning is a name that must not
  // cross the border this afternoon (rule #1). A subject that no longer clears is not
  // searched and the promise stays open for a human to see in the overdue count.
  const stored = commitment.findConstraints ?? null;
  const deidentified = deidentifyActivityQuery({
    subject,
    window: stored?.window ?? null,
    town: place.status === 'known' ? place.town : null,
    stage,
    householdNames,
  });
  if (!deidentified.ok) {
    result.unsendable += 1;
    console.error(
      { commitmentId: commitment.id, refusal: deidentified.refusal },
      'activity follow-up: the stored subject or the family place no longer clears de-identification',
    );
    return;
  }

  // THE DEEP PASS FIRST. This is where the sweep stopped being a re-run of the inline
  // search: the researcher runs site-scoped searches into the operator's own domain, opens
  // the pages those surface, and comes back with dated slots that each cite the page they
  // were read off. What it hands back is a richer ActivityPick, so the composer below is
  // unchanged — it just has something worth writing about.
  // A FOLLOW-UP PICK, not an `ActivityPick`. The deep pass returns slots carrying the
  // registration fact, and the wider type is what lets the composer be handed it: widening
  // them to `ActivityPick` here compiled fine, kept the field at runtime, and made it
  // invisible to every reader downstream — which is exactly how it got dropped.
  let picks: FollowUpPick[] = [];
  let held: FollowUpPick[] = [];
  let researched = false;
  let searched: EmptySearch | undefined;
  const evidence = noEvidence();
  // WHAT THE PAGES LICENSE, and nothing else licenses a sentence about what a page does
  // not carry (evidence.ts `PageVerdict`). It starts at the most restrictive value and is
  // only ever widened by a deep pass that actually opened something: a shallow snippet
  // answer has read no page at all.
  let pageEvidence: PageVerdict = 'no_page_read';
  // Toronto catalog first. The deep pass opens registration pages and can come
  // back with general links that have no day, time, or price. The catalog already
  // has those facts, filtered the same way as the live search.
  if (isTorontoTown(deidentified.query.town)) {
    const catalog = await findFollowUpCatalog(database, deps, commitment, deidentified.query);
    if (catalog.found && catalog.picks.length > 0) {
      researched = true;
      const foundPicks = [...catalog.picks];
      if (foundPicks.length > SLOTS_IN_TEXT) {
        picks = foundPicks.slice(0, SLOTS_IN_TEXT);
        held = foundPicks.slice(SLOTS_IN_TEXT);
      } else {
        picks = foundPicks;
      }
    }
  }
  if (
    !researched &&
    result.deepRead + result.deepUnread + result.deepUnavailable < MAX_DEEP_PER_RUN
  ) {
    const deep = await deps.deep.research(deidentified.query);
    if (deep.status === 'read') {
      result.deepRead += 1;
      researched = true;
      evidence.deepRead = 1;
      evidence.searchResults = deep.searchResults;
      evidence.pagesRead = deep.pagesRead;
      evidence.pagesRefused = deep.pagesRefused;
      pageEvidence = deep.pageVerdict;
      // The text carries the best one or two. The rest stay in the chat until the parent
      // asks. Slicing here, rather than asking the model for a shortlist, is what makes
      // "there are more" true of a real remainder.
      ({ picks, held } = textSlots(deep.slots));
    } else if (deep.status === 'unread') {
      // It reached the web and could not open one page — every fetch refused or
      // unreachable, which the live probe showed is a real and common shape. It knows
      // nothing about what those pages carry, so it must not compose a message that says
      // they carry nothing. The shallow search below still runs, and its snippets still
      // hold real finds; what is lost is the dated detail, not the answer.
      result.deepUnread += 1;
      evidence.deepUnread = 1;
      evidence.searchResults = deep.searchResults;
      evidence.pagesRefused = deep.pagesRefused;
      console.error(
        { commitmentId: commitment.id, pagesRefused: deep.pagesRefused },
        'activity follow-up: deep pass opened no page - falling back to the shallow search',
      );
    } else {
      // The leg never ran. Counted rather than passed over in silence: this is the
      // branch a timing-out research turn spent every tick of 2026-08-22 in, and it was
      // the only one of the three with no number attached (rule #11).
      result.deepUnavailable += 1;
      console.error(
        { commitmentId: commitment.id, reason: deep.reason },
        'activity follow-up: deep pass unavailable - falling back to the shallow search',
      );
    }
  }

  if (!researched) {
    const found = await findFollowUpCatalog(database, deps, commitment, deidentified.query);
    if (!found.found && found.reason !== 'no_picks') {
      // The search itself could not run. That is not news, it is an outage — so nothing is
      // sent and the promise stays open for the next tick, which is exactly the difference
      // between "there is nothing on" and "I could not look".
      result.deferred += 1;
      console.error(
        { commitmentId: commitment.id, reason: found.reason },
        'activity follow-up: the search could not run - promise left open for the next tick',
      );
      return;
    }
    const foundPicks = found.found ? [...found.picks] : [];
    // Same cut as the deep pass, and only when there is an overflow, so a one- or
    // two-pick message stays the message it already was.
    if (foundPicks.length > SLOTS_IN_TEXT) {
      picks = foundPicks.slice(0, SLOTS_IN_TEXT);
      held = foundPicks.slice(SLOTS_IN_TEXT);
    } else {
      picks = foundPicks;
    }
    if (!found.found) searched = found.searched;
  }
  evidence.picks = picks.length;

  // A WATCH SENDS NEWS OR NOTHING. A row with heard facts is a continuation: its last
  // follow-up already went out, and this look is worth a text only if it found a time,
  // price, date or opening the parent was not given then. Otherwise silence, and the
  // watch stays owed on its own clock (VIL-564). The coach's first promise has no heard
  // facts and always gets its answer.
  if (commitment.heardFacts !== null && !learnedSomethingNew(picks, commitment.heardFacts)) {
    result.nothingNew += 1;
    const deferred = await deps.deferWatch(database, {
      commitmentId: commitment.id,
      familyId: commitment.familyId,
      dueAt: new Date(now.getTime() + ACTIVITY_WATCH_DUE_HOURS * 3_600_000),
      reason: 'nothing_new',
    });
    console.info(
      { commitmentId: commitment.id, outcome: 'nothing_new', deferral: deferred.status },
      'activity follow-up: the watch found nothing the parent has not heard - nothing sent',
    );
    return;
  }

  // THE SEND HALF, shared verbatim with the question-time deep job (deliver.ts). Nine
  // steps in a fixed order, seven of them added because one had gone wrong in production
  // — and exactly one copy of them, so the two callers cannot drift.
  const outcome = await deliverFollowUp(
    database,
    deps,
    {
      commitmentId: commitment.id,
      familyId: commitment.familyId,
      subjectChildId: commitment.subjectChildId,
      subject,
      recipient,
      dedupeKey,
      optOut: verdict.optOut,
      picks,
      held,
      pageEvidence,
      evidence,
      heardFacts: commitment.heardFacts,
      askLanguage: commitment.askLanguage,
      findConstraints: commitment.findConstraints ?? null,
      ...(searched ? { searched } : {}),
      lane: 'candidate',
    },
    now,
  );
  if (outcome.status === 'deferred') {
    result.deferred += 1;
    return;
  }
  if (outcome.status === 'refused_at_send') {
    result.refusedAtSend += 1;
    return;
  }
  if (outcome.status === 'skipped' || outcome.status === 'queued') return;
  result.sent += 1;
  if (outcome.emptyHanded) result.sentEmptyHanded += 1;
  if (outcome.watchRecorded === true) result.watching += 1;
  if (outcome.watchRecorded === false) result.watchUnrecorded += 1;
}

// ── prod wiring ──────────────────────────────────────────────────────────────

/** What the recipient resolver reads off a promise row. */
export type OwedPromise = Pick<DueCommitment, 'familyId' | 'createdFrom' | 'askLanguage'>;

/**
 * The parent the promise went to, the thread it went to them in, and the language it is
 * answered in.
 *
 * `deep-followup-now` decides the last two, for the deep job and the sweep alike. Lit, a
 * promise made in a 1:1 iMessage chat is answered under the parent's ask there, in the
 * language of that ask. Dark, there is no thread, so the family's outbound router picks
 * the target as it did before the flag, in the parent's one proactive language (VIL-572).
 */
export async function resolveFollowUpRecipient(
  database: Database,
  promise: OwedPromise,
): Promise<FollowUpRecipient | null> {
  const [row] = await database
    .select({
      parentUserId: schema.channelMessages.parentUserId,
      conversationId: schema.channelMessages.relatedConversationId,
      proactiveLanguage: schema.users.proactiveLanguage,
      familyLanguage: schema.families.primaryLanguage,
      channel: schema.channelMessages.channel,
      providerChatId: schema.channelMessages.providerChatId,
      carriedAt: schema.channelMessages.createdAt,
    })
    .from(schema.channelMessages)
    .innerJoin(schema.users, eq(schema.users.id, schema.channelMessages.parentUserId))
    .innerJoin(schema.families, eq(schema.families.id, schema.channelMessages.familyId))
    .where(eq(schema.channelMessages.id, promise.createdFrom))
    .limit(1);
  // No user row means there is nobody to write to: the outcome the sweep already names.
  if (!row?.parentUserId) return null;
  // VIL-572 · the one proactive language: dark always, and lit when no tag was read.
  const stored = parentLanguage(row.proactiveLanguage, row.familyLanguage);
  const lit = isEnabled('deep-followup-now', promise.familyId);
  return {
    parentUserId: row.parentUserId,
    conversationId: row.conversationId ?? null,
    language: lit ? (acceptReplyLanguage(promise.askLanguage) ?? stored) : stored,
    thread: lit ? await oneToOneThread(database, row) : null,
  };
}

/**
 * The 1:1 iMessage chat a promise was carried in, and the parent's ask to thread under, or
 * null. The ask is this parent's latest text in that chat at or before the reply that
 * carried the promise — the inbound that reply answered, which is what every router reply
 * threads under. Only when the door saw that ask as 1:1: a group, an SMS row, an ask with
 * no provider id, or one the door never said anything about is null, and the answer is
 * routed as it always was.
 */
async function oneToOneThread(
  database: Database,
  carrying: {
    parentUserId: string;
    channel: string;
    providerChatId: string | null;
    carriedAt: Date;
  },
): Promise<{ chatId: string; messageId: string } | null> {
  if (carrying.channel !== 'imessage' || !carrying.providerChatId) return null;
  const [ask] = await database
    .select({
      providerMessageId: schema.channelMessages.providerMessageId,
      inGroup: schema.channelMessages.inGroup,
    })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.parentUserId, carrying.parentUserId),
        eq(schema.channelMessages.providerChatId, carrying.providerChatId),
        eq(schema.channelMessages.direction, 'in'),
        lte(schema.channelMessages.createdAt, carrying.carriedAt),
      ),
    )
    .orderBy(desc(schema.channelMessages.createdAt))
    .limit(1);
  if (ask?.inGroup !== false || !ask.providerMessageId) return null;
  return { chatId: carrying.providerChatId, messageId: ask.providerMessageId };
}

export function defaultActivityFollowUpDeps(): ActivityFollowUpDeps {
  return {
    loadDue: loadDueCommitments,
    resolveRecipient: resolveFollowUpRecipient,
    reader: productionActivityFamilyReader(),
    finder: createActivityFinder(pipelineClient),
    // The deep researcher rides the ACTIVITY client, not the pipeline one: it opens pages
    // and a live probe put one research turn between 50 and 130 seconds, which is well
    // past the pipeline client's patience (see ACTIVITY_CLIENT_OPTIONS).
    deep: createDeepResearcher(activityClient),
    composer: createFollowUpComposer(pipelineClient),
    buildGate: buildOutboundGatePorts,
    dedupeActive,
    resolveSendablePhone,
    transport: createOutboundTransport(),
    recordSend: async (database, write) => {
      const [row] = await database
        .insert(schema.channelMessages)
        .values({
          familyId: write.familyId,
          parentUserId: write.parentUserId,
          channel: write.channel ?? 'sms',
          direction: 'out',
          category: 'activity_followup',
          templateKey: write.templateKey,
          dedupeKey: write.dedupeKey,
          providerMessageId: write.providerMessageId,
          providerChatId: write.providerChatId ?? null,
          status: acceptedStatus(write.channel ?? 'sms'),
          relatedConversationId: write.relatedConversationId,
          sentAt: write.sentAt,
        })
        .returning({ id: schema.channelMessages.id });
      if (!row) throw new Error('activity follow-up: channel_messages insert returned no row');
      return row.id;
    },
    audit: async (database, row) => {
      await database.insert(schema.auditLog).values(row as never);
    },
    threadMessage: threadProactiveMessage,
    fulfillCommitment,
    cancelPromise: cancelActivityPromise,
    deferWatch: deferCommitment,
    calendarCheck: createWatchCalendarCheck(createWatchCalendarReader(pipelineClient)),
    closeWatch: closeWatchOnCalendar,
    refuseUnbackedSend,
    recordWatch: (database, input) =>
      recordActivityPromise(database, input, defaultActivityPromisePorts()),
  };
}
