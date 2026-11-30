import { type Database, schema } from '@hale/db';
import { and, asc, gte, inArray, lte, sql } from 'drizzle-orm';
import {
  FAILURE_PAGE_LOOKBACK_MS,
  OPS_PAGE_ROUTE,
  type OpsPage,
  type OpsPager,
  STALE_CLAIM_MS,
} from '~/lib/monitoring/failure-page';
import { NOTICE_UNSENT_SITE, PAGED_DROPS } from './run';

/** A day inside the claims' own life: a page whose claim was pruned would go out again. */
const LOOKBACK_MS = FAILURE_PAGE_LOOKBACK_MS - 24 * 60 * 60 * 1000;
const MAX_PER_RUN = 25;

type PageReason = Extract<OpsPage, { site: typeof NOTICE_UNSENT_SITE }>['facts']['reason'];

/** The drops that page, and what each page says. */
const PAGE_REASON = new Map<string, PageReason>([
  ...PAGED_DROPS.map((reason) => [reason, reason] as const),
  ['send_retries_exhausted', 'send_retries_exhausted'],
  ['send_unconfirmed', 'not_confirmed'],
]);

/**
 * VIL-840 · a billing text Hale gave up on is paged once, in the run that dropped it. The drop
 * commits first and nothing is due again, so a page that did not leave (Slack refused it, the
 * process ended) was never tried again. A dropped row no page was ever claimed for is paged
 * here.
 */
export async function pageDroppedNotices(
  database: Database,
  input: { now: Date; pager: OpsPager },
): Promise<number> {
  const notices = schema.billingNotices;
  const claims = schema.rateLimits;
  const owed = await database
    .select({ id: notices.id, lane: notices.lane, reason: notices.dropReason })
    .from(notices)
    .where(
      and(
        inArray(notices.dropReason, [...PAGE_REASON.keys()]),
        gte(notices.updatedAt, new Date(input.now.getTime() - LOOKBACK_MS)),
        lte(notices.updatedAt, new Date(input.now.getTime() - STALE_CLAIM_MS)),
        sql`not exists (
          select 1 from ${claims}
          where ${claims.route} = ${OPS_PAGE_ROUTE}
          and ${claims.identifier} = ${`${NOTICE_UNSENT_SITE}:`} || ${notices.id}::text
        )`,
      ),
    )
    .orderBy(asc(notices.updatedAt))
    .limit(MAX_PER_RUN);
  let paged = 0;
  for (const { id, lane, reason } of owed) {
    const outcome = await input.pager.page({
      site: NOTICE_UNSENT_SITE,
      ref: id,
      facts: { lane, reason: PAGE_REASON.get(reason as string) as PageReason },
    });
    if (outcome === 'paged') paged += 1;
  }
  return paged;
}
