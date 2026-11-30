import { type Database, schema } from '@hale/db';
import { waitUntil } from '@vercel/functions';
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, notExists, sql } from 'drizzle-orm';
import { type OpsPage, type OpsPagerOutcome, pageOps } from '~/lib/monitoring/failure-page';
import { LIVE_SUBSCRIPTION } from '~/lib/webhooks/stripe-billing';
import { familyAlreadySubscribed } from './already-subscribed.js';
import { oneOpenCheckoutEnabled } from './flags.js';
import { smsExternalAuthId } from './new-visitor-join.js';
import {
  type CheckoutSessionParams,
  type StripeCheckoutClient,
  checkoutForm,
  stripeCheckoutClientFromEnv,
} from './stripe-client.js';

/**
 * VIL-729 · behind ONE_OPEN_CHECKOUT_ENABLED. A family holds at most one Checkout Session
 * it could still pay, so a double tap, two tabs, or Plus then Max before the first
 * checkout.session.completed webhook lands can never end in two subscriptions.
 *
 * The family row is locked for the whole decision, Stripe calls included, so two requests
 * for one family take turns. The family's last session is the newest `billing_checkout_started`
 * audit row that names one (`after.sessionId`, written only on this path); its actor is the
 * adult who opened it. Rows are stamped with the database clock at the write, under the
 * lock, so the newest row is the last session made. Under the lock that session is read
 * from Stripe:
 *   - open, same adult, same price, and no metadata this request would not send: that
 *     session is returned, and nothing new is made. A parent who has refused measurement
 *     since sends none of its ids, and paying that session would still send them to Meta;
 *   - open otherwise: it is expired in Stripe first. Another adult gets their own session,
 *     because the payer is read from who opened it. If Stripe will not expire it, nothing
 *     is made, #ops is paged, and the request fails;
 *   - paid, with its webhook not yet applied and a subscription that keeps or may yet start
 *     a paid plan: already_paid, as if the webhook had landed. Once a grant has landed, the
 *     family's tier is the answer, so a refunded family can buy again;
 *   - expired, gone from Stripe, or paid with a subscription that leaves the family on
 *     Free: a new session is made.
 * Stripe is asked to close a session only once a committed row says so
 * (`billing_checkout_expire_started`), because an answer can be lost and a transaction can
 * roll back after Stripe closed it. That row is written under the family lock, of a session
 * Stripe has just shown open, and only the adult the newest one names may ask Stripe. So
 * nothing is written after the ask that closed it, and the newest row names who closed it.
 * A session whose row has no `billing_checkout_expired` beside it gets one, in that adult's
 * name, from whoever next reads it expired before its own 24 hours were up: the same request
 * once its answer is out, the next tap Hale answers, or the next confirmation.
 * A direct /pricing purchase has no family until its code is confirmed. One paid with a
 * number of this family in the last day and not yet confirmed answers already_paid and
 * pages #ops, and `purchaseGuard` holds the same rule for the confirmation itself.
 * A checkout never queues for the lock: while another transaction holds the row it tries
 * again, holding nothing, and then gives up. So whatever does queue for that row, a
 * confirmation or a billing webhook, waits for one checkout and not for a line of taps. All
 * the Stripe calls a transaction makes under the lock share one time limit, so a Stripe that
 * never answers cannot cost what waits behind it its own query timer. No page is waited for.
 * The create sends no Idempotency-Key. The lock already makes two requests take turns, and
 * Stripe returns a key's first response, a 500 included, to every later request with that
 * key for at least a day, so a key built from the request would turn one failed create
 * into a day of failed checkouts.
 */

export class OpenCheckoutNotExpired extends Error {
  override name = 'OpenCheckoutNotExpired';
}

export class FamilyCheckoutBusy extends Error {
  override name = 'FamilyCheckoutBusy';
}

export type OneOpenCheckoutResult =
  | { status: 'created'; url: string; reused: boolean }
  | { status: 'not_found' }
  | { status: 'already_paid' };

/**
 * For every Stripe call one transaction makes under the lock, together. createDb cancels a
 * statement after QUERY_TIMEOUT_MS (8 s), one that waits for this lock included, and a
 * webhook can wait behind a confirmation that waits behind a checkout: two limits, plus
 * their queries, must fit.
 */
const STRIPE_UNDER_LOCK_MS = 3_000;

/** Long enough to outwait a checkout and a confirmation that both use their whole limit. */
const LOCK_TRIES = 60;
const LOCK_RETRY_MS = 100;

/** A confirmation looks again after it puts a close on record. Taps may land in between. */
const CONFIRMATION_LOOKS = 3;

/**
 * The number on an unconfirmed /pricing purchase was typed at Stripe and nobody has proven
 * it, so it holds up that number's family for a day and no longer.
 */
const UNCONFIRMED_PURCHASE_REFUSES_MS = 24 * 60 * 60 * 1000;

const stripeLimit = () => {
  const signal = AbortSignal.timeout(STRIPE_UNDER_LOCK_MS);
  return { limited: { signal }, readSession: { signal, expand: ['subscription'] } };
};

interface StripeSession {
  id: string;
  status: string;
  url: string | null;
  /** Unix seconds. Stripe keeps it when a session is closed early. */
  expires_at: number;
  metadata: Record<string, string> | null;
  subscription: { status?: string } | string | null;
}

type Pager = (database: Database, page: OpsPage) => Promise<OpsPagerOutcome>;

type Decision =
  | { kind: 'busy' }
  | { kind: 'close_recorded' }
  | { kind: 'done'; result: OneOpenCheckoutResult }
  | { kind: 'unconfirmed_purchase' }
  | { kind: 'unexpired'; sessionId: string }
  | { kind: 'create_failed'; err: unknown };

export async function createOneOpenCheckout(input: {
  database: Database;
  client: StripeCheckoutClient;
  familyId: string;
  userId: string;
  params: CheckoutSessionParams;
  audit: Record<string, unknown>;
  page: Pager;
}): Promise<OneOpenCheckoutResult> {
  const { database, client, familyId, userId, params } = input;
  const retrieve = client.retrieveCheckoutSession?.bind(client);
  const expire = client.expireCheckoutSession?.bind(client);
  if (!retrieve || !expire) {
    throw new Error('one open checkout: the Stripe client cannot read or expire a session');
  }

  const started = (sessionId: string) =>
    ({
      familyId,
      actor: userId,
      actionTaken: 'billing_checkout_started',
      targetTable: 'families',
      targetId: familyId,
      after: { ...input.audit, sessionId },
      occurredAt: sql`clock_timestamp()`,
    }) as const;

  let asks = 0;
  const decide = async (rawTx: unknown): Promise<Decision> => {
    const tx = rawTx as Database;
    const family = await lockFamily(tx, familyId, { skipLocked: true });
    if (!family) {
      return (await familyExists(tx, familyId))
        ? { kind: 'busy' }
        : { kind: 'done', result: { status: 'not_found' } };
    }
    if (familyAlreadySubscribed(family))
      return { kind: 'done', result: { status: 'already_paid' } };
    if (await unconfirmedPurchase(tx, familyId)) return { kind: 'unconfirmed_purchase' };

    const last = await lastOpenedSession(tx, familyId);
    const { limited, readSession } = stripeLimit();
    const prior = last
      ? ((await retrieve(last.sessionId, readSession)) as StripeSession | null)
      : null;
    if (last && prior) await settleClose(tx, familyId, last, prior);

    if (last && (await paidAndNotYetGranted(tx, familyId, last, prior))) {
      return { kind: 'done', result: { status: 'already_paid' } };
    }
    if (last && prior?.status === 'open') {
      const form = checkoutForm(params);
      const held = prior.metadata ?? {};
      const carriesMore = Object.keys(held).some((key) => !form.has(`metadata[${key}]`));
      const sameAsk = last.actor === userId && held.priceId === params.priceId;
      if (prior.url && sameAsk && !carriesMore) {
        await tx.insert(schema.auditLog).values(started(prior.id));
        return { kind: 'done', result: { status: 'created', url: prior.url, reused: true } };
      }
      const close = { familyId, actor: userId, sessionId: prior.id };
      if (last.closeAskedBy !== userId) {
        asks += 1;
        // Overtaken by another adult. Their request gets its turn to close it before this
        // one asks again, or two that alternate would each undo the other's ask.
        if (asks % 2 === 0) return { kind: 'busy' };
        await writeCloseAsked(tx, close);
        return { kind: 'close_recorded' };
      }
      const after = await closeSession(tx, close, {
        expire: () => expire(prior.id, limited),
        read: () => retrieve(prior.id, readSession),
      });
      if (after === null) return { kind: 'unexpired', sessionId: prior.id };
      if (after.status === 'complete') {
        return { kind: 'done', result: { status: 'already_paid' } };
      }
    }

    let created: { url: string; id?: string };
    try {
      created = await client.createCheckoutSession(params, limited);
    } catch (err) {
      return { kind: 'create_failed', err };
    }
    if (!created.id) {
      return {
        kind: 'create_failed',
        err: new Error('stripe checkout session response missing id'),
      };
    }
    await tx.insert(schema.auditLog).values(started(created.id));
    return { kind: 'done', result: { status: 'created', url: created.url, reused: false } };
  };

  let decision = await database.transaction(decide);
  for (
    let tries = 1;
    (decision.kind === 'busy' || decision.kind === 'close_recorded') && tries < LOCK_TRIES;
    tries++
  ) {
    if (decision.kind === 'busy') {
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
    decision = await database.transaction(decide);
  }

  // Outside the transaction: the expire's audit row is kept when the create after it
  // fails, and the page's claim row is not rolled back.
  switch (decision.kind) {
    case 'busy':
    case 'close_recorded':
      throw new FamilyCheckoutBusy('one open checkout: the family is busy');
    case 'done':
      return decision.result;
    case 'create_failed':
      throw decision.err;
    case 'unconfirmed_purchase':
      afterTheAnswer(() =>
        input.page(database, { site: 'checkout_unconfirmed_purchase', facts: {}, ref: familyId }),
      );
      return { status: 'already_paid' };
    case 'unexpired':
      pageUnlessClosed({
        database,
        client,
        familyId,
        sessionId: decision.sessionId,
        page: input.page,
      });
      throw new OpenCheckoutNotExpired('the open checkout session was not expired');
  }
}

/**
 * The same rule where a direct /pricing purchase is confirmed and first meets its family.
 * Null while the flag is off.
 */
export interface PurchaseGuard {
  /** Runs the confirmation, and runs it again once a close it needs is on record. */
  confirm<T>(database: Database, bind: () => Promise<T>): Promise<T>;
  /** Under the family lock: expires its open session, and true when it holds another plan. */
  holdsAnotherPlan(tx: Database, purchase: { familyId: string; actor: string }): Promise<boolean>;
  /** After the commit, so no page is claimed by a transaction that rolled back. Waits for nothing. */
  report(
    database: Database,
    bound: { familyId: string; tier: 'plus' | 'family'; duplicate: boolean },
  ): void;
}

/** Rolls the confirmation back, so that the close is on record before Stripe is asked for it. */
class CloseNotOnRecord extends Error {
  override name = 'CloseNotOnRecord';
  constructor(readonly close: SessionClose) {
    super('the close of an open checkout is not on record');
  }
}

export function purchaseGuard(
  deps: {
    env?: Record<string, string | undefined>;
    client?: StripeCheckoutClient | null;
    page?: Pager;
  } = {},
): PurchaseGuard | null {
  const env = deps.env ?? process.env;
  if (!oneOpenCheckoutEnabled(env)) return null;
  const client = deps.client === undefined ? stripeCheckoutClientFromEnv(env) : deps.client;
  const page = deps.page ?? pageOps;
  let looks = 0;
  let unexpired: string | null = null;
  let heldTier: string | null = null;
  const notClosed = (sessionId: string, reason: string) => {
    unexpired = sessionId;
    console.warn({ event: 'pricing_checkout_open_session_unexpired', reason }, 'pricing checkout');
  };

  return {
    async confirm(database, bind) {
      for (;;) {
        looks += 1;
        try {
          return await bind();
        } catch (err) {
          if (!(err instanceof CloseNotOnRecord)) throw err;
          await putCloseOnRecord(database, client, err.close);
        }
      }
    },
    async holdsAnotherPlan(tx, { familyId, actor }) {
      const family = await lockFamily(tx, familyId);
      if (!family) throw new Error('purchase guard: the family is missing');
      heldTier = family.planTier;
      if (familyAlreadySubscribed(family) && (await anotherPurchaseBound(tx, familyId))) {
        return true;
      }
      const last = await lastOpenedSession(tx, familyId);
      if (!last) return false;
      // This buyer has paid, so a Stripe that cannot answer must not undo the confirmation.
      const { retrieveCheckoutSession, expireCheckoutSession } = client ?? {};
      if (!retrieveCheckoutSession || !expireCheckoutSession) {
        notClosed(last.sessionId, 'stripe checkout client not configured');
        return false;
      }
      const { limited, readSession } = stripeLimit();
      const read = () => retrieveCheckoutSession(last.sessionId, readSession);
      let prior: StripeSession | null;
      try {
        prior = (await read()) as StripeSession | null;
      } catch (err) {
        notClosed(last.sessionId, err instanceof Error ? err.name : 'unknown');
        return false;
      }
      if (prior) await settleClose(tx, familyId, last, prior);
      if (prior?.status !== 'open') return paidAndNotYetGranted(tx, familyId, last, prior);

      const close = { familyId, actor, sessionId: prior.id };
      if (last.closeAskedBy !== actor) {
        if (looks < CONFIRMATION_LOOKS) throw new CloseNotOnRecord(close);
        notClosed(last.sessionId, 'the close is not on record');
        return false;
      }
      const after = await closeSession(tx, close, {
        expire: () => expireCheckoutSession(close.sessionId, limited),
        read,
      });
      if (after === null) {
        notClosed(last.sessionId, 'expire');
        return false;
      }
      return paidAndNotYetGranted(tx, familyId, last, after);
    },
    report(database, { familyId, tier, duplicate }) {
      if (duplicate) {
        const transition = heldTier === tier ? 'same_plan' : 'other_plan';
        afterTheAnswer(() =>
          page(database, {
            site: 'checkout_duplicate_payment',
            facts: { transition },
            ref: familyId,
          }),
        );
      }
      if (unexpired) {
        pageUnlessClosed({ database, client, familyId, sessionId: unexpired, page });
      } else settleCloseAfterAnswer({ database, client, familyId });
    },
  };
}

/** A slow Slack, or a Stripe that is down, must not hold a parent at checkout. */
function afterTheAnswer(run: () => Promise<unknown>): void {
  waitUntil(
    run().catch((err: unknown) => {
      console.error(
        {
          event: 'one_open_checkout_after_answer_failed',
          name: err instanceof Error ? err.name : 'unknown',
        },
        'one open checkout',
      );
    }),
  );
}

interface CloseLookup {
  database: Database;
  client: StripeCheckoutClient | null;
  familyId: string;
  /** Absent, the last one the family opened. */
  sessionId?: string;
}

/** Looks once more, with a new time limit, and pages unless that session is closed. */
function pageUnlessClosed({
  page,
  ...lookup
}: CloseLookup & { sessionId: string; page: Pager }): void {
  afterTheAnswer(async () => {
    const closed = await settleUnansweredClose(lookup).catch(() => false);
    if (closed) return;
    const { database, familyId } = lookup;
    await page(database, { site: 'checkout_session_unexpired', facts: {}, ref: familyId });
  });
}

/** For a request that answers without reading the family's last session. */
export function settleCloseAfterAnswer(lookup: CloseLookup): void {
  afterTheAnswer(() => settleUnansweredClose(lookup));
}

/**
 * Asks Stripe nothing unless a close is on record with no outcome. Stripe is read before the
 * lock is taken, because what the answer is followed by also writes to the family row, and
 * an expired session stays expired.
 */
async function settleUnansweredClose(lookup: CloseLookup): Promise<boolean> {
  const { database, client, familyId } = lookup;
  const sessionId = lookup.sessionId ?? (await lastOpenedSession(database, familyId))?.sessionId;
  if (!sessionId) return false;
  const { closed, closeAskedBy } = await closeOnRecord(database, familyId, sessionId);
  if (closed) return true;
  if (!client?.retrieveCheckoutSession || !closeAskedBy) return false;
  const { readSession } = stripeLimit();
  const session = (await client.retrieveCheckoutSession(
    sessionId,
    readSession,
  )) as StripeSession | null;
  if (session?.status !== 'expired') return false;
  await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    await lockFamily(tx, familyId);
    await settleClose(tx, familyId, await closeOnRecord(tx, familyId, sessionId), session);
  });
  return true;
}

async function lockFamily(tx: Database, familyId: string, options?: { skipLocked: true }) {
  const [family] = await tx
    .select({ planTier: schema.families.planTier })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1)
    // Not FOR UPDATE, which makes every insert that names this family wait for Stripe too.
    .for('no key update', options);
  return family ?? null;
}

async function familyExists(tx: Database, familyId: string): Promise<boolean> {
  const [family] = await tx
    .select({ id: schema.families.id })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  return family !== undefined;
}

interface OpenedSession {
  sessionId: string;
  actor: string;
  /** Text, because a JS Date would drop the microseconds. */
  openedAt: string;
  closeAskedBy: string | null;
}

async function lastOpenedSession(tx: Database, familyId: string): Promise<OpenedSession | null> {
  const { auditLog } = schema;
  const [last] = await tx
    .select({
      actor: auditLog.actor,
      sessionId: sql<string>`${auditLog.after} ->> 'sessionId'`,
      openedAt: sql<string>`${auditLog.occurredAt}::text`,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.familyId, familyId),
        eq(auditLog.actionTaken, 'billing_checkout_started'),
        isNotNull(sql`${auditLog.after} ->> 'sessionId'`),
      ),
    )
    .orderBy(desc(auditLog.occurredAt))
    .limit(1);
  if (!last) return null;
  const { closeAskedBy } = await closeOnRecord(tx, familyId, last.sessionId);
  return { ...last, closeAskedBy };
}

interface CloseOnRecord {
  closed: boolean;
  /** Who last asked for it, while no row says that it was closed. */
  closeAskedBy: string | null;
}

async function closeOnRecord(
  tx: Database,
  familyId: string,
  sessionId: string,
): Promise<CloseOnRecord> {
  const { auditLog } = schema;
  const closes = await tx
    .select({ actor: auditLog.actor, verb: auditLog.actionTaken })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.familyId, familyId),
        inArray(auditLog.actionTaken, [
          'billing_checkout_expire_started',
          'billing_checkout_expired',
        ]),
        sql`${auditLog.before} ->> 'sessionId' = ${sessionId}`,
      ),
    )
    .orderBy(desc(auditLog.occurredAt));
  const closed = closes.some(({ verb }) => verb === 'billing_checkout_expired');
  return { closed, closeAskedBy: closed ? null : (closes[0]?.actor ?? null) };
}

async function paidAndNotYetGranted(
  tx: Database,
  familyId: string,
  last: OpenedSession,
  session: Pick<StripeSession, 'status' | 'subscription'> | null,
): Promise<boolean> {
  if (session?.status !== 'complete' || subscriptionEnded(session.subscription)) return false;
  const { auditLog } = schema;
  const [grant] = await tx
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.familyId, familyId),
        eq(auditLog.actionTaken, 'family_plan_updated'),
        gte(auditLog.occurredAt, sql`${last.openedAt}::timestamptz`),
        sql`${auditLog.after} ->> 'planTier' in ('plus', 'family')`,
      ),
    )
    .limit(1);
  return grant === undefined;
}

interface SessionClose {
  familyId: string;
  actor: string;
  sessionId: string;
}

function closeRow({ familyId, actor, sessionId }: SessionClose) {
  return {
    familyId,
    actor,
    targetTable: 'families',
    targetId: familyId,
    before: { sessionId },
    occurredAt: sql`clock_timestamp()`,
  };
}

/** Under the family lock, of a session Stripe has just shown open. Committed before Stripe is asked. */
async function writeCloseAsked(tx: Database, close: SessionClose): Promise<void> {
  await tx
    .insert(schema.auditLog)
    .values({ ...closeRow(close), actionTaken: 'billing_checkout_expire_started' });
}

/** For a confirmation, whose own look was rolled back. If nothing is written, the next look sees why. */
async function putCloseOnRecord(
  database: Database,
  client: StripeCheckoutClient | null,
  close: SessionClose,
): Promise<void> {
  await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    await lockFamily(tx, close.familyId);
    const { readSession } = stripeLimit();
    const session = (await client
      ?.retrieveCheckoutSession?.(close.sessionId, readSession)
      .catch(() => null)) as StripeSession | null | undefined;
    if (session?.status === 'open') await writeCloseAsked(tx, close);
  });
}

async function writeClosed(tx: Database, close: SessionClose): Promise<void> {
  await tx
    .insert(schema.auditLog)
    .values({ ...closeRow(close), actionTaken: 'billing_checkout_expired' });
}

/** Expired early, so closed by request. At its 24 hours a session ends on its own. */
function closedEarly(session: StripeSession): boolean {
  return session.status === 'expired' && Date.now() < session.expires_at * 1000;
}

/** Writes the row of a close that was asked for and whose answer Hale never recorded. */
async function settleClose(
  tx: Database,
  familyId: string,
  { closeAskedBy }: Pick<CloseOnRecord, 'closeAskedBy'>,
  session: StripeSession,
): Promise<void> {
  if (!closeAskedBy || !closedEarly(session)) return;
  await writeClosed(tx, { familyId, actor: closeAskedBy, sessionId: session.id });
}

/**
 * Closes a session whose close is on record. The session as it is now, expired or paid
 * since it was read, or null when Stripe does not show either.
 */
async function closeSession(
  tx: Database,
  close: SessionClose,
  stripe: { expire: () => Promise<void>; read: () => Promise<unknown> },
): Promise<Pick<StripeSession, 'status' | 'subscription'> | null> {
  try {
    await stripe.expire();
  } catch {
    const now = (await stripe.read().catch(() => null)) as StripeSession | null;
    if (now?.status !== 'expired') return now?.status === 'complete' ? now : null;
    if (closedEarly(now)) await writeClosed(tx, close);
    return now;
  }
  await writeClosed(tx, close);
  return { status: 'expired', subscription: null };
}

/** A paid /pricing purchase of the last day that confirming one of this family's numbers would bind here. */
async function unconfirmedPurchase(tx: Database, familyId: string): Promise<boolean> {
  const { familyMembers, parentChannels, pricingCheckoutPayments: purchase, users } = schema;
  const channels = await tx
    .select({ hash: parentChannels.phoneE164Hash })
    .from(parentChannels)
    .where(
      and(
        eq(parentChannels.familyId, familyId),
        isNull(parentChannels.revokedAt),
        isNotNull(parentChannels.verifiedAt),
      ),
    );
  const members = await tx
    .select({ externalAuthId: users.externalAuthId })
    .from(familyMembers)
    .innerJoin(users, eq(users.id, familyMembers.userId))
    .where(eq(familyMembers.familyId, familyId));
  const byPhone = smsExternalAuthId('');
  const hashes = [
    ...channels.map((row) => row.hash),
    ...members.flatMap(({ externalAuthId }) =>
      externalAuthId?.startsWith(byPhone) ? [externalAuthId.slice(byPhone.length)] : [],
    ),
  ];
  const [unconfirmed] = await tx
    .select({ id: purchase.id })
    .from(purchase)
    .where(
      and(
        inArray(purchase.phoneE164Hash, hashes),
        isNull(purchase.boundAt),
        isNull(purchase.endedAt),
        gt(purchase.createdAt, new Date(Date.now() - UNCONFIRMED_PURCHASE_REFUSES_MS)),
      ),
    )
    .limit(1);
  return unconfirmed !== undefined;
}

/**
 * The family row can still lack the first purchase's subscription id: a purchase can name
 * none, or one another family holds. A purchase from before the family's plan last ended
 * pays for nothing now.
 */
async function anotherPurchaseBound(tx: Database, familyId: string): Promise<boolean> {
  const { auditLog, pricingCheckoutPayments: purchase } = schema;
  const [other] = await tx
    .select({ id: purchase.id })
    .from(purchase)
    .where(
      and(
        eq(purchase.boundFamilyId, familyId),
        notExists(
          tx
            .select({ id: auditLog.id })
            .from(auditLog)
            .where(
              and(
                eq(auditLog.familyId, familyId),
                eq(auditLog.actionTaken, 'family_plan_updated'),
                gte(auditLog.occurredAt, purchase.boundAt),
                sql`${auditLog.after} ->> 'planTier' = 'free'`,
              ),
            ),
        ),
      ),
    )
    .limit(1);
  return other !== undefined;
}

/**
 * Ended means the webhook would leave the family on Free: any status but the webhook's
 * live ones and `incomplete`, whose first payment may yet go through. A subscription
 * whose status cannot be read counts as live.
 */
function subscriptionEnded(subscription: StripeSession['subscription']): boolean {
  return (
    typeof subscription === 'object' &&
    subscription !== null &&
    typeof subscription.status === 'string' &&
    subscription.status !== 'incomplete' &&
    !LIVE_SUBSCRIPTION.has(subscription.status)
  );
}
