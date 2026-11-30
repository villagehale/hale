import { type Database, schema } from '@hale/db';
import { and, desc, eq, gte, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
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
 * A direct /pricing purchase has no family until its code is confirmed. One paid with a
 * number of this family and not yet confirmed answers already_paid and pages #ops, and
 * `purchaseGuard` holds the same rule for the confirmation itself.
 * A checkout never queues for the lock: while another transaction holds the row it tries
 * again, holding nothing, and then gives up. So whatever does queue for that row, a
 * confirmation or a billing webhook, waits for one checkout and not for a line of taps. All
 * the Stripe calls a request makes under the lock share one time limit, so a Stripe that
 * never answers cannot cost what waits behind it its own query timer.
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
 * For every Stripe call one request makes under the lock, together. createDb cancels a
 * statement after QUERY_TIMEOUT_MS (8 s), one that waits for this lock included, and a
 * webhook can wait behind a confirmation that waits behind a checkout: two limits, plus
 * their queries, must fit.
 */
const STRIPE_UNDER_LOCK_MS = 3_000;

/** Long enough to outwait a checkout and a confirmation that both use their whole limit. */
const LOCK_TRIES = 60;
const LOCK_RETRY_MS = 100;

const stripeLimit = () => {
  const signal = AbortSignal.timeout(STRIPE_UNDER_LOCK_MS);
  return { limited: { signal }, readSession: { signal, expand: ['subscription'] } };
};

interface StripeSession {
  id: string;
  status: string;
  url: string | null;
  metadata: Record<string, string> | null;
  subscription: { status?: string } | string | null;
}

type Pager = (database: Database, page: OpsPage) => Promise<OpsPagerOutcome>;

type Decision =
  | { kind: 'busy' }
  | { kind: 'done'; result: OneOpenCheckoutResult }
  | { kind: 'unconfirmed_purchase' }
  | { kind: 'unexpired' }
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

    if (last && (await paidAndNotYetGranted(tx, familyId, last, prior))) {
      return { kind: 'done', result: { status: 'already_paid' } };
    }
    if (prior?.status === 'open') {
      const form = checkoutForm(params);
      const held = prior.metadata ?? {};
      const carriesMore = Object.keys(held).some((key) => !form.has(`metadata[${key}]`));
      const sameAsk = last?.actor === userId && held.priceId === params.priceId;
      if (prior.url && sameAsk && !carriesMore) {
        await tx.insert(schema.auditLog).values(started(prior.id));
        return { kind: 'done', result: { status: 'created', url: prior.url, reused: true } };
      }
      try {
        await expire(prior.id, limited);
      } catch {
        // Stripe refuses to expire a session that was paid since the read above.
        const now = (await retrieve(prior.id, readSession).catch(
          () => null,
        )) as StripeSession | null;
        return now?.status === 'complete'
          ? { kind: 'done', result: { status: 'already_paid' } }
          : { kind: 'unexpired' };
      }
      await writeExpired(tx, familyId, userId, prior.id);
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
  for (let tries = 1; decision.kind === 'busy' && tries < LOCK_TRIES; tries++) {
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    decision = await database.transaction(decide);
  }

  // Outside the transaction: the expire's audit row is kept when the create after it
  // fails, and the page's claim row is not rolled back.
  switch (decision.kind) {
    case 'busy':
      throw new FamilyCheckoutBusy('one open checkout: the family is busy');
    case 'done':
      return decision.result;
    case 'create_failed':
      throw decision.err;
    case 'unconfirmed_purchase':
      await input.page(database, {
        site: 'checkout_unconfirmed_purchase',
        facts: {},
        ref: familyId,
      });
      return { status: 'already_paid' };
    case 'unexpired':
      await input.page(database, { site: 'checkout_session_unexpired', facts: {}, ref: familyId });
      throw new OpenCheckoutNotExpired('the open checkout session was not expired');
  }
}

/**
 * The same rule where a direct /pricing purchase is confirmed and first meets its family.
 * Null while the flag is off.
 */
export interface PurchaseGuard {
  /** Under the family lock: expires its open session, and true when it holds another plan. */
  holdsAnotherPlan(tx: Database, purchase: { familyId: string; actor: string }): Promise<boolean>;
  /** After the commit, so no page is claimed by a transaction that rolled back. */
  report(
    database: Database,
    bound: { familyId: string; tier: 'plus' | 'family'; duplicate: boolean },
  ): Promise<void>;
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
  let unexpired = false;
  let heldTier: string | null = null;

  return {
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
      try {
        const { retrieveCheckoutSession, expireCheckoutSession } = client ?? {};
        if (!retrieveCheckoutSession || !expireCheckoutSession) {
          throw new Error('stripe checkout client not configured');
        }
        const { limited, readSession } = stripeLimit();
        const prior = (await retrieveCheckoutSession(
          last.sessionId,
          readSession,
        )) as StripeSession | null;
        if (await paidAndNotYetGranted(tx, familyId, last, prior)) return true;
        if (prior?.status === 'open') {
          await expireCheckoutSession(prior.id, limited);
          await writeExpired(tx, familyId, actor, prior.id);
        }
      } catch (err) {
        unexpired = true;
        console.warn(
          {
            event: 'pricing_checkout_open_session_unexpired',
            name: err instanceof Error ? err.name : 'unknown',
          },
          'pricing checkout',
        );
      }
      return false;
    },
    async report(database, { familyId, tier, duplicate }) {
      if (unexpired) {
        await page(database, { site: 'checkout_session_unexpired', facts: {}, ref: familyId });
      }
      if (!duplicate) return;
      const transition = heldTier === tier ? 'same_plan' : 'other_plan';
      await page(database, {
        site: 'checkout_duplicate_payment',
        facts: { transition },
        ref: familyId,
      });
    },
  };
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
  return last ?? null;
}

async function paidAndNotYetGranted(
  tx: Database,
  familyId: string,
  last: OpenedSession,
  session: StripeSession | null,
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

async function writeExpired(
  tx: Database,
  familyId: string,
  actor: string,
  sessionId: string,
): Promise<void> {
  await tx.insert(schema.auditLog).values({
    familyId,
    actor,
    actionTaken: 'billing_checkout_expired',
    targetTable: 'families',
    targetId: familyId,
    before: { sessionId },
    occurredAt: sql`clock_timestamp()`,
  });
}

/** A paid /pricing purchase that confirming a code on one of this family's numbers would bind here. */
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
      ),
    )
    .limit(1);
  return unconfirmed !== undefined;
}

/**
 * The family row can still lack the first purchase's subscription id: the bind writes it
 * after its commit, best-effort.
 */
async function anotherPurchaseBound(tx: Database, familyId: string): Promise<boolean> {
  const [other] = await tx
    .select({ id: schema.pricingCheckoutPayments.id })
    .from(schema.pricingCheckoutPayments)
    .where(eq(schema.pricingCheckoutPayments.boundFamilyId, familyId))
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
