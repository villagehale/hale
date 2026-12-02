import { type BillingNotice, type Database, schema } from '@hale/db';
import { and, eq, gte, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import { isUuid } from '~/lib/channel/mid-activity/claim';
import { isParentRole } from '~/lib/channel/role-scope';
import { endedSubscriptionIds } from './merge';

type PayerDb = Pick<Database, 'select' | 'selectDistinct'>;

export type NoticePayer =
  | { status: 'resolved'; parentUserId: string }
  | { status: 'payer_unresolved' }
  | { status: 'recipient_gone' };

/** The audit row is written right after Stripe returns the session. */
const SESSION_BIND_BEFORE_MS = 10_000;
const SESSION_BIND_AFTER_MS = 60_000;

/**
 * VIL-735 · the one parent a billing text may go to. Nothing stores who paid, so it is
 * read from the `billing_checkout_started` audit row, whose actor is the signed-in user.
 *
 * A payment binds to the session's own time, because parent A can start a checkout, B
 * open and abandon one an hour later, and A then pay: the newest row names the wrong
 * adult. Hale's own checkout always writes that row, so a session with none in its window
 * is one Hale did not create, and nobody is bound to it. A cancel or refund follows the
 * subscription it is about, because a rebuy reuses the Stripe customer. Anything short of
 * exactly one parent is `payer_unresolved`: this never falls back to the primary parent,
 * which could tell one adult about another's payment.
 *
 * `boundPayerOnly` (VIL-729) ends the plan-change lane's fallback to the family's only
 * checkout actor: every subscription named must be bound to the same one adult.
 */
export async function resolveNoticePayer(
  database: PayerDb,
  notice: Pick<BillingNotice, 'familyId' | 'lane' | 'facts'>,
  { boundPayerOnly }: { boundPayerOnly: boolean },
): Promise<NoticePayer> {
  // That row is written with its recipient, so one without is an account since erased.
  if (notice.lane === 'other_parent') return { status: 'recipient_gone' };
  const parentUserId =
    notice.lane === 'payment'
      ? await paymentPayer(database, notice)
      : boundPayerOnly
        ? await boundPlanChangePayer(database, notice)
        : await planChangePayer(database, notice);
  if (parentUserId === null) return { status: 'payer_unresolved' };
  return confirmPayerSeat(database, notice.familyId, parentUserId);
}

/** The payer must still hold a parent's seat in this family. */
export async function confirmPayerSeat(
  database: PayerDb,
  familyId: string,
  parentUserId: string,
): Promise<NoticePayer> {
  const [seat] = await database
    .select({ role: schema.familyMembers.role })
    .from(schema.familyMembers)
    .where(
      and(
        eq(schema.familyMembers.familyId, familyId),
        eq(schema.familyMembers.userId, parentUserId),
      ),
    )
    .limit(1);
  if (!seat || !isParentRole(seat.role)) return { status: 'recipient_gone' };
  return { status: 'resolved', parentUserId };
}

async function checkoutActors(
  database: PayerDb,
  familyId: string,
  window?: { from: Date; to: Date },
): Promise<string[]> {
  const rows = await database
    .selectDistinct({ actor: schema.auditLog.actor })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, familyId),
        eq(schema.auditLog.actionTaken, 'billing_checkout_started'),
        window ? gte(schema.auditLog.occurredAt, window.from) : undefined,
        window ? lte(schema.auditLog.occurredAt, window.to) : undefined,
      ),
    );
  return rows.map((row) => row.actor);
}

async function singleCheckoutActor(database: PayerDb, familyId: string): Promise<string | null> {
  const actors = await checkoutActors(database, familyId);
  return actors.length === 1 ? (actors[0] as string) : null;
}

async function paymentPayer(
  database: PayerDb,
  notice: Pick<BillingNotice, 'familyId' | 'facts'>,
): Promise<string | null> {
  const created = notice.facts.sessionCreatedAt;
  if (!created) return null;
  const at = new Date(created).getTime();
  const bound = await checkoutActors(database, notice.familyId, {
    from: new Date(at - SESSION_BIND_BEFORE_MS),
    to: new Date(at + SESSION_BIND_AFTER_MS),
  });
  const actor = bound.length === 1 ? bound[0] : undefined;
  return actor && isUuid(actor) ? actor : null;
}

async function planChangePayer(
  database: PayerDb,
  notice: Pick<BillingNotice, 'familyId' | 'facts'>,
): Promise<string | null> {
  const subjects = new Set<string>();
  let needsSingleActor = false;
  for (const id of endedSubscriptionIds(notice.facts)) subjects.add(id);
  for (const refund of notice.facts.refunds ?? []) {
    if (refund.subscriptionId) subjects.add(refund.subscriptionId);
    else needsSingleActor = true;
  }
  if (subjects.size === 0) needsSingleActor = true;

  const parents = new Set<string>();
  for (const subscriptionId of subjects) {
    const payer = await subscriptionPayer(database, notice.familyId, subscriptionId);
    if (payer) parents.add(payer);
    else needsSingleActor = true;
  }
  if (needsSingleActor) {
    const actor = await singleCheckoutActor(database, notice.familyId);
    if (actor === null) return null;
    parents.add(actor);
  }
  return parents.size === 1 ? ([...parents][0] as string) : null;
}

/** The parent a payment notice resolved for exactly this subscription. */
async function subscriptionPayer(
  database: PayerDb,
  familyId: string,
  subscriptionId: string,
): Promise<string | null> {
  const rows = await database
    .selectDistinct({ parentUserId: schema.billingNotices.parentUserId })
    .from(schema.billingNotices)
    .where(
      and(
        eq(schema.billingNotices.familyId, familyId),
        eq(schema.billingNotices.lane, 'payment'),
        isNotNull(schema.billingNotices.parentUserId),
        sql`${schema.billingNotices.facts}->>'subscriptionId' = ${subscriptionId}`,
      ),
    );
  return rows.length === 1 ? (rows[0]?.parentUserId ?? null) : null;
}

/** The one adult every subscription in this notice is bound to. */
export async function boundPlanChangePayer(
  database: PayerDb,
  notice: Pick<BillingNotice, 'familyId' | 'facts'>,
): Promise<string | null> {
  const subjects = new Set<string>(endedSubscriptionIds(notice.facts));
  for (const refund of notice.facts.refunds ?? []) {
    if (!refund.subscriptionId) return null;
    subjects.add(refund.subscriptionId);
  }
  const payers = new Set<string>();
  for (const subscriptionId of subjects) {
    const payer = await boundSubscriptionPayer(database, notice.familyId, subscriptionId);
    if (payer === null) return null;
    payers.add(payer);
  }
  const [only, ...others] = payers;
  return only !== undefined && others.length === 0 ? only : null;
}

/** The one adult bound to this subscription by either door it can be bought through. */
async function boundSubscriptionPayer(
  database: PayerDb,
  familyId: string,
  subscriptionId: string,
): Promise<string | null> {
  const payers = new Set<string>([
    ...(await signedInPayers(database, familyId, subscriptionId)),
    ...(await directCheckoutPayers(database, familyId, subscriptionId)),
  ]);
  const [only, ...others] = payers;
  return only !== undefined && others.length === 0 ? only : null;
}

/**
 * A payment notice's payer, read from its session's own time, as the receipt itself is. The
 * row's adult is what is left once the session time is blanked (retention.ts).
 */
async function signedInPayers(
  database: PayerDb,
  familyId: string,
  subscriptionId: string,
): Promise<string[]> {
  const payments = await database
    .select({
      parentUserId: schema.billingNotices.parentUserId,
      facts: schema.billingNotices.facts,
    })
    .from(schema.billingNotices)
    .where(
      and(
        eq(schema.billingNotices.familyId, familyId),
        eq(schema.billingNotices.lane, 'payment'),
        sql`${schema.billingNotices.facts}->>'subscriptionId' = ${subscriptionId}`,
      ),
    );
  const payers = await Promise.all(
    payments.map(
      async ({ parentUserId, facts }) =>
        facts.sessionCreatedAt ? await paymentPayer(database, { familyId, facts }) : parentUserId,
    ),
  );
  return payers.filter((payer) => payer !== null);
}

/** A /pricing purchase has no signed-in buyer: its payer is the adult whose code bound it. */
async function directCheckoutPayers(
  database: PayerDb,
  familyId: string,
  subscriptionId: string,
): Promise<string[]> {
  const purchases = await database
    .select({ sessionId: schema.pricingCheckoutPayments.stripeSessionId })
    .from(schema.pricingCheckoutPayments)
    .where(
      and(
        eq(schema.pricingCheckoutPayments.stripeSubscriptionId, subscriptionId),
        eq(schema.pricingCheckoutPayments.boundFamilyId, familyId),
        isNotNull(schema.pricingCheckoutPayments.boundAt),
      ),
    );
  if (purchases.length === 0) return [];
  const binds = await database
    .selectDistinct({ actor: schema.auditLog.actor })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, familyId),
        inArray(schema.auditLog.actionTaken, [
          'pricing_checkout_bound',
          'pricing_checkout_duplicate',
        ]),
        inArray(
          sql<string>`${schema.auditLog.after}->>'sessionId'`,
          purchases.map((purchase) => purchase.sessionId),
        ),
      ),
    );
  return binds.map((bind) => bind.actor).filter(isUuid);
}
