import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { readFamilyPlace, readPlaceRow } from './place';

/**
 * readPlaceRow is the production read. A family whose discovery columns are empty
 * still places from country_code / province_or_state when a city is stored.
 */
describe('readPlaceRow falls back to the older location columns', () => {
  let db: TestDb;

  beforeEach(async () => {
    db = await createTestDb();
  }, 30_000);
  afterEach(async () => {
    await db?.close();
  });

  it('places Toronto when city, country_code and province_or_state are set and country is null', async () => {
    const { familyId } = await seedFamily(db.database, 'Probe household');
    await db.database
      .update(schema.families)
      .set({
        city: 'Toronto',
        country: null,
        province: null,
        countryCode: 'CA',
        provinceOrState: 'ON',
      })
      .where(eq(schema.families.id, familyId));

    expect(await readPlaceRow(db.database, familyId)).toMatchObject({
      country: 'CA',
      province: 'ON',
      city: 'Toronto',
    });
    expect(await readFamilyPlace(db.database, familyId)).toEqual({
      status: 'known',
      city: 'Toronto',
      country: 'Canada',
    });
  });

  it('does not treat a bare default country_code CA with no city as a place', async () => {
    const { familyId } = await seedFamily(db.database, 'Unplaced household');
    await db.database
      .update(schema.families)
      .set({
        city: null,
        postalCode: null,
        areaCoarse: null,
        country: null,
        province: null,
        countryCode: 'CA',
        provinceOrState: 'ON',
      })
      .where(eq(schema.families.id, familyId));

    expect(await readPlaceRow(db.database, familyId)).toMatchObject({
      country: null,
      province: null,
      city: null,
    });
    expect(await readFamilyPlace(db.database, familyId)).toEqual({
      status: 'unknown',
      reason: 'no_country',
    });
  });
});
