import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { registrationAlreadyInHandler, sequenceReplyHandler } from '~/lib/channel/router/handlers';
import type { HandlerContext } from '~/lib/channel/router/route';
import { defaultReminderRunDeps, runReminderCron } from '~/lib/loop/reminders/run';
import { reminderFireAt } from '~/lib/loop/reminders/schedule';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import type { AlreadyInReader, AlreadyInReading } from './already-in';
import { defaultPrepareReplyDeps } from './sequence/prepare-reply';
import { defaultSequenceReplyDeps } from './sequence/reply';
import {
  type SequenceRunDeps,
  defaultSequenceRunDeps,
  runRegistrationSequenceCron,
} from './sequence/run';
import { dueLeg } from './sequence/schedule';

/**
 * VIL-937. "we already registered" stops the armed watch and its reminders.
 * The reading is injected: this file proves what code does with a reading,
 * not what the model decides. The skill is the judgement.
 */

const TZ = 'America/Toronto';
/** Tue Dec 8 2026, 3:00 p.m. Toronto. Afternoon, so the reminder tick is outside quiet hours. */
const OPEN = new Date('2026-12-08T20:00:00.000Z');
/** Ten minutes before that open: the go leg is due, and the T-1h reminder is past due. */
const TICK = new Date('2026-12-08T19:50:00.000Z');
/** Far enough out that neither ladder leg nor reminder is due on the tick above. */
const LATER = new Date('2026-12-29T20:00:00.000Z');
/** Same East York winter morning, a later clock: the parent-asked recreation watch. */
const ASKED_OPEN = new Date('2026-12-08T23:00:00.000Z');
/** Same season and district, a different child, so it is a different opening. */
const CHILD_OPEN = new Date('2026-12-15T20:00:00.000Z');
/** After the parent-asked T-1h, still that afternoon, so a scheduled reminder would send. */
const ASKED_TICK = new Date('2026-12-08T22:10:00.000Z');
const SAID_AT = new Date('2026-12-03T20:08:00.000Z');
const PAGE = 'https://www.toronto.ca/explore-enjoy/recreation/registration/';
const MODEL_REPLY = 'That one is done.\nI stopped the Tuesday registration reminder.';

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
  vi.restoreAllMocks();
  await db.exec('truncate table families, users, registration_windows cascade');
});

function clockState(openAt: Date, outcome: 'registered' | null) {
  return {
    openAt,
    timeZone: TZ,
    optIn: 'opted_in' as const,
    outcome,
    waitlistStartedAt: null,
    waitlistResponseHours: null,
    portal: null,
  };
}

async function seedWindow(
  district: string | null,
  openAt: Date,
  programDomain: 'swim' | 'rec_program' | 'camp' = 'swim',
): Promise<string> {
  const [row] = await db.database
    .insert(schema.registrationWindows)
    .values({
      municipality: 'toronto',
      programDomain,
      cycleLabel: 'Winter 2027',
      district,
      openAt,
      sourceUrl: PAGE,
      verifiedAt: new Date('2026-12-01T15:00:00.000Z'),
    })
    .returning({ id: schema.registrationWindows.id });
  return row?.id as string;
}

async function seedSequence(
  windowId: string,
  outcome: 'registered' | null = null,
  options: { parentAsked?: boolean; childId?: string | null } = {},
): Promise<string> {
  const [event] = await db.database
    .insert(schema.events)
    .values({
      familyId,
      source: 'sms',
      eventType: 'registration_reminder',
      dedupHash: `already-in-${Math.random()}`,
    })
    .returning({ id: schema.events.id });
  const [action] = await db.database
    .insert(schema.actions)
    .values({
      eventId: event?.id as string,
      familyId,
      actionType: 'registration_reminder',
      payload: { parentAsked: options.parentAsked ?? true },
      userVisibleState: 'autonomous',
      reviewerVerdict: 'approved',
      executedAt: new Date('2026-12-03T15:00:00.000Z'),
    })
    .returning({ id: schema.actions.id });
  const [sequence] = await db.database
    .insert(schema.registrationSequences)
    .values({
      familyId,
      windowId,
      childId: options.childId ?? null,
      parentUserId,
      actionId: action?.id as string,
      outcome,
      outcomeAt: outcome === null ? null : SAID_AT,
    })
    .returning({ id: schema.registrationSequences.id });
  return sequence?.id as string;
}

async function seedReminderHooks(startsAt: Date): Promise<string> {
  const [event] = await db.database
    .insert(schema.familyEvents)
    .values({
      familyId,
      title: 'City swim registration',
      startsAt,
      source: 'parent',
    })
    .returning({ id: schema.familyEvents.id });
  const eventRef = event?.id as string;
  await db.database.insert(schema.eventReminders).values(
    (['-P1D', '-PT1H'] as const).map((offset) => ({
      familyId,
      eventRef,
      parentUserId,
      offset,
      fireAt: reminderFireAt(startsAt, offset, TZ),
      status: 'scheduled' as const,
    })),
  );
  return eventRef;
}

function turn(body: string): HandlerContext {
  return {
    familyId,
    parentUserId,
    conversationId: '33333333-3333-4333-8333-333333333333',
    body,
    send: async () => ({ providerMessageId: 'prov-1', channel: 'sms' }),
    now: SAID_AT,
    resolved: null,
    openQuestions: async () => [],
    inboundChannelMessageId: '44444444-4444-4444-8444-444444444444',
  };
}

function scripted(read: AlreadyInReader['read']): AlreadyInReader {
  return { read };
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
    composeMorning: async (_client, facts) => `Registration opens.\n${facts.link}`,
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

async function remindersFor(eventRef: string) {
  return db.database
    .select({
      offset: schema.eventReminders.offset,
      status: schema.eventReminders.status,
      suppressReason: schema.eventReminders.suppressReason,
    })
    .from(schema.eventReminders)
    .where(eq(schema.eventReminders.eventRef, eventRef));
}

async function outcomeOf(sequenceId: string) {
  const [row] = await db.database
    .select({ outcome: schema.registrationSequences.outcome })
    .from(schema.registrationSequences)
    .where(eq(schema.registrationSequences.id, sequenceId));
  return row?.outcome ?? null;
}

describe('already registered stops the watch', () => {
  it('the tick below is the go leg for the open, and nothing for the later watch', () => {
    expect(dueLeg(clockState(OPEN, null), TICK)).toBe('go');
    expect(dueLeg(clockState(OPEN, 'registered'), TICK)).toBeNull();
    expect(dueLeg(clockState(LATER, null), TICK)).toBeNull();
  });

  it('sends the go leg for this same watch while the outcome is still open', async () => {
    const swimWindow = await seedWindow('toronto_east_york', OPEN);
    await seedSequence(swimWindow);
    const { deps, transport } = ports();
    deps.composeMorning = async (_client, facts) => `Registration opens.\n${facts.link}`;

    const result = await runRegistrationSequenceCron(db.database, deps, TICK);

    expect(result.sent).toBe(1);
    expect(transport.bodies()).toEqual([`Registration opens.\n${PAGE}`]);
  });

  it('cancels the sequence and the reminders, replies in the model’s words, and the next ticks send nothing', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const swimWindow = await seedWindow('toronto_east_york', OPEN);
    const laterWindow = await seedWindow('north_york', LATER);
    const swim = await seedSequence(swimWindow);
    const later = await seedSequence(laterWindow);
    const swimEvent = await seedReminderHooks(OPEN);
    const laterEvent = await seedReminderHooks(LATER);
    const seen: string[] = [];
    const reader = scripted(async (input) => {
      seen.push(input.message);
      expect(input.watches.map((watch) => watch.id).sort()).toEqual([later, swim].sort());
      expect(JSON.stringify(input)).not.toContain('http');
      return {
        alreadyIn: true,
        watchIds: [swim],
        reply: MODEL_REPLY,
      } satisfies AlreadyInReading;
    });

    const earlier = await sequenceReplyHandler(
      defaultSequenceReplyDeps(),
      defaultPrepareReplyDeps(),
    ).handle(db.database, turn('we already registered'));
    expect(earlier.claimed).toBe(false);

    const verdict = await registrationAlreadyInHandler(reader).handle(
      db.database,
      turn('we already registered'),
    );

    expect(verdict).toMatchObject({
      claimed: true,
      outcome: 'registration_already_in',
      reply: MODEL_REPLY,
      replies: ['That one is done.', 'I stopped the Tuesday registration reminder.'],
    });
    expect(verdict.claimed && verdict.reply).not.toMatch(/want me to cancel/i);
    expect(verdict.claimed && verdict.reply).not.toMatch(/\?/);
    expect(seen).toEqual(['we already registered']);
    expect(await outcomeOf(swim)).toBe('registered');
    expect(await outcomeOf(later)).toBeNull();
    expect(await remindersFor(swimEvent)).toEqual(
      expect.arrayContaining([
        { offset: '-P1D', status: 'suppressed', suppressReason: 'already_registered' },
        { offset: '-PT1H', status: 'suppressed', suppressReason: 'already_registered' },
      ]),
    );
    expect(await remindersFor(laterEvent)).toEqual(
      expect.arrayContaining([
        { offset: '-P1D', status: 'scheduled', suppressReason: null },
        { offset: '-PT1H', status: 'scheduled', suppressReason: null },
      ]),
    );
    const audit = await db.database
      .select({ actionTaken: schema.auditLog.actionTaken })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, familyId));
    expect(audit.map((row) => row.actionTaken)).toEqual(
      expect.arrayContaining(['registration_outcome_recorded', 'reminder_suppressed']),
    );

    const reminderTick = await runReminderCron(db.database, defaultReminderRunDeps(), TICK);
    expect(reminderTick.fired).toBe(0);
    expect(await remindersFor(swimEvent)).toEqual(
      expect.arrayContaining([
        { offset: '-P1D', status: 'suppressed', suppressReason: 'already_registered' },
        { offset: '-PT1H', status: 'suppressed', suppressReason: 'already_registered' },
      ]),
    );

    const { deps, transport } = ports();
    const sequenceTick = await runRegistrationSequenceCron(db.database, deps, TICK);
    expect(sequenceTick.sent).toBe(0);
    expect(transport.bodies()).toEqual([]);
  });

  it('stops every watch on that opening, including one the parent asked for', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const [sibling] = await db.database
      .insert(schema.children)
      .values({
        familyId,
        name: 'Bea',
        dateOfBirth: '2022-06-01',
        dobPrecision: 'exact',
      })
      .returning({ id: schema.children.id });
    const seededWindow = await seedWindow('toronto_east_york', OPEN, 'swim');
    const askedWindow = await seedWindow('toronto_east_york', ASKED_OPEN, 'rec_program');
    const laterWindow = await seedWindow('north_york', LATER, 'swim');
    const childWindow = await seedWindow('toronto_east_york', CHILD_OPEN, 'camp');
    const seeded = await seedSequence(seededWindow, null, { parentAsked: false });
    const asked = await seedSequence(askedWindow, null, { parentAsked: true });
    const later = await seedSequence(laterWindow);
    const child = await seedSequence(childWindow, null, { childId: sibling?.id ?? null });
    const seededEvent = await seedReminderHooks(OPEN);
    const askedEvent = await seedReminderHooks(ASKED_OPEN);
    const laterEvent = await seedReminderHooks(LATER);
    const childEvent = await seedReminderHooks(CHILD_OPEN);

    const verdict = await registrationAlreadyInHandler(
      scripted(async (input) => {
        expect(JSON.stringify(input)).not.toContain('http');
        const opening = input.watches.find(
          (watch) => watch.watchIds.includes(seeded) && watch.watchIds.includes(asked),
        );
        expect(opening?.watchIds.sort()).toEqual([seeded, asked].sort());
        expect(opening?.what).toContain('swim lessons');
        expect(opening?.what).toContain('recreation programs');
        expect(opening?.child).toBeNull();
        expect(input.watches.find((watch) => watch.watchIds.includes(later))?.watchIds).toEqual([
          later,
        ]);
        expect(input.watches.find((watch) => watch.id === child)).toMatchObject({
          child: 'Bea',
          watchIds: [child],
        });
        return {
          alreadyIn: true,
          watchIds: [opening?.id ?? ''],
          reply: MODEL_REPLY,
        } satisfies AlreadyInReading;
      }),
    ).handle(
      db.database,
      turn('just to be clear, we already registered for the city swim lessons'),
    );

    expect(verdict).toMatchObject({ claimed: true, reply: MODEL_REPLY });
    expect(verdict.claimed && verdict.reply).not.toMatch(/want me to cancel/i);
    expect(verdict.claimed && verdict.reply).not.toMatch(/\?/);
    expect(await outcomeOf(seeded)).toBe('registered');
    expect(await outcomeOf(asked)).toBe('registered');
    expect(await outcomeOf(later)).toBeNull();
    expect(await outcomeOf(child)).toBeNull();
    for (const eventRef of [seededEvent, askedEvent]) {
      expect(await remindersFor(eventRef)).toEqual(
        expect.arrayContaining([
          { offset: '-P1D', status: 'suppressed', suppressReason: 'already_registered' },
          { offset: '-PT1H', status: 'suppressed', suppressReason: 'already_registered' },
        ]),
      );
    }
    for (const eventRef of [laterEvent, childEvent]) {
      expect(await remindersFor(eventRef)).toEqual(
        expect.arrayContaining([
          { offset: '-P1D', status: 'scheduled', suppressReason: null },
          { offset: '-PT1H', status: 'scheduled', suppressReason: null },
        ]),
      );
    }

    const reminderTick = await runReminderCron(db.database, defaultReminderRunDeps(), ASKED_TICK);
    expect(reminderTick.fired).toBe(0);
    const { deps, transport } = ports();
    const sequenceTick = await runRegistrationSequenceCron(db.database, deps, TICK);
    expect(sequenceTick.sent).toBe(0);
    expect(transport.bodies()).toEqual([]);
  });

  it('reads a non-English wording the same way, with no keyword gate on the body', async () => {
    const swimWindow = await seedWindow('toronto_east_york', OPEN);
    const swim = await seedSequence(swimWindow);
    await seedReminderHooks(OPEN);
    let body = '';
    const verdict = await registrationAlreadyInHandler(
      scripted(async (input) => {
        body = input.message;
        return { alreadyIn: true, watchIds: [swim], reply: 'C’est arrêté.' };
      }),
    ).handle(db.database, turn('on est déjà inscrits'));

    expect(body).toBe('on est déjà inscrits');
    expect(verdict).toMatchObject({ claimed: true, reply: 'C’est arrêté.' });
    expect(await outcomeOf(swim)).toBe('registered');
  });

  it('does not cancel when the read says this message is not a registration', async () => {
    const swimWindow = await seedWindow('toronto_east_york', OPEN);
    const swim = await seedSequence(swimWindow);
    const swimEvent = await seedReminderHooks(OPEN);
    const verdict = await registrationAlreadyInHandler(
      scripted(async () => ({
        alreadyIn: false,
        watchIds: [swim],
        reply: 'Want me to cancel the reminder?',
      })),
    ).handle(db.database, turn('what time is pickup tomorrow'));

    expect(verdict).toEqual({ claimed: false });
    expect(await outcomeOf(swim)).toBeNull();
    expect(await remindersFor(swimEvent)).toEqual(
      expect.arrayContaining([{ offset: '-PT1H', status: 'scheduled', suppressReason: null }]),
    );
  });

  it('does not cancel when the read fails', async () => {
    const swimWindow = await seedWindow('toronto_east_york', OPEN);
    const swim = await seedSequence(swimWindow);
    const swimEvent = await seedReminderHooks(OPEN);
    const verdict = await registrationAlreadyInHandler(
      scripted(async () => {
        throw new Error('model down');
      }),
    ).handle(db.database, turn('we already registered'));

    expect(verdict).toEqual({ claimed: false });
    expect(await outcomeOf(swim)).toBeNull();
    expect(await remindersFor(swimEvent)).toEqual(
      expect.arrayContaining([{ offset: '-PT1H', status: 'scheduled', suppressReason: null }]),
    );
  });

  it('does not call the reader when nothing is armed', async () => {
    const verdict = await registrationAlreadyInHandler(
      scripted(async () => {
        throw new Error('the reader must not be called');
      }),
    ).handle(db.database, turn('we already registered'));
    expect(verdict).toEqual({ claimed: false });
  });

  it('closes the city-wide watch and drops the opening tell after the parent registered', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const swimWindow = await seedWindow('toronto_east_york', OPEN, 'swim');
    const cityWide = await seedWindow(null, new Date('2026-12-04T05:00:00.000Z'), 'rec_program');
    const northYork = await seedWindow('north_york', LATER, 'swim');
    const swim = await seedSequence(swimWindow, null, { parentAsked: true });
    const city = await seedSequence(cityWide, null, { parentAsked: true });
    const later = await seedSequence(northYork, null, { parentAsked: true });
    await db.database.insert(schema.proactiveCandidates).values({
      familyId,
      parentUserId,
      kind: 'registration_opening',
      category: 'nudge',
      templateKey: 'registration_opening',
      what: 'Toronto Winter 2027 recreation registration opens tomorrow, Friday, December 4, at 12:00 a.m.',
      why: 'registration_opening',
      sourceUrl: PAGE,
      dedupeKey: 'registration-opening-citywide',
      status: 'queued',
    });

    const verdict = await registrationAlreadyInHandler(
      scripted(async () => {
        return {
          alreadyIn: true,
          watchIds: [swim],
          reply: "I've stopped the reminder for Toronto Winter 2027 swim lessons",
        } satisfies AlreadyInReading;
      }),
    ).handle(
      db.database,
      turn('just to be clear, we already registered for the city swim lessons'),
    );

    expect(verdict.claimed).toBe(true);
    expect(await outcomeOf(swim)).toBe('registered');
    expect(await outcomeOf(city)).toBe('registered');
    expect(await outcomeOf(later)).toBeNull();
    const [candidate] = await db.database
      .select({
        status: schema.proactiveCandidates.status,
        reason: schema.proactiveCandidates.reason,
      })
      .from(schema.proactiveCandidates)
      .where(eq(schema.proactiveCandidates.familyId, familyId));
    expect(candidate).toEqual({ status: 'dropped', reason: 'already_registered' });

    const { deps, transport } = ports();
    const sequenceTick = await runRegistrationSequenceCron(
      db.database,
      deps,
      new Date('2026-12-04T00:00:00.000Z'),
    );
    expect(sequenceTick.sent).toBe(0);
    expect(sequenceTick.failed).toBe(0);
    expect(transport.bodies()).toEqual([]);
  });

  it('a still-scheduled reminder does not send once the outcome is registered', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const swimWindow = await seedWindow('toronto_east_york', OPEN);
    await seedSequence(swimWindow, 'registered');
    const swimEvent = await seedReminderHooks(OPEN);

    const reminderTick = await runReminderCron(db.database, defaultReminderRunDeps(), TICK);
    expect(reminderTick.fired).toBe(0);
    expect(await remindersFor(swimEvent)).toEqual(
      expect.arrayContaining([
        { offset: '-P1D', status: 'suppressed', suppressReason: 'already_registered' },
        { offset: '-PT1H', status: 'suppressed', suppressReason: 'already_registered' },
      ]),
    );

    const { deps, transport } = ports();
    const sequenceTick = await runRegistrationSequenceCron(db.database, deps, TICK);
    expect(sequenceTick.sent).toBe(0);
    expect(transport.bodies()).toEqual([]);
  });
});
