import { type Database, schema } from '@hale/db';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import {
  type FailurePageDeps,
  type OpsPagerOutcome,
  pageOps,
  releaseStandingOpsPage,
} from '~/lib/monitoring/failure-page';

/**
 * Google's unverified app allows 100 users who have granted it. #ops hears once
 * when the distinct active Gmail or Calendar users reach 80, through pageOps.
 * Nothing here is texted to a parent.
 *
 * The production daily cron reads the production database. That count is Prod.
 * A user who granted both Gmail and Calendar is one user. Drive is not a consent
 * connector (VIL-556), so a Drive-only row is not a grant on this cap.
 *
 * Audit (rule #6), the provider-health deviation: no audit_log row. The page is
 * a line-level ops event, and audit_log.family_id is NOT NULL. The standing
 * rate_limits claim is the record.
 */

/** Page once at this many distinct users. The unverified-app cap is 100. */
export const GOOGLE_OAUTH_USER_PAGE_AT = 80;

/**
 * Distinct Hale users with an active Gmail or Calendar grant. Revoked, expired,
 * connecting and error rows are not active grants. A null user id is not a user.
 */
export async function countActiveGoogleUsers(database: Database): Promise<number> {
  const i = schema.integrations;
  const [row] = await database
    .select({ n: sql<number>`count(distinct ${i.userId})::int` })
    .from(i)
    .where(
      and(eq(i.status, 'active'), inArray(i.provider, ['gmail', 'gcal']), isNotNull(i.userId)),
    );
  if (!row) throw new Error('countActiveGoogleUsers: count returned no row');
  return Number(row.n);
}

/**
 * Pages #ops once when `users` reaches {@link GOOGLE_OAUTH_USER_PAGE_AT}. A count
 * below that releases the claim, so a later crossing pages again. A page that did
 * not leave is tried again next run: pageOps releases its own claim.
 */
export async function noteGoogleOauthUsers(
  database: Database,
  users: number,
  deps: FailurePageDeps = {},
): Promise<OpsPagerOutcome | 'below'> {
  if (!Number.isSafeInteger(users) || users < GOOGLE_OAUTH_USER_PAGE_AT) {
    await releaseStandingOpsPage(database, 'google_oauth_users');
    return 'below';
  }
  return pageOps(database, { site: 'google_oauth_users', facts: {}, count: users }, deps);
}
