import type { AgentClient } from '@hale/agent';
import { type Municipality, type ProgramDomain, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { registrationAlreadyInHandler } from '~/lib/channel/router/handlers';
import type { HandlerContext } from '~/lib/channel/router/route';
import { defaultReminderRunDeps, runReminderCron } from '~/lib/loop/reminders/run';
import { reminderFireAt } from '~/lib/loop/reminders/schedule';
import { dayKeyIn, zonedLocalInstant } from '~/lib/plan/spine';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import type { AlreadyInReader, AlreadyInReading } from './already-in';
import type { CityPlace } from './city/place';
import { recordCityReading } from './city/store';
import { lookupTorontoDistrict } from './fsa-municipalities';
import {
  type LiveRegistrationReading,
  type VerifiedRegistrationReading,
  normalizeExtractedRegistration,
  registrationAnchor,
} from './live-reading';
import { rememberLiveWindows, windowsFromReading } from './live-window';
import { matchRegistrationWindows } from './match-registration-windows';
import type { EveningComposeInput } from './sequence/evening-compose';
import { eveningRefusals } from './sequence/evening-compose';
import type { HeadsUpComposeInput } from './sequence/heads-up-compose';
import type { MorningComposeInput } from './sequence/morning-compose';
import { morningRefusals } from './sequence/morning-compose';
import {
  type SequenceRunDeps,
  defaultSequenceRunDeps,
  runRegistrationSequenceCron,
} from './sequence/run';
import { dueLeg } from './sequence/schedule';
import { spokenOpeningClock, statesUnpublishedMidnight } from './spoken-time';
import type { ExtractedWindow } from './verify-window';

/**
 * One cached regression suite for the registration date and time fixes
 * (#1581, #1586, #1587, #1588, #1589, #1590, #1617, #1622).
 *
 * Every case calls the production functions. The page is a recorded fixture
 * passed through `normalizeExtractedRegistration`. Composers are injected, the
 * model client throws, and a page fetch throws. Nothing here calls a model or
 * the network.
 *
 * Assertions are on instants, calendar days, handed clocks, and whether a send
 * happens. A probe draft that says "12:00 a.m." is an input to the refusal
 * gate, not a sentence Hale is expected to send.
 */

const TORONTO = 'America/Toronto';
const VANCOUVER = 'America/Vancouver';
const CYCLE = 'Winter 2027';
const PAGE = 'https://www.toronto.ca/explore-enjoy/recreation/registration/';
const EVENING_PAGE = 'https://www.toronto.ca/explore-enjoy/recreation/evening-open/';
const DATE_ONLY_PAGE = 'https://www.toronto.ca/explore-enjoy/recreation/date-only/';

const TORONTO_PLACE: CityPlace = {
  city: 'Toronto',
  provinceOrState: 'Ontario',
  country: 'Canada',
  district: 'toronto_east_york',
};

let db: TestDb;
let familyId: string;
let parentUserId: string;
let dedup = 0;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  vi.stubEnv('REGISTRATION_DATE_CHECK', 'off');
  const seeded = await seedFamily(db.database, 'Christie household');
  familyId = seeded.familyId;
  parentUserId = seeded.parentUserId;
  await setZone(TORONTO);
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
  vi.restoreAllMocks();
  await db.exec(
    'truncate table families, users, registration_windows, city_registration_readings cascade',
  );
});

async function setZone(timeZone: string): Promise<void> {
  await db.database
    .update(schema.users)
    .set({ timezone: timeZone })
    .where(eq(schema.users.id, parentUserId));
}

function at(day: string, time: string, timeZone: string): Date {
  return zonedLocalInstant(day, time, timeZone);
}

function wall(instant: Date, timeZone: string): { day: string; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? '';
  return {
    day: `${pick('year')}-${pick('month')}-${pick('day')}`,
    hour: Number(pick('hour')),
    minute: Number(pick('minute')),
  };
}

/** The calendar parts the writer is handed, compared as parts rather than one sentence. */
function expectCalendarDay(handed: string, instant: Date, timeZone: string): void {
  const parts = new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone,
  }).formatToParts(instant);
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? '';
  expect(handed).toContain(pick('weekday'));
  expect(handed).toContain(pick('month'));
  expect(handed).toContain(pick('year'));
  expect(handed).toMatch(new RegExp(`\\b${pick('day')}\\b`));
}

function requireVerified(reading: LiveRegistrationReading): VerifiedRegistrationReading {
  if (reading.status === 'verified') return reading;
  const reason = 'reason' in reading ? reading.reason : '';
  throw new Error(`expected a verified reading, got ${reading.status} ${reason}`);
}

function extracted(overrides: Partial<ExtractedWindow>): ExtractedWindow {
  return {
    found: true,
    reason: null,
    cycleOnPage: null,
    yearEvidence: null,
    evidence: null,
    preview: null,
    residentOpen: null,
    generalOpen: null,
    unclassifiedOpen: null,
    partialDates: [],
    timeZone: null,
    timeZoneEvidence: null,
    note: null,
    confidence: 0.9,
    ...overrides,
  };
}

function readPage(
  pageText: string,
  fields: Partial<ExtractedWindow>,
  sourceUrl: string,
  checkedAt: Date,
): VerifiedRegistrationReading {
  return requireVerified(
    normalizeExtractedRegistration(
      extracted(fields),
      pageText,
      { sourceUrl, checkedAt },
      {
        from: '2026-10-01',
        through: '2027-03-31',
      },
    ),
  );
}

async function remember(reading: VerifiedRegistrationReading, cycleLabel = CYCLE): Promise<void> {
  await recordCityReading(
    db.database,
    TORONTO_PLACE,
    cycleLabel,
    {
      status: 'verified',
      municipality: TORONTO_PLACE.city,
      sourceUrl: reading.sourceUrl,
      reading,
    },
    reading.checkedAt,
  );
}

async function seedWindow(input: {
  district: string | null;
  openAt: Date;
  sourceUrl: string;
  cycleLabel?: string;
  programDomain?: ProgramDomain;
  verifiedAt?: Date;
}): Promise<string> {
  const [row] = await db.database
    .insert(schema.registrationWindows)
    .values({
      municipality: 'toronto',
      programDomain: input.programDomain ?? 'rec_program',
      cycleLabel: input.cycleLabel ?? CYCLE,
      district: input.district,
      openAt: input.openAt,
      sourceUrl: input.sourceUrl,
      verifiedAt: input.verifiedAt ?? new Date('2026-11-01T15:00:00.000Z'),
    })
    .returning({ id: schema.registrationWindows.id });
  return row?.id as string;
}

async function seedSequence(windowId: string): Promise<string> {
  const [event] = await db.database
    .insert(schema.events)
    .values({
      familyId,
      source: 'sms',
      eventType: 'registration_reminder',
      dedupHash: `date-time-lock-${dedup++}`,
    })
    .returning({ id: schema.events.id });
  const [action] = await db.database
    .insert(schema.actions)
    .values({
      eventId: event?.id as string,
      familyId,
      actionType: 'registration_reminder',
      payload: { parentAsked: true },
      userVisibleState: 'autonomous',
      reviewerVerdict: 'approved',
      executedAt: new Date('2026-11-02T15:00:00.000Z'),
    })
    .returning({ id: schema.actions.id });
  const [sequence] = await db.database
    .insert(schema.registrationSequences)
    .values({
      familyId,
      windowId,
      parentUserId,
      actionId: action?.id as string,
    })
    .returning({ id: schema.registrationSequences.id });
  return sequence?.id as string;
}

interface Captured {
  deps: SequenceRunDeps;
  headsUp: HeadsUpComposeInput[];
  evening: EveningComposeInput[];
  morning: MorningComposeInput[];
  notes: number;
}

function ports(timeZone: string): Captured {
  const transport = new FakeTransport();
  const headsUp: HeadsUpComposeInput[] = [];
  const evening: EveningComposeInput[] = [];
  const morning: MorningComposeInput[] = [];
  const captured: Captured = {
    deps: defaultSequenceRunDeps(),
    headsUp,
    evening,
    morning,
    notes: 0,
  };
  captured.deps = {
    ...defaultSequenceRunDeps(),
    transport,
    loadRecipients: async () => [{ parentUserId, timeZone, role: 'primary_parent' }],
    buildGate: () => ({
      channelEnrolled: async () => true,
      watchConsentGranted: async () => true,
      countProactiveSends: async () => 0,
      proactiveSentSince: async () => false,
      parentTimeZone: async () => timeZone,
    }),
    resolveSendablePhone: async () => '+14375550100',
    client: {
      messages: {
        create: async () => {
          throw new Error('date-time lock: model call is not allowed');
        },
      },
    } as unknown as AgentClient,
    loadLanguage: async () => 'en',
    fetchBody: async () => {
      throw new Error('date-time lock: network fetch is not allowed');
    },
    createDateReader: () => {
      throw new Error('date-time lock: live reader is not allowed');
    },
    composeHeadsUp: async (_client, facts) => {
      headsUp.push(facts);
      return '1';
    },
    composeEvening: async (_client, facts) => {
      evening.push(facts);
      return '1';
    },
    composeMorning: async (_client, facts) => {
      morning.push(facts);
      return '1';
    },
    writeNote: async () => {
      captured.notes += 1;
      return null;
    },
  };
  return captured;
}

async function tick(captured: Captured, now: Date) {
  return runRegistrationSequenceCron(db.database, captured.deps, now);
}

function ownDate(reading: VerifiedRegistrationReading, district: 'toronto_east_york' | null) {
  const dates = reading.dates.filter((date) => date.kind !== 'preview');
  const own =
    district === null
      ? dates.find((date) => date.kind === 'general_open' || date.kind === 'unclassified_open')
      : dates.find(
          (date) =>
            (date.kind === 'general_open' || date.kind === 'unclassified_open') &&
            date.evidence.some((passage) => passage.includes('East York')),
        );
  if (!own) throw new Error('fixture reading has no family opening');
  return own;
}

describe('live page date wins over a stored date', () => {
  it('schedules and names the page date when the stored window is a different day', async () => {
    const tey = 'Winter Recreation: Toronto, East York and Etobicoke Tuesday, December 8, 7 a.m.';
    const nys = 'Winter Recreation: North York and Scarborough Wednesday, December 9, 7 a.m.';
    const pageText = `City of Toronto. ${tey} ${nys}`;
    const reading = readPage(
      pageText,
      {
        evidence: pageText,
        timeZone: TORONTO,
        timeZoneEvidence: 'City of Toronto',
        partialDates: [
          { kind: 'unclassified_open', quote: tey },
          { kind: 'unclassified_open', quote: nys },
        ],
      },
      PAGE,
      new Date('2026-11-12T15:00:00.000Z'),
    );
    const live = registrationAnchor(reading, ownDate(reading, 'toronto_east_york'));
    expect(wall(live, TORONTO)).toEqual({ day: '2026-12-08', hour: 7, minute: 0 });

    const guessed = at('2026-12-04', '09:00', TORONTO);
    const windowId = await seedWindow({
      district: 'toronto_east_york',
      openAt: guessed,
      sourceUrl: PAGE,
      verifiedAt: new Date('2026-11-01T15:00:00.000Z'),
    });
    await seedSequence(windowId);
    await remember(reading);

    const early = ports(TORONTO);
    const earlyResult = await tick(early, at('2026-12-03', '19:00', TORONTO));
    expect(earlyResult.failed).toBe(0);
    expect(early.notes).toBe(0);
    expect(early.evening).toHaveLength(0);
    expect(early.morning).toHaveLength(0);
    expect(early.headsUp).toHaveLength(1);
    const headsUp = early.headsUp[0];
    if (!headsUp) throw new Error('expected a heads-up');
    expectCalendarDay(headsUp.opensOn, live, TORONTO);
    expect(headsUp.opensOn).not.toMatch(/\b4\b/);
    expect(headsUp.opensAt).toBe(spokenOpeningClock(live, TORONTO));
    expect(headsUp.opensAt).not.toBeNull();
    expect(statesUnpublishedMidnight(headsUp.opensAt ?? '')).toBe(false);
    expect(earlyResult.sent).toBe(1);

    const night = ports(TORONTO);
    const nightResult = await tick(night, at('2026-12-07', '19:00', TORONTO));
    expect(nightResult.failed).toBe(0);
    expect(nightResult.sent).toBe(1);
    expect(night.evening).toHaveLength(1);
    const evening = night.evening[0];
    if (!evening) throw new Error('expected an evening text');
    expectCalendarDay(evening.opensOn, live, TORONTO);
    expect(evening.opensAt).toBe(spokenOpeningClock(live, TORONTO));
    expect(wall(live, TORONTO).day).not.toBe(dayKeyIn(guessed, TORONTO));
  });
});

describe('a printed clock wins over a stored midnight', () => {
  it('hands the parent 7:00 PM and never a midnight clock', async () => {
    const quote = 'Thursday, January 15, 2026 at 7:00 PM';
    const pageText = `Winter programs 2026. Times are America/Toronto. Registration opens ${quote}.`;
    const reading = readPage(
      pageText,
      {
        evidence: `Registration opens ${quote}.`,
        yearEvidence: 'Winter programs 2026',
        timeZone: TORONTO,
        timeZoneEvidence: 'America/Toronto',
        generalOpen: {
          quote,
          dateText: 'Thursday, January 15, 2026',
          timeText: '7:00 PM',
          date: '2026-01-15',
          time: '19:00',
        },
      },
      EVENING_PAGE,
      new Date('2026-01-10T15:00:00.000Z'),
    );
    const printed = registrationAnchor(reading, ownDate(reading, null));
    const midnight = at('2026-01-15', '00:00', TORONTO);
    expect(wall(printed, TORONTO)).toEqual({ day: '2026-01-15', hour: 19, minute: 0 });
    expect(spokenOpeningClock(midnight, TORONTO)).toBeNull();
    expect(spokenOpeningClock(printed, TORONTO)).not.toBeNull();

    const windowId = await seedWindow({
      district: null,
      openAt: midnight,
      sourceUrl: EVENING_PAGE,
      cycleLabel: 'Winter 2026',
      verifiedAt: new Date('2026-01-02T15:00:00.000Z'),
    });
    await seedSequence(windowId);
    await remember(reading, 'Winter 2026');

    const morningOf = ports(TORONTO);
    const duringStoredGo = await tick(morningOf, at('2026-01-15', '08:00', TORONTO));
    expect(duringStoredGo.failed).toBe(0);
    expect(morningOf.notes).toBe(0);
    expect(morningOf.morning).toHaveLength(0);
    expect(morningOf.evening).toHaveLength(1);
    const evening = morningOf.evening[0];
    if (!evening) throw new Error('expected the evening facts');
    expectCalendarDay(evening.opensOn, printed, TORONTO);
    expect(evening.opensAt).toBe(spokenOpeningClock(printed, TORONTO));
    expect(statesUnpublishedMidnight(evening.opensAt ?? '')).toBe(false);
    expect(eveningRefusals('12:00 a.m.', evening)).toContain('opening_clock');

    const go = ports(TORONTO);
    const atPrinted = await tick(go, at('2026-01-15', '18:45', TORONTO));
    expect(atPrinted.failed).toBe(0);
    expect(atPrinted.sent).toBe(1);
    expect(go.morning).toHaveLength(1);
    const facts = go.morning[0];
    if (!facts) throw new Error('expected the go facts');
    expect(facts.had).toBe(spokenOpeningClock(printed, TORONTO));
    expect(facts.had).not.toBeNull();
    expectCalendarDay(facts.opensOn, printed, TORONTO);
    expect(morningRefusals(`12:00 a.m.\n${facts.link}`, facts)).toContain('opening_clock');
    expect(statesUnpublishedMidnight(facts.had ?? '')).toBe(false);
  });
});

describe('a date-only reminder', () => {
  it('reads the page day and fires on that morning in the family zone', async () => {
    const quote = 'Tuesday, December 8, 2026';
    const pageText = `Winter programs. Times are America/Vancouver. Online registration opens ${quote}.`;
    const reading = readPage(
      pageText,
      {
        evidence: `Online registration opens ${quote}.`,
        yearEvidence: quote,
        timeZone: VANCOUVER,
        timeZoneEvidence: 'America/Vancouver',
        generalOpen: {
          quote,
          dateText: quote,
          timeText: null,
          date: '2026-12-08',
          time: null,
        },
      },
      DATE_ONLY_PAGE,
      new Date('2026-12-01T16:00:00.000Z'),
    );
    const live = registrationAnchor(reading, ownDate(reading, null));
    expect(wall(live, VANCOUVER)).toEqual({ day: '2026-12-08', hour: 0, minute: 0 });
    expect(spokenOpeningClock(live, VANCOUVER)).toBeNull();

    await setZone(VANCOUVER);
    const windowId = await seedWindow({
      district: null,
      openAt: at('2026-12-07', '00:00', VANCOUVER),
      sourceUrl: DATE_ONLY_PAGE,
      verifiedAt: new Date('2026-11-20T16:00:00.000Z'),
    });
    await seedSequence(windowId);
    await remember(reading);

    // Dec 7 at 08:00 is inside the readiness interval. Toronto has no readable
    // portal, so those hours still use the heads-up composer. A stored Dec 7
    // midnight would already be the go leg.
    const dayBefore = ports(VANCOUVER);
    const before = await tick(dayBefore, at('2026-12-07', '08:00', VANCOUVER));
    expect(before.failed).toBe(0);
    expect(before.sent).toBe(1);
    expect(dayBefore.morning).toHaveLength(0);
    expect(dayBefore.evening).toHaveLength(0);
    expect(dayBefore.notes).toBe(0);
    expect(dayBefore.headsUp).toHaveLength(1);
    const headsUp = dayBefore.headsUp[0];
    if (!headsUp) throw new Error('expected the heads-up facts');
    expect(headsUp.opensAt).toBeNull();
    expectCalendarDay(headsUp.opensOn, live, VANCOUVER);
    expect(headsUp.opensOn).not.toMatch(/\b7\b/);

    const eveningOf = ports(VANCOUVER);
    const planned = await tick(eveningOf, at('2026-12-07', '19:00', VANCOUVER));
    expect(planned.failed).toBe(0);
    expect(planned.sent).toBe(1);
    expect(eveningOf.morning).toHaveLength(0);
    expect(eveningOf.evening).toHaveLength(1);
    const evening = eveningOf.evening[0];
    if (!evening) throw new Error('expected the evening facts');
    expect(evening.opensAt).toBeNull();
    expectCalendarDay(evening.opensOn, live, VANCOUVER);
    expect(eveningRefusals('12:00 a.m.', evening)).toContain('unpublished_midnight');

    const nightBefore = ports(VANCOUVER);
    const night = await tick(nightBefore, at('2026-12-07', '23:45', VANCOUVER));
    expect(night.failed).toBe(0);
    expect(night.sent).toBe(0);
    expect(nightBefore.morning).toHaveLength(0);

    const tooEarly = ports(VANCOUVER);
    const quiet = await tick(tooEarly, at('2026-12-08', '07:30', VANCOUVER));
    expect(quiet.failed).toBe(0);
    expect(quiet.sent).toBe(0);
    expect(tooEarly.morning).toHaveLength(0);

    const go = ports(VANCOUVER);
    const morning = await tick(go, at('2026-12-08', '08:00', VANCOUVER));
    expect(morning.failed).toBe(0);
    expect(morning.sent).toBe(1);
    expect(go.morning).toHaveLength(1);
    const facts = go.morning[0];
    if (!facts) throw new Error('expected the go facts');
    expect(facts.had).toBeNull();
    expectCalendarDay(facts.opensOn, live, VANCOUVER);
    expect(dayKeyIn(live, VANCOUVER)).toBe('2026-12-08');
    expect(morningRefusals(`12:00 a.m.\n${facts.link}`, facts)).toContain('unpublished_midnight');
    expect(morningRefusals(facts.link, facts)).not.toContain('unpublished_midnight');
  });
});

describe('a Toronto district resolved by postal code', () => {
  it('uses that district page date and not another district or a guessed row', async () => {
    const tey = 'Winter Recreation: Toronto, East York and Etobicoke Tuesday, December 8, 7 a.m.';
    const nys = 'Winter Recreation: North York and Scarborough Wednesday, December 9, 7 a.m.';
    const pageText = `City of Toronto. ${tey} ${nys}`;
    const reading = readPage(
      pageText,
      {
        evidence: pageText,
        timeZone: TORONTO,
        timeZoneEvidence: 'City of Toronto',
        partialDates: [
          { kind: 'unclassified_open', quote: tey },
          { kind: 'unclassified_open', quote: nys },
        ],
      },
      PAGE,
      new Date('2026-11-12T15:00:00.000Z'),
    );
    const drafts = windowsFromReading({ city: 'Toronto' }, CYCLE, reading);
    expect(drafts.map((draft) => draft.district).sort()).toEqual([
      'etobicoke_york',
      'north_york',
      'scarborough',
      'toronto_east_york',
    ]);
    await rememberLiveWindows(db.database, drafts);
    await db.database.insert(schema.registrationWindows).values({
      municipality: 'toronto' as Municipality,
      programDomain: 'rec_program',
      cycleLabel: CYCLE,
      district: null,
      openAt: at('2026-12-04', '07:00', TORONTO),
      sourceUrl: 'https://www.toronto.ca/explore-enjoy/recreation/guessed/',
      verifiedAt: new Date('2026-11-01T15:00:00.000Z'),
      notes: 'Guessed catalog row.',
    });
    const windows = await db.database.select().from(schema.registrationWindows);
    const now = new Date('2026-12-01T15:00:00.000Z');
    const ages = [36];

    const east = lookupTorontoDistrict('M6G 2L7');
    expect(east).toEqual({ status: 'resolved', district: 'toronto_east_york' });
    const eastMatches = matchRegistrationWindows({
      windows,
      postal: 'M6G 2L7',
      childrenAgesMonths: ages,
      now,
    });
    expect(eastMatches).toHaveLength(1);
    expect(eastMatches[0]?.window.district).toBe('toronto_east_york');
    expect(wall(eastMatches[0]?.opensForFamilyAt ?? new Date(0), TORONTO)).toEqual({
      day: '2026-12-08',
      hour: 7,
      minute: 0,
    });

    const north = lookupTorontoDistrict('M2N');
    expect(north).toEqual({ status: 'resolved', district: 'north_york' });
    const northMatches = matchRegistrationWindows({
      windows,
      postal: 'M2N',
      childrenAgesMonths: ages,
      now,
    });
    expect(northMatches).toHaveLength(1);
    expect(northMatches[0]?.window.district).toBe('north_york');
    expect(wall(northMatches[0]?.opensForFamilyAt ?? new Date(0), TORONTO)).toEqual({
      day: '2026-12-09',
      hour: 7,
      minute: 0,
    });

    expect(lookupTorontoDistrict('M6B')).toEqual({ status: 'ambiguous' });
    expect(
      matchRegistrationWindows({ windows, postal: 'M6B', childrenAgesMonths: ages, now }),
    ).toHaveLength(0);
  });
});

describe('already registered', () => {
  it('sends no further registration-opens reminder for that item', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const open = at('2026-12-08', '15:00', TORONTO);
    const tickAt = at('2026-12-08', '14:50', TORONTO);
    const later = at('2026-12-29', '15:00', TORONTO);
    expect(
      dueLeg(
        {
          openAt: open,
          timeZone: TORONTO,
          optIn: 'opted_in',
          outcome: null,
          waitlistStartedAt: null,
          waitlistResponseHours: null,
          portal: null,
        },
        tickAt,
      ),
    ).toBe('go');

    const districtId = await seedWindow({
      district: 'toronto_east_york',
      openAt: open,
      sourceUrl: PAGE,
      programDomain: 'swim',
    });
    const cityWideId = await seedWindow({
      district: null,
      openAt: open,
      sourceUrl: PAGE,
      programDomain: 'rec_program',
    });
    const otherId = await seedWindow({
      district: 'north_york',
      openAt: later,
      sourceUrl: PAGE,
      programDomain: 'camp',
    });
    const district = await seedSequence(districtId);
    const cityWide = await seedSequence(cityWideId);
    const other = await seedSequence(otherId);

    const [event] = await db.database
      .insert(schema.familyEvents)
      .values({ familyId, title: 'City registration', startsAt: open, source: 'parent' })
      .returning({ id: schema.familyEvents.id });
    const eventRef = event?.id as string;
    await db.database.insert(schema.eventReminders).values(
      (['-P1D', '-PT1H'] as const).map((offset) => ({
        familyId,
        eventRef,
        parentUserId,
        offset,
        fireAt: reminderFireAt(open, offset, TORONTO),
        status: 'scheduled' as const,
      })),
    );
    const [laterEvent] = await db.database
      .insert(schema.familyEvents)
      .values({ familyId, title: 'Other district', startsAt: later, source: 'parent' })
      .returning({ id: schema.familyEvents.id });
    await db.database.insert(schema.eventReminders).values({
      familyId,
      eventRef: laterEvent?.id as string,
      parentUserId,
      offset: '-PT1H',
      fireAt: reminderFireAt(later, '-PT1H', TORONTO),
      status: 'scheduled',
    });
    await db.database.insert(schema.proactiveCandidates).values({
      familyId,
      parentUserId,
      kind: 'registration_opening',
      category: 'nudge',
      templateKey: 'registration_opening',
      what: 'registration opening',
      why: 'registration_opening',
      sourceUrl: PAGE,
      dedupeKey: 'date-time-lock-opening',
      status: 'queued',
    });

    const reader: AlreadyInReader = {
      async read(input): Promise<AlreadyInReading> {
        const named = input.watches.find((watch) => watch.watchIds.includes(district));
        return {
          alreadyIn: named !== undefined,
          watchIds: named ? [named.id] : [],
          reply: 'stopped',
        };
      },
    };
    const verdict = await registrationAlreadyInHandler(reader).handle(db.database, turn(tickAt));
    expect(verdict.claimed).toBe(true);

    const outcomes = await db.database
      .select({
        id: schema.registrationSequences.id,
        outcome: schema.registrationSequences.outcome,
      })
      .from(schema.registrationSequences);
    const outcomeOf = (id: string) => outcomes.find((row) => row.id === id)?.outcome ?? null;
    expect(outcomeOf(district)).toBe('registered');
    expect(outcomeOf(cityWide)).toBe('registered');
    expect(outcomeOf(other)).toBeNull();

    const reminders = await db.database
      .select({
        eventRef: schema.eventReminders.eventRef,
        status: schema.eventReminders.status,
        suppressReason: schema.eventReminders.suppressReason,
      })
      .from(schema.eventReminders);
    const stopped = reminders.filter((row) => row.eventRef === eventRef);
    expect(stopped).toHaveLength(2);
    for (const row of stopped) {
      expect(row.status).toBe('suppressed');
      expect(row.suppressReason).toBe('already_registered');
    }
    expect(reminders.find((row) => row.eventRef === laterEvent?.id)?.status).toBe('scheduled');

    const [candidate] = await db.database
      .select({
        status: schema.proactiveCandidates.status,
        reason: schema.proactiveCandidates.reason,
      })
      .from(schema.proactiveCandidates);
    expect(candidate).toEqual({ status: 'dropped', reason: 'already_registered' });

    const captured = ports(TORONTO);
    const sequence = await tick(captured, tickAt);
    expect(sequence.failed).toBe(0);
    expect(sequence.sent).toBe(0);
    expect(captured.headsUp).toHaveLength(0);
    expect(captured.evening).toHaveLength(0);
    expect(captured.morning).toHaveLength(0);

    const reminderTick = await runReminderCron(db.database, defaultReminderRunDeps(), tickAt);
    expect(reminderTick.fired).toBe(0);
  });
});

function turn(now: Date): HandlerContext {
  return {
    familyId,
    parentUserId,
    conversationId: '33333333-3333-4333-8333-333333333333',
    body: 'we are already registered for that one',
    send: async () => ({ providerMessageId: 'prov-1', channel: 'sms' }),
    now,
    resolved: null,
    openQuestions: async () => [],
    inboundChannelMessageId: '44444444-4444-4444-8444-444444444444',
  };
}
