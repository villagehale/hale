import { type AgentCommitment, type Database, schema } from '@hale/db';
import { and, asc, eq, isNull, lte, notInArray } from 'drizzle-orm';

/**
 * MEM-10 · THE OPEN-LOOPS LEDGER — Hale's own promises, as data.
 *
 * THE INVARIANT: every surface that PROMISES writes here; every surface that asks what
 * Hale OWES reads here.
 *
 * It is written down because the alternative is what shipped. "Your first weekend find
 * lands in a day or two" is a commitment with a clock on it, and until this module the
 * only thing holding it was the hope that the 48h sweep would select that family — a
 * sentence in a transcript, in a product whose transcript is going to be compacted. An
 * agent's own commitments are precisely the content that cannot survive as prose, which
 * is the whole argument for rows: a promise nobody can query is a promise nobody can be
 * shown to have broken.
 *
 * THREE DISCIPLINES, and each one is a defect this module exists to make unexpressible:
 *
 *   1. SEND-TIME ONLY. A promise is minted against the outbound `channel_messages` row
 *      that CARRIED it (lib/health/told.ts's rule, for the same reason): composing is
 *      not promising, and a message that never reached a transport must not put a family
 *      in the overdue column. No ledger row, no debt — named, logged, never silent.
 *   2. ONE OPEN PROMISE OF A KIND PER FAMILY, enforced by a partial unique index rather
 *      than by care. It is what lets the fulfilling surface close "the first-find promise
 *      for this family" without a correlation id, and it is why a re-fired webhook cannot
 *      mint the same debt twice.
 *   3. OVERDUE IS A QUERY, not a state. Nothing marks a promise late; `due_at < now` on
 *      an open row IS late. A sweep cannot forget to flag what it never has to write.
 *
 * Nothing in here throws. Every writer runs AFTER a message has already gone to a parent,
 * where an exception buys a carrier retry and a duplicate send — so each failure comes
 * back as a named outcome with the cost stated in the log (rule #11).
 */

export type CommitmentKind = AgentCommitment['commitmentKind'];

/**
 * Why an open promise was voided rather than kept. A closed vocabulary, because this
 * string is the ledger's only account of a debt that stopped being owed without anyone
 * delivering on it.
 */
export type CommitmentCancelReason =
  | 'shortlist_declined'
  | 'channel_revoked'
  /**
   * A newer offer of the same kind replaced this one. The only reason in this list a
   * production path spends today, and it exists because the partial unique index makes
   * superseding the ONLY way to offer twice: without it a family who ignored one plan
   * offer could never be offered another, forever, and the second offer's insert would
   * conflict in silence.
   */
  | 'plan_offer_superseded'
  /**
   * The parent said yes and the child turned out to be outside the method's verified
   * age gate. The promise was a PLAN, and a refusal does not keep it — so the debt is
   * voided rather than marked kept, which also stops a second yes re-refusing forever.
   */
  | 'plan_age_gated'
  /** The same supersede, for the health checkpoint's booking offer: the nudge that just
   * went out is the offer now, and the one before it is no longer what a yes answers. */
  | 'checkup_offer_superseded'
  /**
   * The same supersede again, for the coach's activity promise. A parent who asks about
   * swimming and then about gymnastics is owed ONE follow-up: the newest promise is the
   * one Hale just made, and two open rows would be two sweeps texting the same family in
   * the same hour about two halves of one conversation.
   */
  | 'activity_promise_superseded'
  /**
   * The same supersede once more, for the founder's welcome offer. Two families can
   * arrive from a poster inside one TTL, and the partial unique index permits one open
   * offer of a kind per family — so without this the second ping would be sent and its
   * row silently refused, leaving a YES that texts the FIRST family. The newest ping is
   * the offer now; the one before it is voided out loud rather than mis-answered.
   */
  | 'founder_welcome_superseded'
  /** The founder said no. The note was never sent, so the promise was not kept — voided,
   * with the reason that says a person decided it rather than a clock running out. */
  | 'founder_welcome_declined'
  /**
   * The last course page this family was having watched stopped being watched without an
   * opening ever being delivered — it expired, the season closed, the page became
   * unreadable, or the text Hale sent could not be confirmed. The promise was "I'll text
   * you when a spot opens", and none of those endings is that text arriving, so the debt
   * is voided out loud rather than filed as kept. ('channel_revoked' covers the household
   * that left instead: the reason is the leaving, not the watch.)
   */
  | 'spot_watch_ended'
  /**
   * The activity a watch was following up on is already on the family's calendar
   * (VIL-564). The promise was "I'll text you when I learn more"; the family has it, so
   * nothing is left to tell them, and no message made good on it — voided, not kept.
   */
  | 'already_on_calendar';

/**
 * What became of a promise. `already_open` is deliberately NOT folded into either of the
 * other two (rule #11): it is neither a fresh debt nor a failure, and a caller that
 * cannot tell them apart cannot tell a duplicate tick from a lost write.
 */
export type CommitmentRecordOutcome =
  | { status: 'recorded'; commitmentId: string }
  | { status: 'already_open' }
  | { status: 'not_recorded'; reason: 'no_ledger_row' | 'write_failed' };

/** What became of a closure. `none_open` is the common outcome and not a failure — most
 * messages answer no promise at all. */
export type CommitmentCloseOutcome =
  | { status: 'closed'; commitmentIds: string[] }
  | { status: 'none_open' }
  | { status: 'not_closed'; reason: 'no_ledger_row' | 'write_failed' };

/** A Postgres error's message and detail can carry the failing row's values, summary
 * included, so a log keeps the SQLSTATE only. */
function pgErrorCode(err: unknown): string {
  return err instanceof Error && 'code' in err && typeof err.code === 'string'
    ? err.code
    : 'unknown';
}

/** The predicate that IS "still owed": not kept, not voided. Written once so a reader
 * and the unique index cannot disagree about what open means. */
function openPredicate() {
  return and(
    isNull(schema.agentCommitments.fulfilledAt),
    isNull(schema.agentCommitments.cancelledAt),
  );
}

/**
 * Record that a message which HAS BEEN SENT made this family a promise.
 *
 * Called with the id of the ledger row that carried it, so a compose that never reached
 * a transport — and therefore has no row — cannot put anyone in Hale's debt.
 */
export async function recordCommitment(
  database: Database,
  input: {
    familyId: string;
    kind: CommitmentKind;
    /** The promise in one short, parent-safe sentence (rule #1). */
    summary: string;
    /** WHICH plan, for the kinds that have a subject — a `PlanTopic`, never free text.
     * Omitted by the kinds that do not (see the column's own note). */
    topic?: string | null;
    /** WHOSE plan, when one child was named. Null for a household question. */
    subjectChildId?: string | null;
    /** WHICH OTHER HOUSEHOLD the promise is about, for the one kind whose subject is not
     * the family it is owed to (see the column's own note). Null for every other kind. */
    subjectFamilyId?: string | null;
    /** The schedule facts the message that carried this promise already told the parent
     * (the column's own note). Only an activity watch writes it; null for every other kind. */
    heardFacts?: readonly string[] | null;
    /** The language tag of the parent's ask an activity promise answers (the column's own
     * note). Null for every other kind, and when the screen read none. */
    askLanguage?: string | null;
    /** Structured find fields for an activity follow-up. Null for every other kind. */
    findConstraints?: {
      window?: string | null;
      day?: string | null;
      time?: string | null;
      level?: string | null;
    } | null;
    dueAt: Date;
    channelMessageId: string | null;
  },
): Promise<CommitmentRecordOutcome> {
  if (input.channelMessageId === null) {
    console.error(
      { familyId: input.familyId, kind: input.kind },
      'commitments: promise made with no ledger row - not recorded, this debt is invisible',
    );
    return { status: 'not_recorded', reason: 'no_ledger_row' };
  }
  const channelMessageId = input.channelMessageId;
  try {
    const row = await database.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(schema.agentCommitments)
        .values({
          familyId: input.familyId,
          commitmentKind: input.kind,
          summary: input.summary,
          topic: input.topic ?? null,
          subjectChildId: input.subjectChildId ?? null,
          subjectFamilyId: input.subjectFamilyId ?? null,
          heardFacts: input.heardFacts ? [...input.heardFacts] : null,
          askLanguage: input.askLanguage ?? null,
          findConstraints: input.findConstraints ?? null,
          dueAt: input.dueAt,
          createdFrom: channelMessageId,
        })
        // The partial unique index refuses a second open promise of this kind. A tick that
        // ran twice must cost one rejected insert, never a second debt.
        .onConflictDoNothing()
        .returning({ id: schema.agentCommitments.id });
      if (!inserted) return null;
      // `summary` and `topic` stay out of `after`: the summary is free text that may name a
      // child, and an activity follow-up's topic is the search phrase it is built from.
      await tx.insert(schema.auditLog).values({
        familyId: input.familyId,
        actor: 'system',
        actionTaken: 'commitment_recorded',
        targetTable: 'agent_commitments',
        targetId: inserted.id,
        after: { kind: input.kind, dueAt: input.dueAt },
      });
      return inserted;
    });
    if (!row) return { status: 'already_open' };
    return { status: 'recorded', commitmentId: row.id };
  } catch (err) {
    console.error(
      { code: pgErrorCode(err), familyId: input.familyId, kind: input.kind },
      'commitments: promise write failed - this debt is invisible',
    );
    return { status: 'not_recorded', reason: 'write_failed' };
  }
}

/**
 * Mark this family's open promise of `kind` as KEPT, by the message that kept it.
 *
 * `fulfilledBy` is the point: a kept promise says what kept it, so the receipts surface
 * can show the parent the message rather than Hale's own word for it. The schema's
 * closure check forbids the half-row, and so does this — a fulfilment with nothing to
 * point at is refused rather than written.
 */
export async function fulfillCommitment(
  database: Database,
  input: {
    familyId: string;
    kind: CommitmentKind;
    /** The `channel_messages` id of the message that made good on the promise. */
    channelMessageId: string | null;
    now: Date;
  },
): Promise<CommitmentCloseOutcome> {
  if (input.channelMessageId === null) {
    console.error(
      { familyId: input.familyId, kind: input.kind },
      'commitments: fulfilment with no ledger row - promise left open, Hale will read as still owing it',
    );
    return { status: 'not_closed', reason: 'no_ledger_row' };
  }
  return close(
    database,
    { familyId: input.familyId, kind: input.kind },
    { fulfilledAt: input.now, fulfilledBy: input.channelMessageId },
    {
      actionTaken: 'commitment_fulfilled',
      after: { kind: input.kind, fulfilledBy: input.channelMessageId },
    },
  );
}

/**
 * Void this family's open promise of `kind` — it can no longer be kept, and that is not
 * a failure to report as one. The reason is required by the schema and by the argument:
 * a debt that disappears without an account of why is the one closure a ledger must not
 * be able to express.
 *
 * ONE PRODUCTION CALLER: the spot watch (channel/spots/promise.ts), which voids its
 * promise when the last page a household was having watched stops being watched without
 * the text it promised ever arriving. The other candidate trigger — a parent revoking the
 * approval a registration plan rested on — is still a send-policy call, the same boundary
 * that keeps the overdue sweep from texting anyone in v1.
 */
export async function cancelCommitment(
  database: Database,
  input: {
    familyId: string;
    kind: CommitmentKind;
    reason: CommitmentCancelReason;
    now: Date;
    /** Void only this row. Set by a caller that decided about ONE promise it read
     * earlier, so a newer promise written in between is never voided by that decision. */
    commitmentId?: string;
  },
): Promise<CommitmentCloseOutcome> {
  return close(
    database,
    { familyId: input.familyId, kind: input.kind, commitmentId: input.commitmentId },
    { cancelledAt: input.now, cancelledReason: input.reason },
    { actionTaken: 'commitment_cancelled', after: { kind: input.kind, reason: input.reason } },
  );
}

/**
 * Move one open promise's due time — it is still owed, and not yet.
 *
 * The one production caller is the activity sweep's `nothing_new` outcome (VIL-564): the
 * research ran, it found nothing the parent has not already been told, so nothing is sent
 * and the watch is pushed to its next look. Neither kept (no message made good on it) nor
 * voided (Hale still owes the answer), so it is the one ledger write that is not a
 * closure — and it still writes its audit row in the same transaction (rule #6).
 *
 * Scoped by id AND the open predicate, so a promise closed between the read and this
 * write is never reopened onto a new clock.
 */
export async function deferCommitment(
  database: Database,
  input: { commitmentId: string; familyId: string; dueAt: Date; reason: 'nothing_new' },
): Promise<{ status: 'deferred' } | { status: 'none_open' } | { status: 'not_deferred' }> {
  try {
    const moved = await database.transaction(async (tx) => {
      const rows = await tx
        .update(schema.agentCommitments)
        .set({ dueAt: input.dueAt })
        .where(
          and(
            eq(schema.agentCommitments.id, input.commitmentId),
            eq(schema.agentCommitments.familyId, input.familyId),
            openPredicate(),
          ),
        )
        .returning({
          id: schema.agentCommitments.id,
          kind: schema.agentCommitments.commitmentKind,
        });
      const [row] = rows;
      if (!row) return false;
      await tx.insert(schema.auditLog).values({
        familyId: input.familyId,
        actor: 'system',
        actionTaken: 'commitment_deferred',
        targetTable: 'agent_commitments',
        targetId: row.id,
        after: { kind: row.kind, dueAt: input.dueAt, reason: input.reason },
      });
      return true;
    });
    return moved ? { status: 'deferred' } : { status: 'none_open' };
  } catch (err) {
    console.error(
      { code: pgErrorCode(err), commitmentId: input.commitmentId },
      'commitments: defer failed - promise left due, the next tick looks again',
    );
    return { status: 'not_deferred' };
  }
}

/** The one closing write. Scoped by the open predicate, so a promise already kept or
 * already voided is never reopened or re-stamped by a later surface. Each closed row gets
 * its audit row in the same transaction, so a refused audit leaves the promise open. */
async function close(
  database: Database,
  target: { familyId: string; kind: CommitmentKind; commitmentId?: string | undefined },
  patch: Record<string, unknown>,
  audit: Pick<typeof schema.auditLog.$inferInsert, 'actionTaken' | 'after'>,
): Promise<CommitmentCloseOutcome> {
  try {
    const rows = await database.transaction(async (tx) => {
      const closed = await tx
        .update(schema.agentCommitments)
        .set(patch)
        .where(
          and(
            eq(schema.agentCommitments.familyId, target.familyId),
            eq(schema.agentCommitments.commitmentKind, target.kind),
            target.commitmentId === undefined
              ? undefined
              : eq(schema.agentCommitments.id, target.commitmentId),
            openPredicate(),
          ),
        )
        .returning({ id: schema.agentCommitments.id });
      if (closed.length === 0) return closed;
      await tx.insert(schema.auditLog).values(
        closed.map((row) => ({
          familyId: target.familyId,
          actor: 'system',
          targetTable: 'agent_commitments',
          targetId: row.id,
          ...audit,
        })),
      );
      return closed;
    });
    if (rows.length === 0) return { status: 'none_open' };
    return { status: 'closed', commitmentIds: rows.map((row) => row.id) };
  } catch (err) {
    console.error(
      { code: pgErrorCode(err), familyId: target.familyId, kind: target.kind },
      'commitments: close failed - promise left open, Hale will read as still owing it',
    );
    return { status: 'not_closed', reason: 'write_failed' };
  }
}

/** One promise Hale still owes this family. */
export interface OpenCommitment {
  id: string;
  kind: CommitmentKind;
  summary: string;
  dueAt: Date;
  /** Past its due time and still open — the state the family can feel. */
  overdue: boolean;
  /** Whose promise it is, when it was about one child. */
  subjectChildId: string | null;
}

/**
 * THE open promise of one kind for one family, or null.
 *
 * Singular by construction, not by `.limit(1)`: the partial unique index permits at
 * most one, which is the property the whole offer→YES flow rests on. A `.limit(1)`
 * would read the same way today and would quietly pick a winner if the index were ever
 * dropped, so the query does not sort — if two rows ever come back, that is a broken
 * invariant and it is better seen than smoothed over.
 */
export async function loadOpenCommitment(
  database: Database,
  familyId: string,
  kind: CommitmentKind,
): Promise<{
  id: string;
  summary: string;
  topic: string | null;
  subjectChildId: string | null;
  subjectFamilyId: string | null;
  dueAt: Date;
  /** When the promise was minted, after the message that carried it was sent. */
  createdAt: Date;
  /** The outbound `channel_messages` row that carried it (provenance text). The router
   * dates the ask by that row's recorded send (VIL-302, ledger.ts `sendRecordedAt`). */
  createdFrom: string;
} | null> {
  const rows = await database
    .select({
      id: schema.agentCommitments.id,
      summary: schema.agentCommitments.summary,
      topic: schema.agentCommitments.topic,
      subjectChildId: schema.agentCommitments.subjectChildId,
      subjectFamilyId: schema.agentCommitments.subjectFamilyId,
      dueAt: schema.agentCommitments.dueAt,
      createdAt: schema.agentCommitments.createdAt,
      createdFrom: schema.agentCommitments.createdFrom,
    })
    .from(schema.agentCommitments)
    .where(
      and(
        eq(schema.agentCommitments.familyId, familyId),
        eq(schema.agentCommitments.commitmentKind, kind),
        openPredicate(),
      ),
    );
  return rows[0] ?? null;
}

/**
 * ONE promise, by id, and only while it is still owed.
 *
 * The reader a QUEUED job needs. A sweep asks "who is due?"; a job carries a pointer and
 * has to ask "is this still mine to keep?" — and the open predicate in the WHERE clause
 * is what makes the answer safe. A promise fulfilled between the enqueue and the run
 * (the parent asked again, the hourly sweep got there first, the job was redelivered
 * after its own send) comes back null, and a null is a job that drops rather than a
 * second text about the same question.
 *
 * The row shape is {@link DueCommitment}'s on purpose: the job and the sweep run the same
 * delivery over it, so they must be reading the same thing.
 */
export async function loadOpenCommitmentById(
  database: Database,
  id: string,
): Promise<DueCommitment | null> {
  const [row] = await database
    .select({
      id: schema.agentCommitments.id,
      familyId: schema.agentCommitments.familyId,
      topic: schema.agentCommitments.topic,
      summary: schema.agentCommitments.summary,
      createdFrom: schema.agentCommitments.createdFrom,
      subjectChildId: schema.agentCommitments.subjectChildId,
      heardFacts: schema.agentCommitments.heardFacts,
      askLanguage: schema.agentCommitments.askLanguage,
      findConstraints: schema.agentCommitments.findConstraints,
      dueAt: schema.agentCommitments.dueAt,
    })
    .from(schema.agentCommitments)
    .where(and(eq(schema.agentCommitments.id, id), openPredicate()))
    .limit(1);
  return row ?? null;
}

/** One promise, anywhere, that has come due — the shape a sweep acts on. */
export interface DueCommitment {
  id: string;
  familyId: string;
  topic: string | null;
  /** The promise in Hale's own words — the method name, for the kinds that carry one.
   * The check-in composer grounds on it so the question is about the plan they actually
   * ran rather than about the topic in the abstract. */
  summary: string;
  /** The outbound row that carried the promise. The sweep reads the RECIPIENT back off
   * it: the parent who was texted is the one owed the follow-up, and a household read
   * would text a co-parent about a plan they never asked for. */
  createdFrom: string;
  /** WHOSE promise, when one child was named. The activity sweep grounds its re-run
   * search on this child's stage, so a household promise and a promise about the
   * three-year-old are two different searches. Null for a household one. */
  subjectChildId: string | null;
  /** What the parent has already been told on this subject — set on an activity watch,
   * null on every promise no follow-up has answered yet (the column's own note). */
  heardFacts: string[] | null;
  /** The language tag of the parent's ask an activity promise answers — null on every
   * other kind, and when the screen read none (the column's own note). */
  askLanguage: string | null;
  /** Structured find fields stored with an activity promise. Absent on older rows. */
  findConstraints?: {
    window?: string | null;
    day?: string | null;
    time?: string | null;
    level?: string | null;
  } | null;
  dueAt: Date;
}

/**
 * Every family's open promise of `kind` whose time has come, oldest first.
 *
 * The cross-family read the check-in sweep runs each hour. It selects on the SAME
 * open predicate the index is partial on, so an hourly scan touches only the handful
 * of rows still outstanding rather than the whole history of Hale's promises.
 */
export async function loadDueCommitments(
  database: Database,
  kind: CommitmentKind,
  now: Date,
  limit: number,
): Promise<DueCommitment[]> {
  return database
    .select({
      id: schema.agentCommitments.id,
      familyId: schema.agentCommitments.familyId,
      topic: schema.agentCommitments.topic,
      summary: schema.agentCommitments.summary,
      createdFrom: schema.agentCommitments.createdFrom,
      subjectChildId: schema.agentCommitments.subjectChildId,
      heardFacts: schema.agentCommitments.heardFacts,
      askLanguage: schema.agentCommitments.askLanguage,
      findConstraints: schema.agentCommitments.findConstraints,
      dueAt: schema.agentCommitments.dueAt,
    })
    .from(schema.agentCommitments)
    .where(
      and(
        eq(schema.agentCommitments.commitmentKind, kind),
        lte(schema.agentCommitments.dueAt, now),
        openPredicate(),
      ),
    )
    .orderBy(asc(schema.agentCommitments.dueAt))
    .limit(limit);
}

/**
 * Everything Hale still owes this family, soonest first.
 *
 * Ordered by due time rather than by age because that is the order a chief of staff
 * would say them in, and it is the order they will be recited in at the END of the
 * coach's assembled context (the recitation position — a promise held in recent
 * attention rather than buried at the top of a window).
 */
export async function loadOpenCommitments(
  database: Database,
  familyId: string,
  now: Date,
): Promise<OpenCommitment[]> {
  const rows = await database
    .select({
      id: schema.agentCommitments.id,
      commitmentKind: schema.agentCommitments.commitmentKind,
      summary: schema.agentCommitments.summary,
      dueAt: schema.agentCommitments.dueAt,
      subjectChildId: schema.agentCommitments.subjectChildId,
    })
    .from(schema.agentCommitments)
    .where(and(eq(schema.agentCommitments.familyId, familyId), openPredicate()))
    .orderBy(asc(schema.agentCommitments.dueAt));
  return rows.map((row) => ({
    id: row.id,
    kind: row.commitmentKind,
    summary: row.summary,
    dueAt: row.dueAt,
    overdue: row.dueAt.getTime() < now.getTime(),
    subjectChildId: row.subjectChildId,
  }));
}

/**
 * What Hale owes, right now, across every family — the founder-digest read.
 *
 * `openCommitments` is carried alongside the overdue counts so the digest can tell an
 * empty ledger from a ledger with nothing late. "0 overdue" means two completely
 * different things in those two worlds, and only one of them is good news.
 */
export interface CommitmentDebt {
  /** Distinct families owed something past due — what a founder actually acts on. */
  overdueFamilies: number;
  overdueCommitments: number;
  openCommitments: number;
}

/**
 * A POINT-IN-TIME read, not a windowed one. Debt is a balance rather than a flow: a
 * promise made three weeks ago and still unkept is exactly the thing a weekly window
 * would hide.
 */
export async function aggregateCommitmentDebt(
  database: Database,
  now: Date,
  excludeFamilyIds?: readonly string[],
): Promise<CommitmentDebt> {
  // An empty list is not a filter. Omitted, every open promise counts — which is how
  // an unset METRICS_EXCLUDED_FAMILY_IDS counts a QA household's debt as the product's.
  const excluded =
    excludeFamilyIds && excludeFamilyIds.length > 0
      ? notInArray(schema.agentCommitments.familyId, [...excludeFamilyIds])
      : undefined;
  const rows = await database
    .select({
      familyId: schema.agentCommitments.familyId,
      dueAt: schema.agentCommitments.dueAt,
    })
    .from(schema.agentCommitments)
    .where(and(openPredicate(), excluded));

  const overdueFamilies = new Set<string>();
  let overdueCommitments = 0;
  for (const row of rows) {
    if (row.dueAt.getTime() >= now.getTime()) continue;
    overdueCommitments += 1;
    overdueFamilies.add(row.familyId);
  }
  return {
    overdueFamilies: overdueFamilies.size,
    overdueCommitments,
    openCommitments: rows.length,
  };
}
