import { randomUUID } from 'node:crypto';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import {
  COMMON_TIME_CALENDAR_ASK,
  COMMON_TIME_CALENDAR_DECLINED,
  COMMON_TIME_CALENDAR_WRITTEN,
  askCommonTimeCalendar,
  considerCommonTimeCalendarReply,
} from './common-time-calendar-ok';
import { linqChatAuditKey } from './family-audit';
import { type GroupPlan, createFamilyEventsCopyStore } from './group-plan-invites';

const KEY = Buffer.alloc(32, 7).toString('base64');
const CHAT = 'chat-common-time-calendar';
const ZONE = 'America/Toronto';

const ENDS = new Date('2026-11-08T16:00:00.000Z');
const PLAN: GroupPlan = {
  groupPlanId: randomUUID(),
  chatId: CHAT,
  title: 'Park playdate',
  startsAt: new Date('2026-11-08T15:00:00.000Z'),
  endsAt: ENDS,
  location: 'east end',
  cancelled: false,
};

let db: TestDb;

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv('LINQ_GROUP_CALENDAR_PRIVATE_OK_ENABLED', 'true');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  process.env.APP_ENCRYPTION_KEY = KEY;
  await db.exec('truncate table family_events, audit_log, family_members, users, families cascade');
});

async function seedFamily() {
  const [family] = await db.database
    .insert(schema.families)
    .values({ displayName: 'Priya', provinceOrState: 'ON' })
    .returning({ id: schema.families.id });
  const familyId = family?.id as string;
  const [user] = await db.database
    .insert(schema.users)
    .values({
      externalAuthId: 'imessage:priya-+14375550101',
      name: 'Priya',
      timezone: ZONE,
    })
    .returning({ id: schema.users.id });
  const userId = user?.id as string;
  await db.database
    .insert(schema.familyMembers)
    .values({ familyId, userId, role: 'primary_parent' });
  return { familyId, userId };
}

async function seedAsk(familyId: string) {
  const spokenStart = 'Sun, Nov 8 10:00 AM';
  await db.database.insert(schema.auditLog).values({
    familyId,
    actor: 'system',
    actionTaken: COMMON_TIME_CALENDAR_ASK,
    targetTable: 'audit_log',
    targetId: PLAN.groupPlanId,
    after: {
      ...linqChatAuditKey(CHAT),
      planId: PLAN.groupPlanId,
      slot: PLAN.startsAt.toISOString(),
      endsAt: ENDS.toISOString(),
      title: PLAN.title,
      location: PLAN.location,
      displayName: 'Priya',
      householdLabel: 'Priya',
      spokenStart,
    },
  });
}

async function events(familyId: string) {
  return db.database
    .select({ title: schema.familyEvents.title, familyId: schema.familyEvents.familyId })
    .from(schema.familyEvents)
    .where(eq(schema.familyEvents.familyId, familyId));
}

async function actions(familyId: string) {
  return db.database
    .select({ actionTaken: schema.auditLog.actionTaken })
    .from(schema.auditLog)
    .where(eq(schema.auditLog.familyId, familyId));
}

describe('a common-time plan waits for a private OK', () => {
  it('asks in 1:1 and writes no calendar copy', async () => {
    const { familyId } = await seedFamily();
    const sent: string[] = [];
    const result = await askCommonTimeCalendar(
      db.database,
      {
        chatId: CHAT,
        plan: PLAN,
        familyId,
        displayName: 'Priya',
        householdLabel: 'Priya',
      },
      {
        now: new Date('2026-11-01T15:00:00.000Z'),
        composer: { compose: async () => ({ line: 'Want this on your calendar?' }) },
        send: async (line) => {
          sent.push(line.body);
          return 'sent';
        },
      },
    );
    expect(result).toBe('asked');
    expect(sent).toEqual(['Want this on your calendar?']);
    expect(await events(familyId)).toEqual([]);
    expect(await actions(familyId)).toEqual([{ actionTaken: COMMON_TIME_CALENDAR_ASK }]);
  });

  it('a high-confidence OK writes only that family calendar and confirms in private', async () => {
    const { familyId, userId } = await seedFamily();
    await seedAsk(familyId);
    const sent: string[] = [];
    const reply = await considerCommonTimeCalendarReply(db.database, {
      familyId,
      userId,
      senderName: 'Priya',
      chatId: 'chat-1-1',
      text: 'yes put it on ours',
      now: new Date('2026-11-01T16:00:00.000Z'),
      reader: { read: async () => ({ decision: 'ok', confidence: 'high' }) },
      composer: { compose: async () => ({ line: 'On your calendar.' }) },
      copies: createFamilyEventsCopyStore(db.database),
      send: async (line) => {
        sent.push(line.body);
        return 'sent';
      },
    });
    expect(reply).toEqual({
      handled: true,
      outcome: 'common_time_calendar_written',
      count: 'intake',
    });
    expect(await events(familyId)).toEqual([{ title: 'Park playdate', familyId }]);
    expect(sent).toEqual(['On your calendar.']);
    expect((await actions(familyId)).map((row) => row.actionTaken)).toContain(
      COMMON_TIME_CALENDAR_WRITTEN,
    );
  });

  it('a decline writes nothing and leaves the turn for the coach', async () => {
    const { familyId, userId } = await seedFamily();
    await seedAsk(familyId);
    const reply = await considerCommonTimeCalendarReply(db.database, {
      familyId,
      userId,
      senderName: 'Priya',
      chatId: 'chat-1-1',
      text: 'no thanks',
      now: new Date('2026-11-01T16:00:00.000Z'),
      reader: { read: async () => ({ decision: 'decline', confidence: 'high' }) },
      composer: { compose: async () => ({ line: 'should not send' }) },
      copies: createFamilyEventsCopyStore(db.database),
      send: async () => 'sent',
    });
    expect(reply).toEqual({ handled: false });
    expect(await events(familyId)).toEqual([]);
    expect((await actions(familyId)).map((row) => row.actionTaken)).toContain(
      COMMON_TIME_CALENDAR_DECLINED,
    );
  });

  it('with the flag off, an open ask is not consumed and nothing is written', async () => {
    vi.stubEnv('LINQ_GROUP_CALENDAR_PRIVATE_OK_ENABLED', '');
    const { familyId, userId } = await seedFamily();
    await seedAsk(familyId);
    const read = vi.fn();
    const reply = await considerCommonTimeCalendarReply(db.database, {
      familyId,
      userId,
      senderName: 'Priya',
      chatId: 'chat-1-1',
      text: 'yes',
      now: new Date('2026-11-01T16:00:00.000Z'),
      reader: { read },
      copies: createFamilyEventsCopyStore(db.database),
      send: async () => 'sent',
    });
    expect(reply).toEqual({ handled: false });
    expect(read).not.toHaveBeenCalled();
    expect(await events(familyId)).toEqual([]);
  });
});
