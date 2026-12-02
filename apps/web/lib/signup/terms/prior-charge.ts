import { type Database, schema } from '@hale/db';
import { and, eq, exists, notExists, or, sql } from 'drizzle-orm';
import { browserUseSignupHardeningEnabled } from '../browser-use/flag';
import { priorChargeUnknown } from './store';

/**
 * VIL-825 · an earlier plan on this class for this child was handed back with a run's id on it,
 * with a payment row of a run whose id never came back, or by a sweep that had resumed it, and
 * no `plan_finished` row: its sweep died between the two writes, and nothing says what that
 * run did.
 * {@link priorChargeUnknown} counts this for a payment or a review; hardened, the first run
 * works in an account that may hold a saved card, so it counts too.
 */
async function priorRunUnfinished(
  database: Database,
  input: { familyId: string; childId: string; activityKey: string },
): Promise<boolean> {
  const offers = schema.authorizedSignupOffers;
  const audit = schema.auditLog;
  const stepOf = (step: string) =>
    database
      .select({ id: audit.id })
      .from(audit)
      .where(
        and(
          eq(audit.familyId, input.familyId),
          eq(audit.actionTaken, 'authorized_signup_step'),
          sql`${audit.targetId} = ${offers.id}::text`,
          sql`${audit.after}->>'step' = ${step}`,
        ),
      );
  const [row] = await database
    .select({ id: offers.id })
    .from(offers)
    .where(
      and(
        eq(offers.familyId, input.familyId),
        eq(offers.childId, input.childId),
        eq(offers.activityKey, input.activityKey),
        eq(offers.status, 'handed_back'),
        or(
          sql`(${offers.planResume}->>'runId') is not null`,
          exists(stepOf('plan_payment')),
          exists(stepOf('plan_resumed')),
        ),
        notExists(stepOf('plan_finished')),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Whether an earlier run on this class for this child may have charged. The one reader for
 * the ask, the yes, a pick among the site's options and the sweep, so none of them can miss
 * what another counts: {@link priorChargeUnknown} (VIL-715), and, hardened (VIL-825), a first
 * run that nothing finished.
 */
export async function priorChargeMayExist(
  database: Database,
  input: { familyId: string; childId: string; activityKey: string },
): Promise<boolean> {
  if (await priorChargeUnknown(database, input)) return true;
  return browserUseSignupHardeningEnabled() && priorRunUnfinished(database, input);
}
