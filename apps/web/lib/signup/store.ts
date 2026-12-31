import { type Database, schema } from '@hale/db';
import { deriveStage } from '@hale/types';
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { spendMonth } from '~/lib/memory/period';
import { pageOps } from '~/lib/monitoring/failure-page';
import { signupProviderHostAliases } from './activenet-host';
import { approvalWindow } from './approval';
import { redactSignupAudit } from './audit';
import { loadFamilyMemory } from './auto-registration/memory-store';
import { pickBestSession } from './auto-registration/page-fit';
import { type BrowserUseApi, browserUseApiFromEnv } from './browser-use/client';
import { registrationMonthlySpendCapEnabled } from './browser-use/flag';
import { signupProviderHost } from './consent';
import { normalizeSession } from './forms/details';
import type { SignupTermsShown } from './terms/types';
import type { BusyInterval, SignupIdentity, SignupOffer, SignupSession } from './types';
import { registrationUrlAllowed } from './url';

const KEY = /^[a-z0-9][a-z0-9._:-]{0,79}$/i;

/** A pending ask the parent's words replaced. The program's public facts, never a person. */
export interface ReplacedSignupOffer {
  offerId: string;
  activityLabel: string | null;
  providerHost: string;
  sessionLabels: string[];
}

export type RecordOfferResult =
  | { ok: true; id: string; replaced: ReplacedSignupOffer[] }
  | { ok: false; reason: string };

/** The parent already has an open ask on this site and this one does not replace it. */
class OfferExists extends Error {}

export async function recordSignupOffer(
  database: Database,
  input: {
    familyId: string;
    childId: string;
    parentUserId: string;
    activityKey: string;
    /** The program's public name as the page or the parent gave it. */
    activityLabel?: string | null;
    registrationUrl: string;
    sessions: SignupSession[];
    approvedPriceCents: number | null;
    /** VIL-558 · when registration opens, for an offer Hale can carry out as a plan. */
    planOpensAt?: Date | null;
    /** Program is already open: Hale registers now, not at a future open. */
    planAlreadyOpen?: boolean;
    /**
     * Pending asks a model reading of the parent's own words this turn says this ask
     * replaces. Only this parent's own pending asks in this family are ever closed.
     */
    supersede?: readonly string[];
    /** VIL-715 · what this ask was written from, stored in the same transaction. */
    terms?: { shown: SignupTermsShown };
    now: Date;
  },
): Promise<RecordOfferResult> {
  if (!KEY.test(input.activityKey)) return { ok: false, reason: 'activity_key' };
  const allowed = registrationUrlAllowed(input.registrationUrl);
  if (!allowed.ok) return { ok: false, reason: 'url_refused' };
  const providerHost = signupProviderHost(new URL(allowed.href).hostname);
  if (input.sessions.length === 0 || input.sessions.length > 12) {
    return { ok: false, reason: 'sessions' };
  }
  const sessions = input.sessions.map((session) => normalizeSession(session));
  if (
    sessions.some(
      (session) => session === null || !KEY.test(session.id) || session.label.trim().length === 0,
    )
  ) {
    return { ok: false, reason: 'sessions' };
  }
  const [child] = await database
    .select({ id: schema.children.id })
    .from(schema.children)
    .where(and(eq(schema.children.id, input.childId), eq(schema.children.familyId, input.familyId)))
    .limit(1);
  if (!child) return { ok: false, reason: 'child_missing' };
  const offers = schema.authorizedSignupOffers;
  const supersede = [...new Set(input.supersede ?? [])];
  try {
    return await database.transaction(async (rawTx) => {
      const tx = rawTx as unknown as Database;
      // Several asks may be open at once, one per site. An earlier ask closes only when
      // the parent's own words replaced it, and only when it is theirs and still an ask: a
      // co-parent's ask is theirs to answer, and a planned or running offer is a commitment.
      const replaced =
        supersede.length === 0
          ? []
          : await tx
              .update(offers)
              .set({ status: 'handed_back', updatedAt: input.now })
              .where(
                and(
                  eq(offers.familyId, input.familyId),
                  eq(offers.parentUserId, input.parentUserId),
                  eq(offers.status, 'pending'),
                  inArray(offers.id, supersede),
                ),
              )
              .returning({
                id: offers.id,
                activityLabel: offers.activityLabel,
                providerHost: offers.providerHost,
                sessions: offers.sessions,
              });
      const [open] = await tx
        .select({ id: offers.id })
        .from(offers)
        .where(
          and(
            eq(offers.familyId, input.familyId),
            inArray(offers.providerHost, signupProviderHostAliases(providerHost)),
            eq(offers.status, 'pending'),
          ),
        )
        .limit(1);
      // Thrown, not returned, so the closes above roll back with it.
      if (open) throw new OfferExists();
      const [row] = await tx
        .insert(offers)
        .values({
          familyId: input.familyId,
          childId: input.childId,
          parentUserId: input.parentUserId,
          activityKey: input.activityKey,
          activityLabel: input.activityLabel ?? null,
          registrationUrl: allowed.href,
          providerHost,
          sessions: sessions.filter((session): session is SignupSession => session !== null),
          approvedPriceCents: input.approvedPriceCents,
          planOpensAt: input.planOpensAt ?? null,
          planAlreadyOpen: input.planAlreadyOpen === true,
          status: 'pending',
          createdAt: input.now,
          updatedAt: input.now,
        })
        .returning({ id: offers.id });
      if (!row) throw new Error('signup offer insert returned no row');
      if (input.terms) {
        await tx.insert(schema.authorizedSignupTerms).values({
          offerId: row.id,
          familyId: input.familyId,
          childId: input.childId,
          parentUserId: input.parentUserId,
          shown: input.terms.shown,
          createdAt: input.now,
        });
      }
      for (const prior of replaced) {
        await tx.insert(schema.auditLog).values({
          familyId: input.familyId,
          actor: input.parentUserId,
          actionTaken: 'authorized_signup_step',
          targetTable: 'authorized_signup_offers',
          targetId: prior.id,
          after: redactSignupAudit({
            step: 'offer_superseded',
            host: prior.providerHost,
            supersededBy: row.id,
          }),
        });
      }
      return {
        ok: true as const,
        id: row.id,
        replaced: replaced.map((prior) => ({
          offerId: prior.id,
          activityLabel: prior.activityLabel,
          providerHost: prior.providerHost,
          sessionLabels: prior.sessions.map((session) => session.label),
        })),
      };
    });
  } catch (err) {
    if (err instanceof OfferExists || isUniqueViolation(err, ONE_PENDING_PER_HOST_INDEX)) {
      return { ok: false, reason: 'offer_exists' };
    }
    throw err;
  }
}

/**
 * Where an ask stands in the order Hale's texts about it reached the parent. `lastAskedSeq`
 * is drawn when a send about it started and kept once that send went ({@link askStamp}):
 * higher started later, and no two are equal. Null: no text about it is known to have
 * reached them. Such an ask ranks below every ask whose text did, the newest offer first
 * among them, and is never the one a bare yes or no answers ({@link loadLastAsked}).
 */
export interface AskOrder {
  lastAskedSeq: number | null;
  createdAt: Date;
}

/** Sorts asks by {@link AskOrder}, the one whose text reached the parent last first. */
export function byAskedLast(a: AskOrder, b: AskOrder): number {
  if (a.lastAskedSeq !== null && b.lastAskedSeq !== null) return b.lastAskedSeq - a.lastAskedSeq;
  if (a.lastAskedSeq !== null) return -1;
  if (b.lastAskedSeq !== null) return 1;
  return b.createdAt.getTime() - a.createdAt.getTime();
}

/** {@link byAskedLast} in SQL, for `orderBy(...ASKED_LAST_FIRST)`. */
export const ASKED_LAST_FIRST = [
  sql`${schema.authorizedSignupOffers.lastAskedSeq} desc nulls last`,
  desc(schema.authorizedSignupOffers.createdAt),
] as const;

/** The asks one text is about, all made the parent it goes to. */
export interface AskedAbout {
  familyId: string;
  parentUserId: string;
  offerIds: readonly string[];
}

/** What keeping a send's ask number came to. `ask_order_uncertain` is logged by name. */
export type AskStampOutcome = 'stamped' | 'ask_order_uncertain';

/**
 * The send about a sign-up ask could not be marked before its transport call, so it must not
 * be made: nothing goes to the parent. Logged and paged as `signup_ask_order_unmarked`.
 */
export class AskOrderUnmarked extends Error {
  constructor(cause: unknown) {
    super('signup_ask_order_unmarked', { cause });
    this.name = 'AskOrderUnmarked';
  }
}

/**
 * Brackets the one transport call that carries a text about sign-up asks. Run it right
 * before that call, and send only when it resolved: it throws {@link AskOrderUnmarked} when
 * the send could not be marked. Run what it returns with the `channel_messages` row that
 * recorded the text, once that row recorded the send, and never when the send failed.
 */
export type SendStamp = () => Promise<(channelMessageId: string) => Promise<AskStampOutcome>>;

/**
 * Whether this bubble is the ask a tapback may answer.
 * `replace` drops the previous ask-message ids. `append` adds one (a numbered
 * option bubble). The link preview is not stamped, so a tapback on it is not a yes.
 */
export interface AskTarget {
  mode: 'replace' | 'append';
}

/**
 * The stamp for a text about these asks (the offer, a question back, a notice, a receipt).
 *
 * Before the transport call, in one transaction, it draws the next number from
 * `authorized_signup_ask_seq` and marks the parent's order uncertain at that number
 * (`authorized_signup_ask_order_uncertain`). While the mark stands no bare yes or no binds
 * any of their asks ({@link loadLastAsked}). When that write fails the send is not
 * made. Once the transport took the text and its ledger row recorded the send, the number is
 * kept on each ask with that row, and the mark is cleared, in one transaction
 * ({@link keepAskNumber}). The row's `send_recorded_at` is when the text went, on the one
 * clock every lane's asks are ranked by (VIL-302). A send that fails in any way (a
 * refusal, a timeout after the carrier may have taken the text, a 2xx with no id, a crash)
 * leaves the mark, so a text the parent may have can never hand their bare answer to an
 * older ask. The next text about one of their asks that is kept clears it.
 *
 * Asks rank by when their sends started, never by a clock: a turn and a sweep each carry the
 * time they began, and one sweep texting two asks has one time for both.
 *
 * Residual (minor): two sends to one parent whose transport calls overlap rank by which
 * started first, though the carrier may deliver the other first. The window is one carrier
 * call, and both texts are Hale's about the parent's own asks.
 */
export function askStamp(database: Database, asks: AskedAbout, target?: AskTarget): SendStamp {
  return async () => {
    const seq = await markAskInFlight(database, asks);
    return (channelMessageId) => keepAskNumber(database, asks, seq, channelMessageId, target);
  };
}

/**
 * Draws the send's number and marks the parent's order uncertain at it, in one transaction.
 * The mark only ever rises, so it names the latest send not yet known to be kept. Its
 * `failures` count starts at 0 and counts keeps that missed ({@link keepMissed}).
 */
async function markAskInFlight(database: Database, asks: AskedAbout): Promise<number> {
  const uncertain = schema.authorizedSignupAskOrderUncertain;
  try {
    return await database.transaction(async (rawTx) => {
      const tx = rawTx as unknown as Database;
      const seq = await drawAskNumber(tx);
      await tx
        .insert(uncertain)
        .values({
          familyId: asks.familyId,
          parentUserId: asks.parentUserId,
          failedSeq: seq,
          failures: 0,
        })
        .onConflictDoUpdate({
          target: [uncertain.familyId, uncertain.parentUserId],
          set: {
            failedSeq: sql`greatest(${uncertain.failedSeq}, excluded.failed_seq)`,
            updatedAt: sql`now()`,
          },
        });
      return seq;
    });
  } catch (err) {
    console.error(
      { outcome: 'signup_ask_order_unmarked', err: err instanceof Error ? err.name : 'unknown' },
      'signup asks: the send could not be marked - it is not sent',
    );
    await pageOps(database, { site: 'signup_ask_order_unmarked', facts: {} });
    throw new AskOrderUnmarked(err);
  }
}

async function drawAskNumber(database: Database): Promise<number> {
  const result = (await database.execute(
    sql`select nextval(${schema.authorizedSignupAskSeq.seqName}::regclass)::text as seq`,
  )) as unknown;
  // postgres-js returns the rows as an array; pglite wraps them in `{ rows }`.
  const rows = Array.isArray(result) ? result : (result as { rows?: unknown }).rows;
  const seq = Array.isArray(rows)
    ? Number((rows[0] as { seq?: unknown } | undefined)?.seq)
    : Number.NaN;
  if (!Number.isSafeInteger(seq)) throw new Error('signup asks: unreadable ask number');
  return seq;
}

/**
 * The text went: keep its number on each ask with the row that recorded it, and clear the
 * parent's mark, in one transaction. An ask a later-started send already kept is left as it
 * is, row and time too, so a time never pairs with a lower number than its own text's. The
 * mark is cleared only when no send that started later is still marked (it stands at a
 * higher number then). Retried
 * once. When it still fails, the mark made before the send holds every bare answer of
 * theirs until a later number is kept ({@link keepMissed}). Never throws: the parent
 * already has the text.
 */
async function keepAskNumber(
  database: Database,
  asks: AskedAbout,
  seq: number,
  channelMessageId: string,
  target?: AskTarget,
): Promise<AskStampOutcome> {
  let failure: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await database.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Database;
        const offers = schema.authorizedSignupOffers;
        const uncertain = schema.authorizedSignupAskOrderUncertain;
        const messages = schema.channelMessages;
        await tx
          .update(offers)
          .set({
            lastAskedSeq: seq,
            lastAskedMessageId: channelMessageId,
            lastAskedAt: sql`(select ${messages.sendRecordedAt} from ${messages} where ${messages.id} = ${channelMessageId} and ${messages.familyId} = ${asks.familyId})`,
          })
          .where(
            and(
              inArray(offers.id, [...asks.offerIds]),
              eq(offers.familyId, asks.familyId),
              eq(offers.parentUserId, asks.parentUserId),
              or(isNull(offers.lastAskedSeq), lt(offers.lastAskedSeq, seq)),
            ),
          );
        if (target) await rememberAskTarget(tx, asks, channelMessageId, target);
        await tx
          .delete(uncertain)
          .where(
            and(
              eq(uncertain.familyId, asks.familyId),
              eq(uncertain.parentUserId, asks.parentUserId),
              lte(uncertain.failedSeq, seq),
            ),
          );
      });
      return 'stamped';
    } catch (err) {
      failure = err;
    }
  }
  return keepMissed(database, asks, failure);
}

/**
 * The bubble that just went is the ask a tapback may answer, and the price and
 * session it showed are what a yes has to match. Pending rows only: a plan that
 * has already left `pending` is not a tapback target.
 */
async function rememberAskTarget(
  database: Database,
  asks: AskedAbout,
  channelMessageId: string,
  target: AskTarget,
): Promise<void> {
  const messages = schema.channelMessages;
  const offers = schema.authorizedSignupOffers;
  const [message] = await database
    .select({
      providerMessageId: messages.providerMessageId,
      inGroup: messages.inGroup,
    })
    .from(messages)
    .where(and(eq(messages.id, channelMessageId), eq(messages.familyId, asks.familyId)))
    .limit(1);
  const rows = await database
    .select({
      id: offers.id,
      childId: offers.childId,
      sessions: offers.sessions,
      askProviderMessageIds: offers.askProviderMessageIds,
    })
    .from(offers)
    .where(
      and(
        inArray(offers.id, [...asks.offerIds]),
        eq(offers.familyId, asks.familyId),
        eq(offers.status, 'pending'),
      ),
    );
  const now = new Date();
  const providerId = message?.providerMessageId ?? null;
  const busy = await loadBusy(database, asks.familyId);
  const childIds = [...new Set(rows.map((row) => row.childId))];
  const kids =
    childIds.length === 0
      ? []
      : await database
          .select({
            id: schema.children.id,
            dateOfBirth: schema.children.dateOfBirth,
            dobPrecision: schema.children.dobPrecision,
          })
          .from(schema.children)
          .where(
            and(eq(schema.children.familyId, asks.familyId), inArray(schema.children.id, childIds)),
          );
  for (const row of rows) {
    const open = row.sessions.filter((session) => !session.full);
    const kid = kids.find((item) => item.id === row.childId);
    const proposed =
      open.length === 1
        ? open[0]
        : pickBestSession(open, {
            childDob: kid?.dobPrecision === 'exact' ? kid.dateOfBirth : null,
            busy,
            now,
          });
    const prices = [
      ...new Set(
        open.map((session) => session.priceCents).filter((cents): cents is number => cents != null),
      ),
    ];
    const shown = proposed ? proposed.priceCents : prices.length === 1 ? (prices[0] ?? null) : null;
    const window =
      target.mode === 'replace' ? approvalWindow({ now, sessions: row.sessions }) : null;
    const askProviderMessageIds =
      target.mode === 'replace'
        ? providerId
          ? [providerId]
          : []
        : providerId && !row.askProviderMessageIds.includes(providerId)
          ? [...row.askProviderMessageIds, providerId]
          : row.askProviderMessageIds;
    await database
      .update(offers)
      .set({
        askProviderMessageIds,
        proposedSessionId: proposed?.id ?? null,
        shownPriceCents: shown,
        askedInGroup: message?.inGroup === true,
        ...(window
          ? { replyBy: window.replyBy, reminderAt: window.reminderAt, remindedAt: null }
          : {}),
      })
      .where(
        and(
          eq(offers.id, row.id),
          eq(offers.familyId, asks.familyId),
          eq(offers.status, 'pending'),
        ),
      );
  }
}

/**
 * A text about the parent's asks went and its number was not kept. The mark written before
 * the send already holds their bare answers; this counts the miss on it, and a repeat
 * before a number is kept pages ops. A count that could not be written leaves the mark as
 * it was, still holding.
 */
async function keepMissed(
  database: Database,
  asks: AskedAbout,
  failure: unknown,
): Promise<'ask_order_uncertain'> {
  const uncertain = schema.authorizedSignupAskOrderUncertain;
  const err = failure instanceof Error ? failure.name : 'unknown';
  let failures: number | null = null;
  try {
    const [row] = await database
      .update(uncertain)
      .set({ failures: sql`${uncertain.failures} + 1`, updatedAt: sql`now()` })
      .where(
        and(eq(uncertain.familyId, asks.familyId), eq(uncertain.parentUserId, asks.parentUserId)),
      )
      .returning({ failures: uncertain.failures });
    failures = row?.failures ?? null;
  } catch (countErr) {
    console.error(
      {
        outcome: 'signup_ask_order_miss_uncounted',
        err: countErr instanceof Error ? countErr.name : 'unknown',
      },
      'signup asks: a missed keep was not counted - the mark made before the send still holds',
    );
  }
  console.error(
    { outcome: 'signup_ask_order_uncertain', failures, err },
    'signup asks: a text went and its ask number was not kept - bare answers bind nothing',
  );
  if (failures !== null && failures > 1) {
    await pageOps(database, { site: 'signup_ask_order_uncertain', facts: {} });
  }
  return 'ask_order_uncertain';
}

/**
 * Where Hale's texts about this parent's sign-up asks stand.
 * - `asked`: the ask whose text reached them last, whatever its status now: the offer, or a
 *   later question back, notice or receipt about it ({@link AskOrder}). An approved, running
 *   or finished ask can be it, so a bare yes after its login ask or receipt is never handed
 *   to an older ask still waiting on one. `askedAt` is when the row that carried that text
 *   recorded its send (`channel_messages.send_recorded_at`): never an order among sign-up
 *   asks, only how they rank against the asks of other lanes, on the one clock they all use
 *   (`newestAsks`, VIL-302). Null when not known.
 * - `uncertain`: their order is marked uncertain (a send about one of their asks is out, or
 *   ended without its number kept: {@link askStamp}), so no bare answer binds until a later
 *   one is kept.
 * - `none`: none of Hale's texts about their asks is known to have reached them. An offer
 *   whose text never went is not asked.
 */
export type LastAsked =
  | { status: 'asked'; offerId: string; askedAt: Date | null }
  | { status: 'uncertain' }
  | { status: 'none' };

export async function loadLastAsked(
  database: Database,
  input: { familyId: string; parentUserId: string },
): Promise<LastAsked> {
  const uncertain = schema.authorizedSignupAskOrderUncertain;
  const [held] = await database
    .select({ failures: uncertain.failures })
    .from(uncertain)
    .where(
      and(eq(uncertain.familyId, input.familyId), eq(uncertain.parentUserId, input.parentUserId)),
    )
    .limit(1);
  if (held) {
    console.info(
      { outcome: 'signup_ask_order_uncertain_held', failures: held.failures },
      'signup asks: the order is uncertain - no ask takes a bare answer',
    );
    return { status: 'uncertain' };
  }
  const offers = schema.authorizedSignupOffers;
  const messages = schema.channelMessages;
  const [row] = await database
    .select({ id: offers.id, askedAt: messages.sendRecordedAt })
    .from(offers)
    .leftJoin(messages, eq(messages.id, offers.lastAskedMessageId))
    .where(
      and(
        eq(offers.familyId, input.familyId),
        eq(offers.parentUserId, input.parentUserId),
        isNotNull(offers.lastAskedSeq),
      ),
    )
    .orderBy(desc(offers.lastAskedSeq))
    .limit(1);
  return row ? { status: 'asked', offerId: row.id, askedAt: row.askedAt } : { status: 'none' };
}

/** A pending ask with the public facts a parent could name it by, and its {@link AskOrder}. */
export interface PendingSignupOffer extends SignupOffer, AskOrder {
  activityLabel: string | null;
  providerHost: string;
  /** Linq ids a like or love on this ask may answer. Empty on a row from before VIL-927. */
  askProviderMessageIds: string[];
  proposedSessionId: string | null;
  shownPriceCents: number | null;
  askedInGroup: boolean;
  replyBy: Date | null;
}

/** Every pending ask of the family, in {@link AskOrder}. Several can be open at once. */
export async function loadPendingOffers(
  database: Database,
  familyId: string,
): Promise<PendingSignupOffer[]> {
  const offers = schema.authorizedSignupOffers;
  const rows = await database
    .select()
    .from(offers)
    .where(and(eq(offers.familyId, familyId), eq(offers.status, 'pending')))
    .orderBy(...ASKED_LAST_FIRST);
  return rows.flatMap((row) =>
    row.familyId !== familyId || row.status !== 'pending'
      ? []
      : [
          {
            id: row.id,
            familyId: row.familyId,
            childId: row.childId,
            parentUserId: row.parentUserId,
            activityKey: row.activityKey,
            registrationUrl: row.registrationUrl,
            sessions: row.sessions,
            approvedPriceCents: row.approvedPriceCents,
            activityLabel: row.activityLabel,
            providerHost: row.providerHost,
            askProviderMessageIds: row.askProviderMessageIds,
            proposedSessionId: row.proposedSessionId,
            shownPriceCents: row.shownPriceCents,
            askedInGroup: row.askedInGroup,
            replyBy: row.replyBy,
            lastAskedSeq: row.lastAskedSeq,
            createdAt: row.createdAt,
          },
        ],
  );
}

/** The family's pending ask with this id, or null when it is not one. */
export async function loadPendingOffer(
  database: Database,
  familyId: string,
  offerId: string,
): Promise<SignupOffer | null> {
  const [row] = await database
    .select({
      id: schema.authorizedSignupOffers.id,
      familyId: schema.authorizedSignupOffers.familyId,
      childId: schema.authorizedSignupOffers.childId,
      parentUserId: schema.authorizedSignupOffers.parentUserId,
      activityKey: schema.authorizedSignupOffers.activityKey,
      registrationUrl: schema.authorizedSignupOffers.registrationUrl,
      sessions: schema.authorizedSignupOffers.sessions,
      approvedPriceCents: schema.authorizedSignupOffers.approvedPriceCents,
      status: schema.authorizedSignupOffers.status,
    })
    .from(schema.authorizedSignupOffers)
    .where(
      and(
        eq(schema.authorizedSignupOffers.familyId, familyId),
        eq(schema.authorizedSignupOffers.status, 'pending'),
        eq(schema.authorizedSignupOffers.id, offerId),
      ),
    )
    .limit(1);
  if (!row || row.familyId !== familyId || row.status !== 'pending' || row.id !== offerId) {
    return null;
  }
  return {
    id: row.id,
    familyId: row.familyId,
    childId: row.childId,
    parentUserId: row.parentUserId,
    activityKey: row.activityKey,
    registrationUrl: row.registrationUrl,
    sessions: row.sessions,
    approvedPriceCents: row.approvedPriceCents,
  };
}

export async function markOffer(
  database: Database,
  input: {
    offerId: string;
    familyId: string;
    from: 'pending' | 'planned' | 'submitting';
    status: 'submitting' | 'completed' | 'handed_back';
    sessionId?: string | null;
    messageId?: string | null;
    /**
     * The yes already wrote `authorizing_message_id` while the row was pending.
     * The move to `submitting` lands only if that id is still this yes, so a
     * removed tapback in between keeps the browser closed.
     */
    matchAuthorizingMessage?: boolean;
    now: Date;
  },
): Promise<boolean> {
  const patch: {
    status: string;
    updatedAt: Date;
    authorizedSessionId?: string | null;
    authorizingMessageId?: string | null;
  } = { status: input.status, updatedAt: input.now };
  if (input.sessionId !== undefined) patch.authorizedSessionId = input.sessionId;
  if (input.messageId !== undefined) patch.authorizingMessageId = input.messageId;
  try {
    const rows = await database
      .update(schema.authorizedSignupOffers)
      .set(patch)
      .where(
        and(
          eq(schema.authorizedSignupOffers.id, input.offerId),
          eq(schema.authorizedSignupOffers.familyId, input.familyId),
          eq(schema.authorizedSignupOffers.status, input.from),
          input.matchAuthorizingMessage && input.messageId
            ? eq(schema.authorizedSignupOffers.authorizingMessageId, input.messageId)
            : undefined,
        ),
      )
      .returning({ id: schema.authorizedSignupOffers.id });
    return rows.length > 0;
  } catch (err) {
    // Another registration of this family is already running: not moved.
    if (isOneSubmittingViolation(err)) return false;
    throw err;
  }
}

function pendingOfferFrom(
  row: typeof schema.authorizedSignupOffers.$inferSelect,
): PendingSignupOffer {
  return {
    id: row.id,
    familyId: row.familyId,
    childId: row.childId,
    parentUserId: row.parentUserId,
    activityKey: row.activityKey,
    registrationUrl: row.registrationUrl,
    sessions: row.sessions,
    approvedPriceCents: row.approvedPriceCents,
    activityLabel: row.activityLabel,
    providerHost: row.providerHost,
    askProviderMessageIds: row.askProviderMessageIds,
    proposedSessionId: row.proposedSessionId,
    shownPriceCents: row.shownPriceCents,
    askedInGroup: row.askedInGroup,
    replyBy: row.replyBy,
    lastAskedSeq: row.lastAskedSeq,
    createdAt: row.createdAt,
  };
}

/** The pending ask with this id, whoever Hale asked. A co-parent's tapback uses this. */
export async function loadPendingOfferForFamily(
  database: Database,
  familyId: string,
  offerId: string,
): Promise<PendingSignupOffer | null> {
  const offers = schema.authorizedSignupOffers;
  const [row] = await database
    .select()
    .from(offers)
    .where(and(eq(offers.familyId, familyId), eq(offers.id, offerId), eq(offers.status, 'pending')))
    .limit(1);
  if (!row || row.familyId !== familyId || row.id !== offerId || row.status !== 'pending')
    return null;
  return pendingOfferFrom(row);
}

/**
 * The one pending or in-flight offer whose ask bubbles include this Linq id.
 * Two rows would be ambiguous, so neither is approved.
 */
export async function loadOfferByAskProviderMessage(
  database: Database,
  providerMessageId: string,
): Promise<(PendingSignupOffer & { status: string }) | null> {
  if (!providerMessageId) return null;
  const offers = schema.authorizedSignupOffers;
  const rows = await database
    .select()
    .from(offers)
    .where(sql`${offers.askProviderMessageIds} @> ARRAY[${providerMessageId}]::text[]`);
  const row = rows.length === 1 ? rows[0] : null;
  if (!row) return null;
  return { ...pendingOfferFrom(row), status: row.status };
}

/** Records the yes while the offer is still pending. False when it is no longer pending. */
export async function armSignupAuthorization(
  database: Database,
  input: {
    offerId: string;
    familyId: string;
    messageId: string;
    parentUserId: string;
    now: Date;
  },
): Promise<boolean> {
  const offers = schema.authorizedSignupOffers;
  const rows = await database
    .update(offers)
    .set({
      authorizingMessageId: input.messageId,
      authorizingParentUserId: input.parentUserId,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(offers.id, input.offerId),
        eq(offers.familyId, input.familyId),
        eq(offers.status, 'pending'),
      ),
    )
    .returning({ id: offers.id });
  return rows.length > 0;
}

/**
 * A like taken back before the browser opens. The offer stays pending. Once it
 * is submitting, this does not roll the form back.
 */
export async function voidSignupApproval(
  database: Database,
  input: { offerId: string; familyId: string; now: Date },
): Promise<'voided' | 'busy' | 'absent'> {
  const offers = schema.authorizedSignupOffers;
  const [row] = await database
    .select({ status: offers.status })
    .from(offers)
    .where(and(eq(offers.id, input.offerId), eq(offers.familyId, input.familyId)))
    .limit(1);
  if (!row) return 'absent';
  if (row.status !== 'pending') return 'busy';
  const updated = await database
    .update(offers)
    .set({
      authorizingMessageId: null,
      authorizingParentUserId: null,
      approvedPriceCents: null,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(offers.id, input.offerId),
        eq(offers.familyId, input.familyId),
        eq(offers.status, 'pending'),
      ),
    )
    .returning({ id: offers.id });
  return updated.length > 0 ? 'voided' : 'busy';
}

/** The page price changed after the yes. The old yes dies and the ask is pending again. */
export async function reopenSignupForPrice(
  database: Database,
  input: {
    offerId: string;
    familyId: string;
    sessionId: string;
    priceCents: number | null;
    now: Date;
  },
): Promise<boolean> {
  // A price the run did not read is not a new ask. Reopening onto a blank price
  // would leave a pending yes with nothing to approve.
  if (input.priceCents == null || input.priceCents <= 0) return false;
  const offers = schema.authorizedSignupOffers;
  const [row] = await database
    .select({ sessions: offers.sessions, status: offers.status })
    .from(offers)
    .where(
      and(
        eq(offers.id, input.offerId),
        eq(offers.familyId, input.familyId),
        eq(offers.status, 'submitting'),
      ),
    )
    .limit(1);
  if (!row || row.status !== 'submitting') return false;
  const sessions = row.sessions.map((session) =>
    session.id === input.sessionId && input.priceCents != null
      ? { ...session, priceCents: input.priceCents }
      : session,
  );
  const updated = await database
    .update(offers)
    .set({
      status: 'pending',
      sessions,
      authorizingMessageId: null,
      authorizingParentUserId: null,
      approvedPriceCents: null,
      shownPriceCents: input.priceCents,
      proposedSessionId: input.sessionId,
      askProviderMessageIds: [],
      updatedAt: input.now,
    })
    .where(
      and(
        eq(offers.id, input.offerId),
        eq(offers.familyId, input.familyId),
        eq(offers.status, 'submitting'),
      ),
    )
    .returning({ id: offers.id });
  return updated.length > 0;
}

/**
 * The session's listed price no longer matches the price the ask showed, and the
 * browser has not opened. Clears the old ask ids so a tapback on the old bubble
 * is not a yes for the new price.
 */
export async function retargetPendingPrice(
  database: Database,
  input: {
    offerId: string;
    familyId: string;
    sessionId: string;
    priceCents: number;
    now: Date;
  },
): Promise<boolean> {
  const offers = schema.authorizedSignupOffers;
  const updated = await database
    .update(offers)
    .set({
      shownPriceCents: input.priceCents,
      proposedSessionId: input.sessionId,
      approvedPriceCents: null,
      authorizingMessageId: null,
      authorizingParentUserId: null,
      askProviderMessageIds: [],
      updatedAt: input.now,
    })
    .where(
      and(
        eq(offers.id, input.offerId),
        eq(offers.familyId, input.familyId),
        eq(offers.status, 'pending'),
      ),
    )
    .returning({ id: offers.id });
  return updated.length > 0;
}

const ONE_SUBMITTING_INDEX = 'authorized_signup_offers_one_submitting';
/** 0230's index: one pending ask per family and site. */
const ONE_PENDING_PER_HOST_INDEX = 'authorized_signup_offers_one_pending_per_host';

/** The database refused a second running registration for one family (0206's index). */
export function isOneSubmittingViolation(err: unknown): boolean {
  return isUniqueViolation(err, ONE_SUBMITTING_INDEX);
}

function isUniqueViolation(err: unknown, index: string): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    const pg = current as { code?: unknown; constraint?: unknown; constraint_name?: unknown };
    if (
      pg.code === '23505' &&
      (pg.constraint === index || pg.constraint_name === index || current.message.includes(index))
    ) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export async function loadSignupIdentity(
  database: Database,
  input: { familyId: string; childId: string; parentUserId: string; now: Date },
): Promise<SignupIdentity | null> {
  const [child] = await database
    .select({
      name: schema.children.name,
      lastName: schema.children.lastName,
      dateOfBirth: schema.children.dateOfBirth,
      dobPrecision: schema.children.dobPrecision,
      familyId: schema.children.familyId,
    })
    .from(schema.children)
    .where(and(eq(schema.children.id, input.childId), eq(schema.children.familyId, input.familyId)))
    .limit(1);
  if (!child || child.familyId !== input.familyId) return null;
  const [parent] = await database
    .select({ name: schema.users.name, email: schema.users.email })
    .from(schema.users)
    .where(eq(schema.users.id, input.parentUserId))
    .limit(1);
  const [family] = await database
    .select({ postalCode: schema.families.postalCode, id: schema.families.id })
    .from(schema.families)
    .where(eq(schema.families.id, input.familyId))
    .limit(1);
  if (!family || family.id !== input.familyId) return null;
  const teenager = deriveStage(child.dateOfBirth, input.now) === 'teenager';
  const memory = await loadFamilyMemory(database, input);
  return {
    childFirstName: child.name,
    childLastName: child.lastName,
    childDob: child.dobPrecision === 'exact' ? child.dateOfBirth : null, // derived dates are never typed
    parentFirstName: parent?.name ?? null,
    parentEmail: parent?.email ?? null,
    postalCode: family.postalCode,
    teenager,
    parentPhone: memory.parentPhone,
    streetAddress: memory.streetAddress,
    emergencyContact: memory.emergencyContact,
    medicalNotes: memory.medicalNotes,
    allergyNotes: memory.allergyNotes,
    waiverAccepted: memory.waiverAccepted,
    ...(memory.pageAnswers && Object.keys(memory.pageAnswers).length > 0
      ? { pageAnswers: memory.pageAnswers }
      : {}),
  };
}

export async function loadBusy(database: Database, familyId: string): Promise<BusyInterval[]> {
  const rows = await database
    .select({
      startAt: schema.parentCalendarBlocks.startAt,
      endAt: schema.parentCalendarBlocks.endAt,
      familyId: schema.parentCalendarBlocks.familyId,
    })
    .from(schema.parentCalendarBlocks)
    .where(eq(schema.parentCalendarBlocks.familyId, familyId));
  return rows.flatMap((row) => {
    if (row.familyId !== familyId || !row.startAt || !row.endAt) return [];
    return [{ startsAt: row.startAt.toISOString(), endsAt: row.endAt.toISOString() }];
  });
}

/** A cost as Browser Use writes it. Anything else is a cost that was not read. */
const COST_USD = /^\d+(\.\d+)?$/;

/** How many times a terminal run asks for its session cost before the hold stays. */
export const BROWSER_USE_COST_READ_ATTEMPTS = 3;
/** One read sits on the way to the parent's reply. Three of them must not stall it. */
const BROWSER_USE_COST_READ_TIMEOUT_MS = 3_000;

/** Reads GET /sessions/{id}/cost. A throw, or a cost that was not a cost, is unread. */
export type BrowserUseSessionCostRead = (sessionId: string) => Promise<string | null>;

/**
 * The reader a terminal run uses when it did not report a session cost. An explicit reader
 * wins, so a test never calls Browser Use. Otherwise the configured API, or null when the
 * key is unset: nothing is asked, and the hold stays.
 */
export function browserUseSessionCostReader(
  explicit?: BrowserUseSessionCostRead | null,
): BrowserUseSessionCostRead | null {
  if (explicit !== undefined) return explicit;
  const configured = browserUseApiFromEnv(process.env, (url, init) =>
    fetch(url, { ...init, signal: AbortSignal.timeout(BROWSER_USE_COST_READ_TIMEOUT_MS) }),
  );
  if (!configured.api) return null;
  const api = configured.api;
  return async (sessionId) => (await api.getSessionCost(sessionId)).totalCostUsd;
}

function reportedCost(sessionCostUsd: string | null): string | null {
  return sessionCostUsd !== null && COST_USD.test(sessionCostUsd) ? sessionCostUsd : null;
}

/** The offer's newest reservation is already a real cost. A later settle must not add another. */
async function latestReservationSettled(database: Database, offerId: string): Promise<boolean> {
  const spend = schema.browserUseSpend;
  const [row] = await database
    .select({ settledAt: spend.settledAt })
    .from(spend)
    .where(eq(spend.offerId, offerId))
    .orderBy(desc(spend.id))
    .limit(1);
  return row?.settledAt != null;
}

async function readCostWithRetries(
  read: BrowserUseSessionCostRead,
  sessionId: string,
): Promise<string | null> {
  for (let attempt = 0; attempt < BROWSER_USE_COST_READ_ATTEMPTS; attempt += 1) {
    try {
      const cost = reportedCost(await read(sessionId));
      if (cost !== null) return cost;
    } catch {
      // A failed read is a cost that was not read. The next attempt asks again.
    }
  }
  return null;
}

/**
 * Replaces a run's held allowance with the session's real cost (model, search, browser time,
 * proxy). The cost the run reported wins. When it reported none and a session exists, the cost
 * is read from Browser Use, {@link BROWSER_USE_COST_READ_ATTEMPTS} times, and only then does
 * the allowance stay. A cost of `0` releases a run that never started. With the monthly cap on
 * (VIL-870) the offer's last open reservation is settled the same way; a cost still unread
 * keeps that session for {@link reconcileBrowserUseSpend}. Settling a reservation that is
 * already settled does nothing, so a second ending cannot count the cost twice.
 */
export async function recordBrowserUseCost(
  database: Database,
  input: {
    offerId: string;
    familyId: string;
    sessionCostUsd: string | null;
    /** The session of the run that ended, when one is known. */
    sessionId: string | null;
    now: Date;
    /** Reads the session cost when the run did not report one. Null: do not ask. */
    readCost?: BrowserUseSessionCostRead | null;
  },
): Promise<void> {
  const monthly = registrationMonthlySpendCapEnabled();
  if (monthly && (await latestReservationSettled(database, input.offerId))) return;

  let costUsd = reportedCost(input.sessionCostUsd);
  if (costUsd === null && input.sessionId && input.readCost) {
    costUsd = await readCostWithRetries(input.readCost, input.sessionId);
    if (costUsd === null) {
      console.warn(
        { offerId: input.offerId, attempts: BROWSER_USE_COST_READ_ATTEMPTS, kept: 'allowance' },
        'browser use spend: session cost unread, hold kept',
      );
    }
  }
  if (costUsd !== null) {
    await database
      .update(schema.authorizedSignupOffers)
      .set({ browserUseCostUsd: costUsd, updatedAt: input.now })
      .where(
        and(
          eq(schema.authorizedSignupOffers.id, input.offerId),
          eq(schema.authorizedSignupOffers.familyId, input.familyId),
        ),
      );
  }
  if (!monthly || (costUsd === null && input.sessionId === null)) {
    return;
  }
  const spend = schema.browserUseSpend;
  // The offer's last reservation only: an earlier one still open is a run nobody saw end.
  await database
    .update(spend)
    .set(
      costUsd === null
        ? { sessionId: input.sessionId, endedAt: input.now }
        : { costUsd, sessionId: null, settledAt: input.now },
    )
    .where(
      and(
        eq(
          spend.id,
          sql`(select max(s.id) from browser_use_spend s where s.offer_id = ${input.offerId})`,
        ),
        isNull(spend.settledAt),
      ),
    );
}

/** Fail closed: a total that cannot be read counts as unlimited spend, so no
 * Browser Use run starts on an unknown balance. */
function spendUsd(row: { total: string | null } | undefined): number {
  if (!row || row.total === null || row.total === undefined) return Number.POSITIVE_INFINITY;
  const total = Number(row.total);
  return Number.isFinite(total) && total >= 0 ? total : Number.POSITIVE_INFINITY;
}

/**
 * Everything Browser Use registrations have cost or hold reserved, across every
 * family: the sum of `browser_use_cost_usd` (migration 0175). A run still in
 * flight counts at its reserved allowance until it ends and its real session
 * cost replaces it.
 */
export async function browserUseRegistrationSpendUsd(database: Database): Promise<number> {
  const [row] = await database
    .select({
      total: sql<
        string | null
      >`coalesce(sum(${schema.authorizedSignupOffers.browserUseCostUsd}), 0)`,
    })
    .from(schema.authorizedSignupOffers);
  return spendUsd(row);
}

/**
 * VIL-870 · everything Browser Use registrations and probes cost or hold in the Toronto month
 * `now` falls in: each reservation made in that month, at its allowance until its real cost
 * replaced it. A run counts in the month it was reserved in, whenever it ends.
 */
export async function browserUseMonthSpendUsd(database: Database, now: Date): Promise<number> {
  const spend = schema.browserUseSpend;
  const month = spendMonth(now);
  const [row] = await database
    .select({ total: sql<string | null>`coalesce(sum(${spend.costUsd}), 0)` })
    .from(spend)
    .where(and(gte(spend.reservedAt, month.start), lt(spend.reservedAt, month.end)));
  return spendUsd(row);
}

/**
 * A cost written while the monthly cap was off has no ledger row. It joins the ledger at the
 * next reservation, in the month its offer was last written, so a run held or finished before
 * the cap was lit still counts.
 */
async function ledgerEarlierCosts(tx: Database): Promise<void> {
  await tx.execute(sql`
    insert into browser_use_spend (kind, offer_id, reserved_at, cost_usd)
    select 'registration', o.id, o.updated_at, o.browser_use_cost_usd
    from authorized_signup_offers o
    where o.browser_use_cost_usd > 0
      and not exists (select 1 from browser_use_spend s where s.offer_id = o.id)`);
}

/** Serializes reservations across every instance (any fixed 64-bit key). */
const REGISTRATION_RESERVE_LOCK = 7_340_025;

/** VIL-870 · approved by Barton on Dec 1, 2026, in place of the all-time reserve. */
export const BROWSER_USE_REGISTRATION_MONTH_CAP_USD = 100;
/** The share of the month's cap at which #ops hears, once a month. */
const MONTH_CAP_WARN_SHARE = 0.8;

/**
 * Atomically holds `allowanceUsd` against the global registration reserve on
 * this offer before a Browser Use run starts. Concurrent signups serialize on a
 * transaction-scoped advisory lock, so two runs cannot both claim the last
 * allowance. Returns false, writing nothing, when the allowance does not fit.
 *
 * With the monthly cap on (VIL-870) the allowance is held against
 * {@link BROWSER_USE_REGISTRATION_MONTH_CAP_USD} for the Toronto month of `now`, as a row of
 * its own, and `reserveUsd` is not read. A run already holding an allowance is never checked
 * again, so nothing in flight is cut.
 */
export async function reserveBrowserUseAllowance(
  database: Database,
  input: { offerId: string; familyId: string; allowanceUsd: number; reserveUsd: number; now: Date },
): Promise<{ ok: boolean; spentUsd: number }> {
  const monthly = registrationMonthlySpendCapEnabled();
  const reserved = await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    await tx.execute(sql`select pg_advisory_xact_lock(${REGISTRATION_RESERVE_LOCK})`);
    if (monthly) await ledgerEarlierCosts(tx);
    const spentUsd = monthly
      ? await browserUseMonthSpendUsd(tx, input.now)
      : await browserUseRegistrationSpendUsd(tx);
    const capUsd = monthly ? BROWSER_USE_REGISTRATION_MONTH_CAP_USD : input.reserveUsd;
    if (spentUsd + input.allowanceUsd > capUsd) return { ok: false, spentUsd };
    if (monthly) {
      await tx.insert(schema.browserUseSpend).values({
        kind: 'registration',
        offerId: input.offerId,
        reservedAt: input.now,
        costUsd: input.allowanceUsd.toFixed(6),
      });
    }
    await tx
      .update(schema.authorizedSignupOffers)
      .set({ browserUseCostUsd: input.allowanceUsd.toFixed(6), updatedAt: input.now })
      .where(
        and(
          eq(schema.authorizedSignupOffers.id, input.offerId),
          eq(schema.authorizedSignupOffers.familyId, input.familyId),
        ),
      );
    return { ok: true, spentUsd };
  });
  if (monthly) await pageMonthSpend(database, reserved, input);
  return reserved;
}

/**
 * #ops hears once a month when a reservation takes the month to 80% of its cap, and once when
 * a run finds no room left. A page that did not leave is tried again by the next reservation.
 */
async function pageMonthSpend(
  database: Database,
  reserved: { ok: boolean; spentUsd: number },
  input: { allowanceUsd: number; now: Date },
): Promise<void> {
  const heldUsd = reserved.ok ? reserved.spentUsd + input.allowanceUsd : reserved.spentUsd;
  if (reserved.ok && heldUsd < MONTH_CAP_WARN_SHARE * BROWSER_USE_REGISTRATION_MONTH_CAP_USD) {
    return;
  }
  await pageOps(
    database,
    {
      site: reserved.ok ? 'registration_spend_month_80' : 'registration_spend_month_full',
      facts: {},
      count: Math.floor(heldUsd),
    },
    { now: input.now },
  );
}

/** A browser outlives its run by its keep-alive, which the API caps at four hours: past that,
 * the session's cost no longer grows. */
export const BROWSER_USE_COST_FINAL_AFTER_MS = 4 * 60 * 60_000;
/** A cost still unread this long after its run ended is not asked for again. */
export const BROWSER_USE_COST_GIVE_UP_MS = 7 * 24 * 60 * 60_000;

export type BrowserUseSpendReconcile =
  | { skipped: 'not_configured' }
  | { skipped: null; settled: number; unread: number };

/**
 * VIL-870 · a run that ended with its cost unread (a parent took over its live view, or the
 * read failed) holds its allowance until its session's cost is final, then the real cost
 * replaces it. A cost that cannot be read leaves the allowance counted and is asked again on
 * the next run, for a week. A reservation nobody saw end is never read: it costs its allowance
 * for good. Each row asked holds an allowance, so the month's cap bounds how many there are.
 */
export async function reconcileBrowserUseSpend(
  database: Database,
  input: { api: Pick<BrowserUseApi, 'getSessionCost'> | null; now: Date },
): Promise<BrowserUseSpendReconcile> {
  const api = input.api;
  if (!api) {
    console.warn({ skipped: 'not_configured' }, 'browser use spend: no API key, costs unread');
    return { skipped: 'not_configured' };
  }
  const spend = schema.browserUseSpend;
  const unsettled = isNull(spend.settledAt);
  await database
    .update(spend)
    .set({ sessionId: null })
    .where(
      and(
        unsettled,
        isNotNull(spend.sessionId),
        lte(spend.endedAt, new Date(input.now.getTime() - BROWSER_USE_COST_GIVE_UP_MS)),
      ),
    );
  const due = await database
    .select({ id: spend.id, sessionId: spend.sessionId, offerId: spend.offerId })
    .from(spend)
    .where(
      and(
        unsettled,
        isNotNull(spend.sessionId),
        lte(spend.endedAt, new Date(input.now.getTime() - BROWSER_USE_COST_FINAL_AFTER_MS)),
      ),
    );
  const read = await Promise.all(
    due.map(async (row) => ({
      id: row.id,
      offerId: row.offerId,
      costUsd: await readSessionCost(api, row.sessionId),
    })),
  );
  let settled = 0;
  for (const row of read) {
    if (row.costUsd === null) continue;
    const written = await database
      .update(spend)
      .set({ costUsd: row.costUsd, sessionId: null, settledAt: input.now })
      .where(and(eq(spend.id, row.id), unsettled))
      .returning({ id: spend.id });
    settled += written.length;
    // A later flag-off reserve sums the offer column. Only this offer's newest row may
    // write it: an older session settling late must not replace a newer hold.
    if (written.length > 0 && row.offerId !== null) {
      const [newer] = await database
        .select({ id: spend.id })
        .from(spend)
        .where(and(eq(spend.offerId, row.offerId), sql`${spend.id} > ${row.id}`))
        .limit(1);
      if (!newer) {
        await database
          .update(schema.authorizedSignupOffers)
          .set({ browserUseCostUsd: row.costUsd, updatedAt: input.now })
          .where(eq(schema.authorizedSignupOffers.id, row.offerId));
      }
    }
  }
  const unread = read.filter((row) => row.costUsd === null).length;
  console.info({ settled, unread }, 'browser use spend: ended runs reconciled');
  return { skipped: null, settled, unread };
}

async function readSessionCost(
  api: Pick<BrowserUseApi, 'getSessionCost'>,
  sessionId: string | null,
): Promise<string | null> {
  if (!sessionId) return null;
  try {
    const { totalCostUsd } = await api.getSessionCost(sessionId);
    return COST_USD.test(totalCostUsd) ? totalCostUsd : null;
  } catch {
    return null;
  }
}
