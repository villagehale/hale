import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { F14_ENABLED_ENV } from '~/lib/channel/f14';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import {
  type SequenceRunDeps,
  defaultSequenceRunDeps,
  runRegistrationSequenceCron,
} from './run.js';

/**
 * VIL-917 · a parent who asked to be reminded gets the go-leg text with the
 * portal link. The unsolicited ladder stays dark when F14 is off, and a
 * parent-asked-only run does not send a watch the parent did not ask for.
 */

const TZ = 'America/Toronto';
/** Dec 8 2026, 7:00 a.m. Toronto. */
const OPEN = new Date('2026-12-08T12:00:00.000Z');
/** Inside the fifteen minutes before that morning. */
const NOW = new Date('2026-12-08T11:50:00.000Z');
const PAGE = 'https://www.toronto.ca/explore-enjoy/recreation/registration/';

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
  const seeded = await seedFamily(db.database, 'Christie household');
  familyId = seeded.familyId;
  parentUserId = seeded.parentUserId;
  await db.database
    .update(schema.users)
    .set({ timezone: TZ })
    .where(eq(schema.users.id, parentUserId));
  await db.database
    .update(schema.families)
    .set({ areaCoarse: 'M6G' })
    .where(eq(schema.families.id, familyId));
  await db.database.insert(schema.children).values({
    familyId,
    name: 'Ada',
    dateOfBirth: '2023-04-01',
    dobPrecision: 'exact',
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await db.exec('truncate table families, users, registration_windows cascade');
});

async function seedWindow(district: string): Promise<string> {
  const [row] = await db.database
    .insert(schema.registrationWindows)
    .values({
      municipality: 'toronto',
      programDomain: 'rec_program',
      cycleLabel: 'Winter 2027',
      district,
      openAt: OPEN,
      sourceUrl: PAGE,
      verifiedAt: new Date('2026-12-03T15:00:00.000Z'),
    })
    .returning({ id: schema.registrationWindows.id });
  return row?.id as string;
}

async function seedAction(parentAsked: boolean): Promise<string> {
  const [event] = await db.database
    .insert(schema.events)
    .values({
      familyId,
      source: 'sms',
      eventType: 'registration_reminder',
      dedupHash: `parent-asked-${Math.random()}`,
    })
    .returning({ id: schema.events.id });
  const [action] = await db.database
    .insert(schema.actions)
    .values({
      eventId: event?.id as string,
      familyId,
      actionType: 'registration_reminder',
      payload: parentAsked ? { parentAsked: true } : {},
      userVisibleState: 'autonomous',
      reviewerVerdict: 'approved',
      executedAt: new Date('2026-12-03T15:00:00.000Z'),
    })
    .returning({ id: schema.actions.id });
  return action?.id as string;
}

async function seedSequence(windowId: string, parentAsked: boolean): Promise<void> {
  await db.database.insert(schema.registrationSequences).values({
    familyId,
    windowId,
    parentUserId,
    actionId: await seedAction(parentAsked),
  });
}

function ports(): { deps: SequenceRunDeps; transport: FakeTransport } {
  const transport = new FakeTransport();
  const deps: SequenceRunDeps = {
    ...defaultSequenceRunDeps(),
    transport,
    loadRecipients: async () => [{ parentUserId, timeZone: TZ, role: 'primary_parent' }],
    buildGate: () => ({
      channelEnrolled: async () => true,
      watchConsentGranted: async () => true,
      countProactiveSends: async () => 0,
      proactiveSentSince: async () => false,
      parentTimeZone: async () => TZ,
    }),
    resolveSendablePhone: async () => '+14375550100',
    client: {
      messages: {
        create: async () => {
          throw new Error('compose is injected');
        },
      },
    } as unknown as AgentClient,
    loadLanguage: async () => 'en',
    composeMorning: async (_client, facts) => `Registration opens in the morning.\n${facts.link}`,
    composeHeadsUp: async () => {
      throw new Error('unexpected heads-up');
    },
    composeEvening: async () => {
      throw new Error('unexpected evening');
    },
    writeNote: async () => {
      throw new Error('unexpected note');
    },
  };
  return { deps, transport };
}

describe('a parent-asked registration watch', () => {
  it('texts the portal link on the opening morning while F14 is off, and skips a watch they did not ask for', async () => {
    const asked = await seedWindow('toronto_east_york');
    const unasked = await seedWindow('north_york');
    await seedSequence(asked, true);
    await seedSequence(unasked, false);
    const { deps, transport } = ports();

    const result = await runRegistrationSequenceCron(db.database, deps, NOW);

    expect(result.sent).toBe(1);
    expect(result.evaluated).toBe(1);
    expect(result.failed).toBe(0);
    expect(transport.bodies()).toEqual([`Registration opens in the morning.\n${PAGE}`]);
    expect(transport.bodies()[0]).not.toMatch(/\.ics|\/api\/ics/i);
    const rows = await db.database
      .select({ dedupeKey: schema.channelMessages.dedupeKey })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, familyId));
    expect(rows.map((row) => row.dedupeKey)).toEqual([
      `registration_sequence:${familyId}:${asked}:go:${parentUserId}`,
    ]);
    expect(rows.some((row) => row.dedupeKey?.includes(unasked))).toBe(false);
  });

  it('a parent-asked-only run still sends when F14 is on, and still skips the other watch', async () => {
    vi.stubEnv(F14_ENABLED_ENV, 'true');
    const asked = await seedWindow('toronto_east_york');
    const unasked = await seedWindow('north_york');
    await seedSequence(asked, true);
    await seedSequence(unasked, false);
    const { deps, transport } = ports();

    const result = await runRegistrationSequenceCron(db.database, deps, NOW, {
      parentAskedOnly: true,
    });

    expect(result.sent).toBe(1);
    expect(result.evaluated).toBe(1);
    expect(transport.bodies()).toEqual([`Registration opens in the morning.\n${PAGE}`]);
  });
});
