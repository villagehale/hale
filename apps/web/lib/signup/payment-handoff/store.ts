import { type Database, type PaymentAttempt, schema } from '@hale/db';
import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { paymentHandoffFamilyIds } from './flag';
import { NUDGE_LEAD_MAX_MS, NUDGE_LEAD_MIN_MS, type PaymentStatus } from './machine';

/**
 * While PAYMENT_HANDOFF_FAMILIES is set, a family it leaves out is not claimed.
 * Empty: every family, which is today's sweep.
 */
function onHandoffList() {
  const families = paymentHandoffFamilyIds();
  if (families.length === 0) return sql`true`;
  return inArray(sql`${schema.paymentAttempts.familyId}::text`, families);
}

const OPEN: PaymentStatus[] = ['ready', 'paying'];

export async function auditPaymentHandoff(
  database: Database,
  input: {
    familyId: string;
    actor: string;
    attemptId: string;
    step: string;
    status: string;
    host: string;
  },
): Promise<void> {
  await database.insert(schema.auditLog).values({
    familyId: input.familyId,
    actor: input.actor,
    actionTaken: 'payment_handoff',
    targetTable: 'payment_attempts',
    targetId: input.attemptId,
    after: { step: input.step, status: input.status, host: input.host },
  });
}

export async function openAttemptForOffer(
  database: Database,
  offerId: string,
): Promise<PaymentAttempt | null> {
  const [row] = await database
    .select()
    .from(schema.paymentAttempts)
    .where(
      and(
        eq(schema.paymentAttempts.offerId, offerId),
        inArray(schema.paymentAttempts.status, OPEN),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function attemptByLoginLink(
  database: Database,
  loginLinkId: string,
): Promise<PaymentAttempt | null> {
  const [row] = await database
    .select()
    .from(schema.paymentAttempts)
    .where(eq(schema.paymentAttempts.loginLinkId, loginLinkId))
    .limit(1);
  return row ?? null;
}

export async function attemptById(database: Database, id: string): Promise<PaymentAttempt | null> {
  const [row] = await database
    .select()
    .from(schema.paymentAttempts)
    .where(eq(schema.paymentAttempts.id, id))
    .limit(1);
  return row ?? null;
}

/** Newest handoff this parent can still answer. Paid is not one of them. */
export async function openReplyAttempt(
  database: Database,
  input: { familyId: string; parentUserId: string; now: Date },
): Promise<PaymentAttempt | null> {
  const since = new Date(input.now.getTime() - 6 * 60 * 60_000);
  const [row] = await database
    .select()
    .from(schema.paymentAttempts)
    .where(
      and(
        eq(schema.paymentAttempts.familyId, input.familyId),
        eq(schema.paymentAttempts.parentUserId, input.parentUserId),
        inArray(schema.paymentAttempts.status, ['ready', 'paying', 'expired', 'failed']),
        sql`${schema.paymentAttempts.createdAt} > ${since}`,
      ),
    )
    .orderBy(sql`${schema.paymentAttempts.createdAt} desc`)
    .limit(1);
  return row ?? null;
}

export async function childName(
  database: Database,
  input: { familyId: string; childId: string },
): Promise<string | null> {
  const [row] = await database
    .select({ name: schema.children.name })
    .from(schema.children)
    .where(and(eq(schema.children.id, input.childId), eq(schema.children.familyId, input.familyId)))
    .limit(1);
  return row?.name ?? null;
}

export async function childStageFacts(
  database: Database,
  input: { familyId: string; childId: string },
): Promise<{ name: string | null; dateOfBirth: string } | null> {
  const [row] = await database
    .select({ name: schema.children.name, dateOfBirth: schema.children.dateOfBirth })
    .from(schema.children)
    .where(and(eq(schema.children.id, input.childId), eq(schema.children.familyId, input.familyId)))
    .limit(1);
  return row ?? null;
}

export async function markOpened(
  database: Database,
  input: { id: string; now: Date },
): Promise<void> {
  await database
    .update(schema.paymentAttempts)
    .set({
      openedAt: sql`coalesce(${schema.paymentAttempts.openedAt}, ${input.now})`,
      engagedAt: sql`coalesce(${schema.paymentAttempts.engagedAt}, ${input.now})`,
      status: sql`case when ${schema.paymentAttempts.status} = 'ready' then 'paying' else ${schema.paymentAttempts.status} end`,
      updatedAt: input.now,
    })
    .where(eq(schema.paymentAttempts.id, input.id));
}

export async function markEngaged(
  database: Database,
  input: { id: string; now: Date },
): Promise<void> {
  await database
    .update(schema.paymentAttempts)
    .set({
      engagedAt: sql`coalesce(${schema.paymentAttempts.engagedAt}, ${input.now})`,
      updatedAt: input.now,
    })
    .where(eq(schema.paymentAttempts.id, input.id));
}

/** One page read per tick: the open row least recently read. Compare-and-set on detected_at. */
export async function claimPageRead(database: Database, now: Date): Promise<PaymentAttempt | null> {
  const rows = await database
    .select()
    .from(schema.paymentAttempts)
    .where(and(inArray(schema.paymentAttempts.status, OPEN), onHandoffList()))
    .orderBy(asc(schema.paymentAttempts.detectedAt))
    .limit(8);
  for (const row of rows) {
    const [claimed] = await database
      .update(schema.paymentAttempts)
      .set({ detectedAt: now, updatedAt: now })
      .where(
        and(
          eq(schema.paymentAttempts.id, row.id),
          row.detectedAt
            ? eq(schema.paymentAttempts.detectedAt, row.detectedAt)
            : isNull(schema.paymentAttempts.detectedAt),
        ),
      )
      .returning();
    if (claimed) return claimed;
  }
  return null;
}

/**
 * Open checkouts whose remote browser can still be kept on the provider.
 * Does not claim a page-read slot: every listed row is visited this tick.
 */
export async function openAttemptsForKeepAlive(database: Database): Promise<PaymentAttempt[]> {
  return database
    .select()
    .from(schema.paymentAttempts)
    .where(
      and(
        inArray(schema.paymentAttempts.status, OPEN),
        isNotNull(schema.paymentAttempts.browserId),
        onHandoffList(),
      ),
    )
    .orderBy(asc(schema.paymentAttempts.createdAt))
    .limit(8);
}

/** One mailbox per tick. The slot is spent before the fetch, so a crash does not burst. */
export async function claimMailCheck(
  database: Database,
  now: Date,
): Promise<PaymentAttempt | null> {
  const [row] = await database
    .select()
    .from(schema.paymentAttempts)
    .where(
      and(
        inArray(schema.paymentAttempts.status, OPEN),
        lte(schema.paymentAttempts.mailDueAt, now),
        onHandoffList(),
      ),
    )
    .orderBy(asc(schema.paymentAttempts.mailDueAt))
    .limit(1);
  if (!row || row.mailChecks >= 3) return null;
  const [claimed] = await database
    .update(schema.paymentAttempts)
    .set({
      mailChecks: row.mailChecks + 1,
      mailDueAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.paymentAttempts.id, row.id),
        eq(schema.paymentAttempts.mailChecks, row.mailChecks),
        inArray(schema.paymentAttempts.status, OPEN),
      ),
    )
    .returning();
  return claimed ?? null;
}

export function bookingSettled(
  attempt: Pick<PaymentAttempt, 'bookingId' | 'paidBooking'>,
): boolean {
  return attempt.bookingId != null || attempt.paidBooking != null;
}

export function paidFollowupDone(
  attempt: Pick<PaymentAttempt, 'bookingId' | 'paidBooking' | 'paidToldAt'>,
): boolean {
  return bookingSettled(attempt) && attempt.paidToldAt != null;
}

/**
 * One unfinished paid row per tick. The try is counted before the work, so a crash still counts.
 * A row already paged to ops waits behind rows that have not been paged, so one stuck
 * payment does not take every minute.
 */
export async function claimPaidFinish(
  database: Database,
  now: Date,
): Promise<PaymentAttempt | null> {
  const [row] = await database
    .select()
    .from(schema.paymentAttempts)
    .where(
      and(
        eq(schema.paymentAttempts.status, 'paid'),
        or(
          isNull(schema.paymentAttempts.paidToldAt),
          and(isNull(schema.paymentAttempts.bookingId), isNull(schema.paymentAttempts.paidBooking)),
        ),
        onHandoffList(),
      ),
    )
    .orderBy(
      sql`${schema.paymentAttempts.paidPagedAt} is null desc`,
      asc(schema.paymentAttempts.paidAt),
    )
    .limit(1);
  if (!row || paidFollowupDone(row)) return null;
  const [claimed] = await database
    .update(schema.paymentAttempts)
    .set({ paidFinishTries: row.paidFinishTries + 1, updatedAt: now })
    .where(
      and(
        eq(schema.paymentAttempts.id, row.id),
        eq(schema.paymentAttempts.paidFinishTries, row.paidFinishTries),
        eq(schema.paymentAttempts.status, 'paid'),
      ),
    )
    .returning();
  return claimed ?? null;
}

export async function markPaidTold(
  database: Database,
  input: { id: string; now: Date },
): Promise<void> {
  await database
    .update(schema.paymentAttempts)
    .set({
      paidToldAt: sql`coalesce(${schema.paymentAttempts.paidToldAt}, ${input.now})`,
      updatedAt: input.now,
    })
    .where(eq(schema.paymentAttempts.id, input.id));
}

export async function markPaidBookingSkip(
  database: Database,
  input: { id: string; kind: 'teen' | 'no_session'; now: Date },
): Promise<void> {
  await database
    .update(schema.paymentAttempts)
    .set({
      paidBooking: sql`coalesce(${schema.paymentAttempts.paidBooking}, ${input.kind})`,
      updatedAt: input.now,
    })
    .where(eq(schema.paymentAttempts.id, input.id));
}

export async function markPaidPaged(
  database: Database,
  input: { id: string; now: Date },
): Promise<void> {
  await database
    .update(schema.paymentAttempts)
    .set({
      paidPagedAt: sql`coalesce(${schema.paymentAttempts.paidPagedAt}, ${input.now})`,
      updatedAt: input.now,
    })
    .where(eq(schema.paymentAttempts.id, input.id));
}

export async function claimNudge(database: Database, now: Date): Promise<PaymentAttempt | null> {
  const earliest = new Date(now.getTime() + NUDGE_LEAD_MIN_MS);
  const latest = new Date(now.getTime() + NUDGE_LEAD_MAX_MS);
  const [row] = await database
    .select()
    .from(schema.paymentAttempts)
    .where(
      and(
        inArray(schema.paymentAttempts.status, OPEN),
        isNull(schema.paymentAttempts.openedAt),
        isNull(schema.paymentAttempts.nudgeSentAt),
        gte(schema.paymentAttempts.holdExpiresAt, earliest),
        lte(schema.paymentAttempts.holdExpiresAt, latest),
        onHandoffList(),
      ),
    )
    .orderBy(asc(schema.paymentAttempts.holdExpiresAt))
    .limit(1);
  if (!row) return null;
  const [claimed] = await database
    .update(schema.paymentAttempts)
    .set({ nudgeSentAt: now, updatedAt: now })
    .where(
      and(
        eq(schema.paymentAttempts.id, row.id),
        isNull(schema.paymentAttempts.nudgeSentAt),
        isNull(schema.paymentAttempts.openedAt),
      ),
    )
    .returning();
  return claimed ?? null;
}

export async function releaseNudge(database: Database, id: string, now: Date): Promise<void> {
  await database
    .update(schema.paymentAttempts)
    .set({ nudgeSentAt: null, updatedAt: now })
    .where(and(eq(schema.paymentAttempts.id, id), eq(schema.paymentAttempts.nudgeSentAt, now)));
}

export async function openPastHold(database: Database, now: Date): Promise<PaymentAttempt[]> {
  return database
    .select()
    .from(schema.paymentAttempts)
    .where(
      and(
        inArray(schema.paymentAttempts.status, OPEN),
        lte(schema.paymentAttempts.holdExpiresAt, now),
        onHandoffList(),
      ),
    );
}

export async function setAttemptStatus(
  database: Database,
  input: {
    id: string;
    from: readonly PaymentStatus[];
    status: PaymentStatus;
    now: Date;
    confirmationNumber?: string | null;
    amountCents?: number | null;
    currency?: 'cad' | 'usd' | null;
    detection?: PaymentAttempt['detection'];
    paidAt?: Date | null;
  },
): Promise<PaymentAttempt | null> {
  const [row] = await database
    .update(schema.paymentAttempts)
    .set({
      status: input.status,
      updatedAt: input.now,
      ...(input.confirmationNumber !== undefined
        ? { confirmationNumber: input.confirmationNumber }
        : {}),
      ...(input.amountCents !== undefined ? { amountCents: input.amountCents } : {}),
      ...(input.currency !== undefined ? { currency: input.currency } : {}),
      ...(input.detection !== undefined ? { detection: input.detection } : {}),
      ...(input.paidAt !== undefined ? { paidAt: input.paidAt } : {}),
    })
    .where(
      and(
        eq(schema.paymentAttempts.id, input.id),
        inArray(schema.paymentAttempts.status, [...input.from]),
      ),
    )
    .returning();
  return row ?? null;
}

export async function recordMailOutcome(
  database: Database,
  input: {
    id: string;
    now: Date;
    messageId: string | null;
    outcome: string;
    nextDue: Date | null;
  },
): Promise<void> {
  await database
    .update(schema.paymentAttempts)
    .set({
      lastMailMessageId: input.messageId,
      lastMailOutcome: input.outcome,
      mailDueAt: input.nextDue,
      updatedAt: input.now,
    })
    .where(eq(schema.paymentAttempts.id, input.id));
}

export async function recordRerun(
  database: Database,
  input: { id: string; now: Date; result: string },
): Promise<boolean> {
  const [row] = await database
    .update(schema.paymentAttempts)
    .set({ rerunAt: input.now, rerunResult: input.result, updatedAt: input.now })
    .where(and(eq(schema.paymentAttempts.id, input.id), isNull(schema.paymentAttempts.rerunAt)))
    .returning({ id: schema.paymentAttempts.id });
  return Boolean(row);
}

export async function requeuePlanOffer(
  database: Database,
  input: { offerId: string; familyId: string; now: Date },
): Promise<'queued' | 'offer_moved'> {
  const offers = schema.authorizedSignupOffers;
  const [updated] = await database
    .update(offers)
    .set({
      status: 'planned',
      planResume: null,
      planLeaseUntil: null,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(offers.id, input.offerId),
        eq(offers.familyId, input.familyId),
        eq(offers.status, 'handed_back'),
      ),
    )
    .returning({ id: offers.id });
  return updated ? 'queued' : 'offer_moved';
}
