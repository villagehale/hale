import { type Municipality, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { F14_ENABLED_ENV } from '~/lib/channel/f14';
import { loadReconcileView } from '~/lib/channel/reconcile/view';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { readOwnCity } from './city/place';
import { recordCityReading } from './city/store';
import type { VerifiedRegistrationReading } from './live-reading';
import { rememberLiveWindows, windowsFromReading } from './live-window';

const NOW = new Date('2026-12-03T15:00:00.000Z');
const PAGE = 'https://www.toronto.ca/explore-enjoy/recreation/registration/';

function torontoReading(): VerifiedRegistrationReading {
  return {
    sourceUrl: PAGE,
    checkedAt: NOW,
    reader: 'ai',
    status: 'verified',
    timeZone: 'America/Toronto',
    partialDates: [],
    dates: [
      {
        kind: 'general_open',
        date: '2026-12-08',
        time: '07:00',
        evidence: ['Tuesday, December 8, 7 a.m. for Toronto and East York'],
      },
      {
        kind: 'general_open',
        date: '2026-12-08',
        time: '07:00',
        evidence: ['Tuesday, December 8, 7 a.m. for Etobicoke York'],
      },
      {
        kind: 'general_open',
        date: '2026-12-09',
        time: '07:00',
        evidence: ['Wednesday, December 9, 7 a.m. for North York'],
      },
      {
        kind: 'general_open',
        date: '2026-12-09',
        time: '07:00',
        evidence: ['Wednesday, December 9, 7 a.m. for Scarborough'],
      },
    ],
  };
}

describe('a live reading is last-known state a watch can mint from', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  }, 120_000);

  afterAll(async () => {
    await db.close();
  });

  it('upserts the page dates and does not need a catalog seed', async () => {
    const drafts = windowsFromReading({ city: 'Milton' }, 'Winter 2027', {
      sourceUrl: 'https://www.milton.ca/en/parks-recreation/registration.aspx',
      checkedAt: NOW,
      reader: 'ai',
      status: 'verified',
      timeZone: 'America/Toronto',
      partialDates: [],
      dates: [
        {
          kind: 'resident_open',
          date: '2026-12-01',
          time: null,
          evidence: ['December 1 for Milton residents'],
        },
        {
          kind: 'general_open',
          date: '2026-12-03',
          time: '07:00',
          evidence: ['December 3 at 7 a.m. for non-residents'],
        },
      ],
    });
    expect(await rememberLiveWindows(db.database, drafts)).toBe(1);
    expect(await rememberLiveWindows(db.database, drafts)).toBe(1);
    const rows = await db.database
      .select({
        openAt: schema.registrationWindows.openAt,
        residentOpenAt: schema.registrationWindows.residentOpenAt,
      })
      .from(schema.registrationWindows)
      .where(eq(schema.registrationWindows.municipality, 'milton' as Municipality));
    expect(rows).toEqual([
      {
        residentOpenAt: new Date('2026-12-01T05:00:00.000Z'),
        openAt: new Date('2026-12-03T12:00:00.000Z'),
      },
    ]);
  });

  it('mints a Toronto watch from the stored reading when the catalog has no winter row', async () => {
    vi.stubEnv(F14_ENABLED_ENV, 'true');
    const [family] = await db.database
      .insert(schema.families)
      .values({
        displayName: 'Christie household',
        countryCode: 'CA',
        country: 'Canada',
        city: 'Toronto',
        postalCode: 'M6G 1A1',
        areaCoarse: 'M6G',
      })
      .returning({ id: schema.families.id });
    if (!family) throw new Error('family not inserted');
    const own = await readOwnCity(db.database, family.id);
    expect(own.status).toBe('known');
    if (own.status !== 'known') return;
    expect(own.place.district).toBe('toronto_east_york');
    await recordCityReading(
      db.database,
      own.place,
      'Winter 2027',
      { status: 'verified', municipality: 'Toronto', sourceUrl: PAGE, reading: torontoReading() },
      NOW,
    );
    const view = await loadReconcileView(db.database, { familyId: family.id, now: NOW });
    expect(view.mintableWindow).toEqual({
      town: 'Toronto',
      opensForFamilyAt: new Date('2026-12-08T12:00:00.000Z'),
    });
    vi.unstubAllEnvs();
  });
});
