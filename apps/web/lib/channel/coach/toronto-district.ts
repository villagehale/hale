import { type Database, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { lookupTorontoDistrict, torontoDistrictName } from '~/lib/registration/fsa-municipalities';

/**
 * The registration district the family's postal area names, for a coach turn.
 *
 * Present only when the area is a Toronto FSA. `district` is the name the city
 * page uses, so a turn that already has both mornings does not ask which part.
 * `ambiguous` means the area spans two mornings and neither one is theirs.
 */
export type CoachRegistrationDistrict = { district: string } | { ambiguous: true };

export function coachRegistrationDistrict(
  areaCoarse: string | null,
): CoachRegistrationDistrict | null {
  if (areaCoarse === null) return null;
  const looked = lookupTorontoDistrict(areaCoarse);
  if (looked.status === 'ambiguous') return { ambiguous: true };
  if (looked.status !== 'resolved') return null;
  const district = torontoDistrictName(looked.district);
  return district === null ? null : { district };
}

export async function loadCoachRegistrationDistrict(
  database: Database,
  familyId: string,
): Promise<CoachRegistrationDistrict | null> {
  const [row] = await database
    .select({ areaCoarse: schema.families.areaCoarse })
    .from(schema.families)
    .where(eq(schema.families.id, familyId));
  return coachRegistrationDistrict(row?.areaCoarse ?? null);
}
