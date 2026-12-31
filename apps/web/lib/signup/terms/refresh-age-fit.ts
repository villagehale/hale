import { type Database, schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { signupProviderHost } from '../activenet-host';
import { childFor, termsTimeZone } from './ask';
import { holdAfterAgeFit } from './bind';
import { ageFitFromStored } from './evaluate';
import { type SignupTermsRow, loadSignupTerms } from './store';
import type { SignupTermsApproved, SignupTermsShown } from './types';

/**
 * Recompute the stored age fit from the child's current date of birth or stated age,
 * and rewrite `shown.age.fit` and the approval hold when that fit has changed.
 */
export async function refreshSignupAgeFit(
  database: Database,
  input: {
    offerId: string;
    familyId: string;
    childId: string;
    parentUserId: string;
    registrationUrl: string;
    now: Date;
  },
): Promise<SignupTermsRow | null> {
  const termsRead = await loadSignupTerms(database, {
    offerId: input.offerId,
    familyId: input.familyId,
  });
  if (termsRead.status !== 'read' || !termsRead.row.approved) {
    return termsRead.status === 'read' ? termsRead.row : null;
  }
  const [child] = await database
    .select({
      id: schema.children.id,
      dateOfBirth: schema.children.dateOfBirth,
      dobPrecision: schema.children.dobPrecision,
    })
    .from(schema.children)
    .where(and(eq(schema.children.id, input.childId), eq(schema.children.familyId, input.familyId)))
    .limit(1);
  if (!child) return termsRead.row;

  const host = signupProviderHost(new URL(input.registrationUrl).hostname);
  const [user] = await database
    .select({ timezone: schema.users.timezone })
    .from(schema.users)
    .where(eq(schema.users.id, input.parentUserId))
    .limit(1);
  const timeZone = termsTimeZone(host, user?.timezone ?? null);
  const rule = termsRead.row.shown.age.rule;
  // No stored band: there is nothing to recompute against. A missing rule is not a
  // new unknown fit, and it must not turn a yes that bound no age hold into one.
  if (!rule) return termsRead.row;
  const fit = ageFitFromStored(rule, childFor(child), { now: input.now, timeZone });
  const shownFit: SignupTermsShown['age']['fit'] = fit === 'in_band' ? 'in_band' : 'unknown';
  const hold = holdAfterAgeFit(termsRead.row.shown, termsRead.row.approved, fit);
  if (shownFit === termsRead.row.shown.age.fit && hold === termsRead.row.approved.hold) {
    return termsRead.row;
  }
  const shown: SignupTermsShown = {
    ...termsRead.row.shown,
    age: { ...termsRead.row.shown.age, fit: shownFit },
  };
  const approved: SignupTermsApproved = { ...termsRead.row.approved, hold };
  await database
    .update(schema.authorizedSignupTerms)
    .set({ shown, approved })
    .where(
      and(
        eq(schema.authorizedSignupTerms.offerId, input.offerId),
        eq(schema.authorizedSignupTerms.familyId, input.familyId),
      ),
    );
  return { ...termsRead.row, shown, approved };
}
