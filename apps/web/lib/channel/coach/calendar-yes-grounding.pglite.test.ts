import { randomUUID } from 'node:crypto';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { CONNECT_CALENDAR_BY_TEXTING, loadCalendarYesGrounding } from './calendar-yes-grounding';

/**
 * VIL-889 · the rows the yes path reads. A drafted calendar_add and the family's
 * Google Calendar, on the real tables. No model.
 */

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

async function draftedAdd(
  familyId: string,
  actionType = 'calendar_add',
  state: 'drafted_for_approval' | 'autonomous' = 'drafted_for_approval',
) {
  const [event] = await db.database
    .insert(schema.events)
    .values({
      familyId,
      source: 'sms',
      eventType: 'calendar.requested',
      payload: {},
      dedupHash: randomUUID(),
    })
    .returning({ id: schema.events.id });
  if (!event) throw new Error('no event');
  const [action] = await db.database
    .insert(schema.actions)
    .values({
      eventId: event.id,
      familyId,
      actionType,
      payload: { title: 'Library holiday special', startsAt: '2026-12-16T15:30:00.000Z' },
      userVisibleState: state,
    })
    .returning({ id: schema.actions.id });
  if (!action) throw new Error('no action');
  return action.id;
}

describe('loadCalendarYesGrounding', () => {
  it('no calendar and a drafted add: nothing is written, and a calendar can be connected', async () => {
    const { familyId } = await seedFamily(db.database);
    await draftedAdd(familyId);

    await expect(loadCalendarYesGrounding(db.database, familyId)).resolves.toEqual({
      status: 'grounded',
      fact: {
        written: false,
        calendar: 'not_connected',
        connectByTexting: CONNECT_CALENDAR_BY_TEXTING,
      },
    });
  });

  it('a connected calendar still has an unwritten draft, and does not offer a connect', async () => {
    const { familyId, parentUserId } = await seedFamily(db.database);
    await draftedAdd(familyId);
    await db.database.insert(schema.integrations).values({
      familyId,
      userId: parentUserId,
      provider: 'gcal',
      status: 'active',
    });

    await expect(loadCalendarYesGrounding(db.database, familyId)).resolves.toEqual({
      status: 'grounded',
      fact: { written: false, calendar: 'connected' },
    });
  });

  it('a paused calendar is paused, not a missing one', async () => {
    const { familyId, parentUserId } = await seedFamily(db.database);
    await draftedAdd(familyId);
    await db.database.insert(schema.integrations).values({
      familyId,
      userId: parentUserId,
      provider: 'gcal',
      status: 'error',
    });

    await expect(loadCalendarYesGrounding(db.database, familyId)).resolves.toEqual({
      status: 'grounded',
      fact: { written: false, calendar: 'paused' },
    });
  });

  it('no drafted calendar add is none, whether or not a calendar is connected', async () => {
    const unconnected = await seedFamily(db.database);
    const connected = await seedFamily(db.database);
    await draftedAdd(unconnected.familyId, 'send_email');
    await draftedAdd(connected.familyId, 'calendar_add', 'autonomous');
    await db.database.insert(schema.integrations).values({
      familyId: connected.familyId,
      userId: connected.parentUserId,
      provider: 'gcal',
      status: 'active',
    });

    await expect(loadCalendarYesGrounding(db.database, unconnected.familyId)).resolves.toEqual({
      status: 'none',
    });
    await expect(loadCalendarYesGrounding(db.database, connected.familyId)).resolves.toEqual({
      status: 'none',
    });
  });

  it('a revoked calendar is not connected', async () => {
    const { familyId, parentUserId } = await seedFamily(db.database);
    await draftedAdd(familyId);
    await db.database.insert(schema.integrations).values({
      familyId,
      userId: parentUserId,
      provider: 'gcal',
      status: 'revoked',
    });

    const read = await loadCalendarYesGrounding(db.database, familyId);
    expect(read).toEqual({
      status: 'grounded',
      fact: {
        written: false,
        calendar: 'not_connected',
        connectByTexting: CONNECT_CALENDAR_BY_TEXTING,
      },
    });
  });

  it('does not read another family', async () => {
    const holding = await seedFamily(db.database);
    const other = await seedFamily(db.database);
    await draftedAdd(holding.familyId);

    await expect(loadCalendarYesGrounding(db.database, other.familyId)).resolves.toEqual({
      status: 'none',
    });
    expect(
      await db.database
        .select({ id: schema.actions.id })
        .from(schema.actions)
        .where(eq(schema.actions.familyId, other.familyId)),
    ).toEqual([]);
  });
});
