import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { type LoadedFamilyContext, loadFamilySnapshot } from './snapshot';

let db: TestDb;
let familyId: string;
let parentUserId: string;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec('truncate table families, users cascade');
  const family = await seedFamily(db.database);
  familyId = family.familyId;
  parentUserId = family.parentUserId;
  await db.database
    .update(schema.users)
    .set({ timezone: 'America/Toronto' })
    .where(eq(schema.users.id, parentUserId));
});

const NOW = new Date('2026-12-22T13:23:00.000Z');

function context(): LoadedFamilyContext {
  return {
    timeZone: 'America/Toronto',
    household: { areaCoarse: null, childAgesYears: [4] },
    calendar: [],
    calendarOmitted: 0,
    freeWindows: [],
    deadlines: [],
    watches: [],
    declines: [],
    teenInHousehold: false,
  };
}

async function outbound(
  status: 'delivered' | 'sent' | 'queued' | 'suppressed_quiet_hours' | 'suppressed_pref',
  createdAt: Date,
  errorCode: string | null = null,
) {
  await db.database.insert(schema.channelMessages).values({
    familyId,
    parentUserId,
    channel: 'sms',
    direction: 'out',
    category: 'email_alert',
    templateKey: 'connector:email_alert',
    status,
    errorCode,
    createdAt,
  });
}

describe('loadFamilySnapshot unanswered streak', () => {
  it('counts only texts that actually went out', async () => {
    await outbound('delivered', new Date('2026-12-20T15:00:00.000Z'));
    await outbound('suppressed_quiet_hours', new Date('2026-12-22T07:29:00.000Z'));
    await outbound('suppressed_pref', new Date('2026-12-22T08:00:00.000Z'), 'occasion_reserved');
    await outbound('queued', new Date('2026-12-22T12:00:00.000Z'));

    const loaded = await loadFamilySnapshot(db.database, {
      familyId,
      context: context(),
      candidates: [],
      candidateParents: [parentUserId],
      priorDecisions: [],
      mode: 'live',
      now: NOW,
    });

    expect(loaded.snapshot.recentSends).toHaveLength(2);
    expect(loaded.snapshot.unansweredStreak).toBe(2);
  });
});
