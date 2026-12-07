import type { Database } from '@hale/db';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';

import type { ParentAddress, ParentCountry } from './types';

export function parentCountryCode(raw: string | null | undefined): ParentCountry | null {
  const code = raw?.trim().toUpperCase();
  if (code === 'US' || code === 'CA') return code;
  return null;
}

/**
 * The family row's own country, region, city, postal code, and street when
 * one is stored. A missing street stays null. It is not invented.
 */
export async function readParentAddress(
  database: Database,
  familyId: string,
): Promise<ParentAddress> {
  const [family] = await database
    .select({
      countryCode: schema.families.countryCode,
      provinceOrState: schema.families.provinceOrState,
      province: schema.families.province,
      city: schema.families.city,
      postalCode: schema.families.postalCode,
      streetAddress: schema.families.streetAddress,
    })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  const region = family?.provinceOrState?.trim() || family?.province?.trim() || null;
  return {
    country: parentCountryCode(family?.countryCode),
    region: region && region.length > 0 ? region : null,
    city: family?.city?.trim() || null,
    postalCode: family?.postalCode?.trim() || null,
    street: family?.streetAddress?.trim() || null,
  };
}
