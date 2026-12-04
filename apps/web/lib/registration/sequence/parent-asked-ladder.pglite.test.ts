import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { F14_ENABLED_ENV } from '~/lib/channel/f14';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { recordCityReading } from '../city/store.js';
import type { VerifiedRegistrationReading } from '../live-reading.js';
import { statesUnpublishedMidnight } from '../spoken-time.js';
import type { EveningComposeInput } from './evening-compose.js';
import type { HeadsUpComposeInput } from './heads-up-compose.js';
import type { MorningComposeInput } from './morning-compose.js';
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
  await db.exec(
    'truncate table families, users, registration_windows, city_registration_readings cascade',
  );
});

async function seedWindow(district: string, openAt: Date = OPEN): Promise<string> {
  const [row] = await db.database
    .insert(schema.registrationWindows)
    .values({
      municipality: 'toronto',
      programDomain: 'rec_program',
      cycleLabel: 'Winter 2027',
      district,
      openAt,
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
    expect(transport.bodies()).toEqual(['Registration opens in the morning.', PAGE]);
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
    expect(transport.bodies()).toEqual(['Registration opens in the morning.', PAGE]);
  });
});

const PLACE = {
  city: 'Toronto',
  provinceOrState: 'Ontario',
  country: 'Canada',
  district: 'toronto_east_york' as const,
};
/** Dec 4 2026, midnight Toronto — a date-only instant, and the wrong day. */
const STORED_MIDNIGHT = new Date('2026-12-04T05:00:00.000Z');
/** Dec 3 2026, 7 p.m. Toronto: the battle plan for an opening whose local day is Dec 4. */
const DEC3_EVENING = new Date('2026-12-04T00:00:00.000Z');
/** Dec 7 2026, 7 p.m. Toronto: the battle plan for a Dec 8 opening. */
const DEC7_EVENING = new Date('2026-12-08T00:00:00.000Z');

function torontoReading(
  day: string,
  time: string | null,
  quote: string,
): VerifiedRegistrationReading {
  return {
    sourceUrl: PAGE,
    checkedAt: new Date('2026-12-03T15:00:00.000Z'),
    reader: 'ai',
    status: 'verified',
    timeZone: TZ,
    dates: [{ kind: 'general_open', date: day, time, evidence: [quote] }],
    partialDates: [],
  };
}

async function remember(reading: VerifiedRegistrationReading): Promise<void> {
  await recordCityReading(
    db.database,
    PLACE,
    'Winter 2027',
    { status: 'verified', municipality: 'Toronto', sourceUrl: PAGE, reading },
    reading.checkedAt,
  );
}

function capturingPorts(): {
  deps: SequenceRunDeps;
  transport: FakeTransport;
  headsUp: HeadsUpComposeInput[];
  evening: EveningComposeInput[];
} {
  const transport = new FakeTransport();
  const headsUp: HeadsUpComposeInput[] = [];
  const evening: EveningComposeInput[] = [];
  const base = ports();
  return {
    transport,
    headsUp,
    evening,
    deps: {
      ...base.deps,
      transport,
      composeHeadsUp: async (_client, facts) => {
        headsUp.push(facts);
        const clock = facts.opensAt === null ? '' : ` at ${facts.opensAt}`;
        return `Registration opens ${facts.opensOn}${clock}.`;
      },
      composeEvening: async (_client, facts) => {
        evening.push(facts);
        const clock = facts.opensAt === null ? '' : ` at ${facts.opensAt}`;
        return `Registration opens ${facts.opensOn}${clock}.`;
      },
    },
  };
}

describe('a parent-asked watch speaks the page, not a stored midnight', () => {
  it('says Tue Dec 8 at 7 a.m. for Toronto and East York, and does not text that on Dec 3', async () => {
    const windowId = await seedWindow('toronto_east_york', STORED_MIDNIGHT);
    await seedSequence(windowId, true);
    await remember(
      torontoReading(
        '2026-12-08',
        '07:00',
        'Tuesday, December 8, 7 a.m. for Toronto and East York',
      ),
    );
    const captured = capturingPorts();

    const early = await runRegistrationSequenceCron(db.database, captured.deps, DEC3_EVENING);
    expect(early.failed).toBe(0);
    expect(captured.evening).toEqual([]);
    expect(captured.headsUp).toHaveLength(1);
    expect(captured.headsUp[0]?.opensOn).toContain('Tuesday');
    expect(captured.headsUp[0]?.opensOn).toContain('December 8');
    expect(captured.headsUp[0]?.opensAt).toBe('7 a.m.');
    expect(statesUnpublishedMidnight(captured.transport.bodies().join('\n'))).toBe(false);

    const nightBefore = await runRegistrationSequenceCron(db.database, captured.deps, DEC7_EVENING);
    expect(nightBefore.sent).toBe(1);
    expect(nightBefore.failed).toBe(0);
    expect(captured.evening).toHaveLength(1);
    expect(captured.evening[0]?.opensOn).toContain('Tuesday');
    expect(captured.evening[0]?.opensOn).toContain('December 8');
    expect(captured.evening[0]?.opensAt).toBe('7 a.m.');
    const said = captured.transport.bodies().join('\n');
    expect(said).toContain('Tuesday, December 8, 2026');
    expect(said).toContain('7 a.m.');
    expect(statesUnpublishedMidnight(said)).toBe(false);
    expect(said).not.toContain('December 4');
  });

  it('says the date only when the page printed no time, and never midnight', async () => {
    const windowId = await seedWindow('toronto_east_york', STORED_MIDNIGHT);
    await seedSequence(windowId, true);
    await remember(
      torontoReading('2026-12-16', null, 'Wednesday, December 16 for Toronto and East York'),
    );
    const captured = capturingPorts();
    const nightBefore = new Date('2026-12-16T00:00:00.000Z');

    const result = await runRegistrationSequenceCron(db.database, captured.deps, nightBefore);
    expect(result.sent).toBe(1);
    expect(result.failed).toBe(0);
    expect(captured.evening).toHaveLength(1);
    expect(captured.evening[0]?.opensAt).toBeNull();
    expect(captured.evening[0]?.opensOn).toContain('December 16');
    const said = captured.transport.bodies().join('\n');
    expect(statesUnpublishedMidnight(said)).toBe(false);
    expect(said).not.toMatch(/12:00/);
    expect(said).toContain('December 16');

    const nightOf = new Date('2026-12-16T04:45:00.000Z');
    const go = await runRegistrationSequenceCron(db.database, captured.deps, nightOf);
    expect(go.sent).toBe(0);
    expect(statesUnpublishedMidnight(captured.transport.bodies().join('\n'))).toBe(false);
  });
});

/** Tue Dec 8 2026, midnight Toronto — a date and no clock. */
const DEC8_MIDNIGHT = new Date('2026-12-08T05:00:00.000Z');
/** 23:45 the night before: fifteen minutes before that midnight. */
const DEC7_2345 = new Date('2026-12-08T04:45:00.000Z');
/** 07:30 Toronto, still inside quiet hours (21:00–08:00). */
const DEC8_0730 = new Date('2026-12-08T12:30:00.000Z');
/** 08:00 Toronto, the first minute quiet hours have ended. */
const DEC8_0800 = new Date('2026-12-08T13:00:00.000Z');
/** 08:05 Toronto, the next tick of the same morning. */
const DEC8_0805 = new Date('2026-12-08T13:05:00.000Z');

function morningPorts(): {
  deps: SequenceRunDeps;
  transport: FakeTransport;
  morning: MorningComposeInput[];
} {
  const base = ports();
  const morning: MorningComposeInput[] = [];
  return {
    transport: base.transport,
    morning,
    deps: {
      ...base.deps,
      transport: base.transport,
      composeMorning: async (_client, facts) => {
        morning.push(facts);
        return `Registration opens today.\n${facts.link}`;
      },
    },
  };
}

describe('a date-only registration window still gets its go reminder', () => {
  it('texts the go reminder on the morning of a date-only Dec 8', async () => {
    const windowId = await seedWindow('toronto_east_york', DEC8_MIDNIGHT);
    await seedSequence(windowId, true);
    const captured = morningPorts();

    const result = await runRegistrationSequenceCron(db.database, captured.deps, DEC8_0800);

    expect(result.failed).toBe(0);
    expect(result.sent).toBe(1);
    expect(captured.morning).toHaveLength(1);
    expect(captured.morning[0]?.had).toBeNull();
    expect(captured.transport.bodies()).toEqual(['Registration opens today.', PAGE]);
    expect(statesUnpublishedMidnight(captured.transport.bodies().join('\n'))).toBe(false);
    const rows = await db.database
      .select({ dedupeKey: schema.channelMessages.dedupeKey })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, familyId));
    expect(rows.map((row) => row.dedupeKey)).toEqual([
      `registration_sequence:${familyId}:${windowId}:go:${parentUserId}`,
    ]);
  });

  it('does not text that go reminder at midnight or at 23:45 the night before', async () => {
    const windowId = await seedWindow('toronto_east_york', DEC8_MIDNIGHT);
    await seedSequence(windowId, true);
    const captured = morningPorts();

    const night = await runRegistrationSequenceCron(db.database, captured.deps, DEC7_2345);
    const midnight = await runRegistrationSequenceCron(db.database, captured.deps, DEC8_MIDNIGHT);

    expect(night.failed).toBe(0);
    expect(midnight.failed).toBe(0);
    expect(night.sent).toBe(0);
    expect(midnight.sent).toBe(0);
    expect(captured.morning).toEqual([]);
    expect(captured.transport.bodies()).toEqual([]);
    const rows = await db.database
      .select({ dedupeKey: schema.channelMessages.dedupeKey })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, familyId));
    expect(rows.some((row) => row.dedupeKey?.includes(':go:'))).toBe(false);
  });

  it('does not send the date-only go reminder twice', async () => {
    const windowId = await seedWindow('toronto_east_york', DEC8_MIDNIGHT);
    await seedSequence(windowId, true);
    const captured = morningPorts();

    const first = await runRegistrationSequenceCron(db.database, captured.deps, DEC8_0800);
    const second = await runRegistrationSequenceCron(db.database, captured.deps, DEC8_0805);

    expect(first.sent).toBe(1);
    expect(second.sent).toBe(0);
    expect(second.deduped).toBe(1);
    expect(captured.transport.bodies()).toEqual(['Registration opens today.', PAGE]);
    const rows = await db.database
      .select({ dedupeKey: schema.channelMessages.dedupeKey })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, familyId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.dedupeKey).toBe(
      `registration_sequence:${familyId}:${windowId}:go:${parentUserId}`,
    );
  });

  it('holds the date-only go through quiet hours and sends once they end', async () => {
    const windowId = await seedWindow('toronto_east_york', DEC8_MIDNIGHT);
    await seedSequence(windowId, true);
    const captured = morningPorts();

    const early = await runRegistrationSequenceCron(db.database, captured.deps, DEC8_0730);
    expect(early.sent).toBe(0);
    expect(early.failed).toBe(0);
    expect(captured.morning).toEqual([]);

    const morning = await runRegistrationSequenceCron(db.database, captured.deps, DEC8_0800);
    expect(morning.sent).toBe(1);
    expect(morning.failed).toBe(0);
    expect(captured.morning).toHaveLength(1);
    expect(captured.transport.bodies()).toEqual(['Registration opens today.', PAGE]);
  });

  it('still texts a printed 7:00 open fifteen minutes before, including when the page supplies that clock', async () => {
    const windowId = await seedWindow('toronto_east_york', DEC8_MIDNIGHT);
    await seedSequence(windowId, true);
    await remember(
      torontoReading(
        '2026-12-08',
        '07:00',
        'Tuesday, December 8, 7 a.m. for Toronto and East York',
      ),
    );
    const captured = morningPorts();

    const beforeOpen = await runRegistrationSequenceCron(db.database, captured.deps, NOW);
    expect(beforeOpen.failed).toBe(0);
    expect(beforeOpen.sent).toBe(1);
    expect(captured.morning[0]?.had).toBe('7 a.m.');
    expect(statesUnpublishedMidnight(captured.transport.bodies().join('\n'))).toBe(false);

    const afterOpen = await runRegistrationSequenceCron(db.database, captured.deps, DEC8_0800);
    expect(afterOpen.sent).toBe(0);
    expect(captured.transport.bodies()).toEqual(['Registration opens today.', PAGE]);
  });
});
