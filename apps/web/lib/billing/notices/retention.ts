import { type BillingNoticeEventFacts, type Database, schema } from '@hale/db';
import { and, asc, eq, inArray, lt, ne, sql } from 'drizzle-orm';

/**
 * VIL-748 · how long a billing notice holds amounts and Stripe ids. The one reader of a
 * finished notice's amounts compares an older refund event with them (`refundAlreadyTold`),
 * and the webhook records no event older than `MAX_EVENT_AGE_MS`, so a week past the
 * notice's last event they can change nothing. The row, its lane, status and dates stay.
 */
export const BILLING_NOTICE_RETENTION_DAYS = 7;

const RETENTION_MS = BILLING_NOTICE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const NOTHING: BillingNoticeEventFacts = { eventIds: [] };

/**
 * A payment keeps the subscription it was for while its payer is in the family: that is how
 * a cancel or refund months later finds whose money it is (payer.ts `subscriptionPayer`).
 */
const RETAINED = sql<BillingNoticeEventFacts>`case
  when ${schema.billingNotices.lane} = 'payment'
    and ${schema.billingNotices.facts}->>'subscriptionId' is not null
    and exists (
      select 1 from ${schema.familyMembers}
      where ${schema.familyMembers.familyId} = ${schema.billingNotices.familyId}
        and ${schema.familyMembers.userId} = ${schema.billingNotices.parentUserId}
    )
  then jsonb_build_object(
    'eventIds', '[]'::jsonb,
    'subscriptionId', ${schema.billingNotices.facts}->>'subscriptionId'
  )
  else '{"eventIds": []}'::jsonb
end`;

/** `updated_at` is left alone: the duplicate-payment review counts its days from it. */
export async function stripAgedBillingNotices(
  database: Database,
  now: Date,
  batch: number,
): Promise<number> {
  const notices = schema.billingNotices;
  const aged = lt(notices.lastEventAt, new Date(now.getTime() - RETENTION_MS));
  const due = await database
    .select({ id: notices.id })
    .from(notices)
    .where(and(aged, ne(notices.facts, RETAINED)))
    .orderBy(asc(notices.lastEventAt), asc(notices.id))
    .limit(batch);
  if (due.length === 0) return 0;
  const stripped = await database
    .update(notices)
    .set({ facts: RETAINED })
    .where(
      and(
        aged,
        inArray(
          notices.id,
          due.map((row) => row.id),
        ),
      ),
    )
    .returning({ id: notices.id });
  return stripped.length;
}

/** A payer with no seat anywhere: no text about their money can go out, so nothing is
 * compared with these rows again. An unfinished one is the drain's to end. */
export async function stripDepartedPayerNotices(
  database: Pick<Database, 'update'>,
  userId: string,
): Promise<number> {
  const notices = schema.billingNotices;
  const stripped = await database
    .update(notices)
    .set({ facts: NOTHING })
    .where(
      and(
        eq(notices.parentUserId, userId),
        inArray(notices.status, ['sent', 'dropped']),
        sql`${notices.facts} <> '{"eventIds": []}'::jsonb`,
      ),
    )
    .returning({ id: notices.id });
  return stripped.length;
}
