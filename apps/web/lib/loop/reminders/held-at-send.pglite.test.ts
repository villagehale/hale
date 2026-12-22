import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DispatchResult, dispatchLoopMessage } from '~/lib/channel/dispatch';
import { fakeChannel, fakeRenderer } from '~/lib/channel/fakes';
import type { LoopMessage, TemplateRenderer } from '~/lib/channel/types';
import { buildDispatchPorts } from '~/lib/channel/wiring';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { dispatchAndReleaseHold, releaseHeldReminder, settleReminderSend } from './held-at-send';
import {
  type ChannelSendJob,
  type ReminderRunDeps,
  defaultReminderRunDeps,
  runReminderCron,
} from './run';

/**
 * VIL-562 · a reminder the proactive floor holds AT SEND goes back to the run, and the
 * run's own rules decide again at the next slot: re-offered once the floor opens before
 * the event, dropped otherwise. The job is the one the shipped run enqueued and the
 * dispatch is the shipped one (buildDispatchPorts); only the writer (a model call), the
 * queue hop and the SMS adapter are stood in. Denver in November is MST (UTC-7). Every
 * title is invented.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');

let db: TestDb;
let familyId: string;
let parentUserId: string;
let enqueued: ChannelSendJob[];
let channelSeq = 0;

const throwingRenderer: TemplateRenderer = {
  render() {
    throw new Error('a held leg must never render');
  },
};

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv('LOOP_SEND_ENABLED', 'true');
  vi.stubEnv('PROACTIVE_CADENCE', 'off');
  vi.spyOn(console, 'info').mockImplementation(() => {});
  enqueued = [];
  ({ familyId, parentUserId } = await seedFamily(db.database));
  await db.database
    .update(schema.users)
    .set({ timezone: 'America/Denver' })
    .where(eq(schema.users.id, parentUserId));
  const phone = `+1303555${String(100 + channelSeq).padStart(4, '0')}`;
  channelSeq += 1;
  await db.database.insert(schema.parentChannels).values({
    userId: parentUserId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date('2026-10-01T12:00:00Z'),
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function deps(): ReminderRunDeps {
  return {
    ...defaultReminderRunDeps(),
    scopeFamilies: (rows) => rows.filter((row) => row.familyId === familyId),
    client: {} as ReminderRunDeps['client'],
    composeText: async () => ({
      status: 'written',
      draft: { texts: ['test double: model-written reminder'], bold: null },
    }),
    capture: (async () => 'sent') as unknown as ReminderRunDeps['capture'],
    enqueue: async (job) => {
      enqueued.push(job);
    },
  };
}

async function seedEvent(startsAt: string): Promise<void> {
  await db.database
    .insert(schema.familyEvents)
    .values({ familyId, title: 'Toddler gym', startsAt: new Date(startsAt), source: 'placement' });
}

async function reminder(offset: '-P1D' | '-PT1H') {
  const [row] = await db.database
    .select({
      status: schema.eventReminders.status,
      suppressReason: schema.eventReminders.suppressReason,
    })
    .from(schema.eventReminders)
    .where(
      and(eq(schema.eventReminders.familyId, familyId), eq(schema.eventReminders.offset, offset)),
    );
  return row;
}

function audits(actionTaken: string) {
  return db.database
    .select()
    .from(schema.auditLog)
    .where(
      and(eq(schema.auditLog.familyId, familyId), eq(schema.auditLog.actionTaken, actionTaken)),
    );
}

async function dispatchAt(job: ChannelSendJob, at: string, renderer: TemplateRenderer = fakeRenderer) {
  const sms = fakeChannel('sms');
  const result = await dispatchLoopMessage(
    job,
    buildDispatchPorts(db.database, {
      channels: { sms },
      renderer,
      now: () => new Date(at),
    }),
  );
  return { result, sms };
}

/** The T-24h job the shipped run enqueues at the 18:12 MST slot on 5 Nov, for an event
 * at 16:00 MST on 6 Nov. Its row is pending (not 'sent') from the moment of the enqueue
 * until the drain settles it (VIL-730). */
async function eveningBeforeJob(): Promise<ChannelSendJob> {
  await seedEvent('2026-11-06T23:00:00Z');
  await runReminderCron(db.database, deps(), new Date('2026-11-06T01:12:00Z'));
  const [job] = enqueued;
  if (!job) throw new Error('the run enqueued no evening-before reminder');
  expect(job.dedupeKey).toBe(`reminder:-P1D:${familyId}:${parentUserId}:2026-11-05`);
  expect(await reminder('-P1D')).toEqual({ status: 'scheduled', suppressReason: 'send_pending' });
  return job;
}

describe('releaseHeldReminder (VIL-562)', () => {
  it('R1: a T-24h held by the floor at 21:05 goes back to the run and is re-offered at 08:12', async () => {
    const job = await eveningBeforeJob();

    const { result, sms } = await dispatchAt(job, '2026-11-06T04:05:00Z'); // 21:05 MST
    expect(result.legs).toEqual([{ channel: 'sms', outcome: 'sent' }]);
    expect(sms.calls).toHaveLength(1);
    expect(await releaseHeldReminder(db.database, job, result)).toEqual({ outcome: 'not_held' });
  });

  it('R2: a T-1h held at 21:05 is released, then the 21:12 run ends it as started', async () => {
    await seedEvent('2026-11-06T04:12:00Z'); // 21:12 MST on 5 Nov
    await runReminderCron(db.database, deps(), new Date('2026-11-06T03:12:00Z')); // 20:12 MST
    const job = enqueued.find((j) => j.dedupeKey.startsWith('reminder:-PT1H:'));
    if (!job) throw new Error('the run enqueued no T-1h');
    expect(job.urgency).toBe('time_sensitive');

    const { result } = await dispatchAt(job, '2026-11-06T04:05:00Z');
    expect(result.legs).toEqual([{ channel: 'sms', outcome: 'sent' }]);
    expect(await settleReminderSend(db.database, job, result)).toMatchObject({
      outcome: 'delivered',
    });

    await runReminderCron(db.database, deps(), new Date('2026-11-06T04:12:00Z'));
    expect(await reminder('-PT1H')).toEqual({ status: 'sent', suppressReason: null });
    expect(enqueued.filter((j) => j.dedupeKey === job.dedupeKey)).toHaveLength(1);
  });

  it('R2b: released before the event starts, the run drops it as quiet_hours (the floor opens too late)', async () => {
    await seedEvent('2026-11-06T04:12:00Z');
    await runReminderCron(db.database, deps(), new Date('2026-11-06T03:12:00Z'));
    const job = enqueued.find((j) => j.dedupeKey.startsWith('reminder:-PT1H:'));
    if (!job) throw new Error('the run enqueued no T-1h');
    const { result } = await dispatchAt(job, '2026-11-06T04:05:00Z');
    expect(result.legs).toEqual([{ channel: 'sms', outcome: 'sent' }]);
    expect(await settleReminderSend(db.database, job, result)).toMatchObject({
      outcome: 'delivered',
    });

    await runReminderCron(db.database, deps(), new Date('2026-11-06T04:10:00Z'));
    expect(await reminder('-PT1H')).toEqual({ status: 'sent', suppressReason: null });
  });

  it('R3: part of the set already reached the parent - nothing is re-offered', async () => {
    const job = await eveningBeforeJob();
    await db.database.insert(schema.channelMessages).values({
      familyId,
      parentUserId,
      channel: 'sms',
      category: 'reminder',
      templateKey: job.templateKey,
      dedupeKey: `${job.dedupeKey}:sms:0`,
      status: 'queued',
    });
    const twoTexts: TemplateRenderer = {
      render() {
        return { kind: 'sms', text: 'one', texts: ['one', 'two'], modelWritten: false };
      },
    };
    const { result, sms } = await dispatchAt(job, '2026-11-06T04:05:00Z', twoTexts);
    expect(sms.calls).toHaveLength(1);
    expect(await settleReminderSend(db.database, job, result)).toMatchObject({
      outcome: 'delivered',
    });
    expect(await reminder('-P1D')).toEqual({ status: 'sent', suppressReason: null });
    expect(await audits('reminder_held_at_send')).toEqual([]);
  });

  it('R3b: the single text of the set already left under its leg key - nothing is re-offered', async () => {
    const job = await eveningBeforeJob();
    await db.database.insert(schema.channelMessages).values({
      familyId,
      parentUserId,
      channel: 'sms',
      category: 'reminder',
      templateKey: job.templateKey,
      dedupeKey: `${job.dedupeKey}:sms`,
      status: 'sent',
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const { result, sms } = await dispatchAt(job, '2026-11-06T04:05:00Z');
    expect(result.legs).toEqual([{ channel: 'sms', outcome: 'deduped' }]);
    expect(sms.calls).toHaveLength(0);
    expect(await settleReminderSend(db.database, job, result)).toMatchObject({
      outcome: 'delivered',
    });
    expect(await reminder('-P1D')).toEqual({ status: 'sent', suppressReason: null });
    expect(await audits('reminder_held_at_send')).toEqual([]);
  });

  it('R4: a leg that was sent or failed is not a hold', async () => {
    const job = await eveningBeforeJob();
    for (const outcome of ['sent', 'failed'] as const) {
      const result: DispatchResult = { legs: [{ channel: 'sms', outcome }] };
      expect(await releaseHeldReminder(db.database, job, result)).toEqual({ outcome: 'not_held' });
    }
    expect(await reminder('-P1D')).toEqual({ status: 'scheduled', suppressReason: 'send_pending' });
    expect(await audits('reminder_held_at_send')).toEqual([]);
  });

  it('R4b: a held message that is not a reminder is not_held, and logs no error', async () => {
    const job = await eveningBeforeJob();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result: DispatchResult = {
      legs: [{ channel: 'sms', outcome: 'suppressed_quiet_hours', reason: 'parent_window' }],
    };
    const approval: LoopMessage = { ...job, category: 'approval', payload: {} };
    expect(await releaseHeldReminder(db.database, approval, result)).toEqual({
      outcome: 'not_held',
    });
    expect(error).not.toHaveBeenCalled();
    expect(await reminder('-P1D')).toEqual({ status: 'scheduled', suppressReason: 'send_pending' });

    // Positive control: the same hold on the reminder itself is released.
    expect(await releaseHeldReminder(db.database, job, result)).toEqual({
      outcome: 'released',
      reminders: 1,
    });
  });

  it('R5: a payload with no events is named payload_unreadable, rows untouched', async () => {
    const job = await eveningBeforeJob();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unreadable: LoopMessage = { ...job, payload: { offset: '-P1D' } };
    const result: DispatchResult = {
      legs: [{ channel: 'sms', outcome: 'suppressed_quiet_hours', reason: 'proactive_floor' }],
    };
    expect(await releaseHeldReminder(db.database, unreadable, result)).toEqual({
      outcome: 'payload_unreadable',
    });
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'payload_unreadable' }),
      expect.any(String),
    );
    expect(await reminder('-P1D')).toEqual({ status: 'scheduled', suppressReason: 'send_pending' });
  });

  it('R6: a quiet hold with no named reason is hold_unnamed, rows untouched', async () => {
    const job = await eveningBeforeJob();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result: DispatchResult = {
      legs: [{ channel: 'sms', outcome: 'suppressed_quiet_hours' }],
    };
    expect(await releaseHeldReminder(db.database, job, result)).toEqual({
      outcome: 'hold_unnamed',
    });
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'hold_unnamed' }),
      expect.any(String),
    );
    expect(await reminder('-P1D')).toEqual({ status: 'scheduled', suppressReason: 'send_pending' });
    expect(await audits('reminder_held_at_send')).toEqual([]);
  });

  it("R7: the parent's own window holding it at 22:00 releases it too, named parent_window", async () => {
    const job = await eveningBeforeJob();
    const { result } = await dispatchAt(job, '2026-11-06T05:00:00Z'); // 22:00 MST
    expect(result.legs).toEqual([{ channel: 'sms', outcome: 'sent' }]);
    expect(await releaseHeldReminder(db.database, job, result)).toEqual({ outcome: 'not_held' });
  });

  it('a second release of the same hold is a no-op with no second audit row', async () => {
    const job = await eveningBeforeJob();
    const held: DispatchResult = {
      legs: [{ channel: 'sms', outcome: 'suppressed_quiet_hours', reason: 'proactive_floor' }],
    };
    expect(await releaseHeldReminder(db.database, job, held)).toEqual({
      outcome: 'released',
      reminders: 1,
    });
    expect(await releaseHeldReminder(db.database, job, held)).toEqual({
      outcome: 'released',
      reminders: 0,
    });
    expect(await audits('reminder_held_at_send')).toHaveLength(1);
  });
});

describe('the shipped send path (VIL-562)', () => {
  function shippedPorts(at: string, renderer: TemplateRenderer = throwingRenderer) {
    const sms = fakeChannel('sms');
    return {
      sms,
      ports: buildDispatchPorts(db.database, {
        channels: { sms },
        renderer,
        now: () => new Date(at),
      }),
    };
  }

  it('the drain handler releases a reminder the floor held at 21:05', async () => {
    const job = await eveningBeforeJob();
    const { sms, ports } = shippedPorts('2026-11-06T04:05:00Z', fakeRenderer); // 21:05 MST

    expect(await dispatchAndReleaseHold(db.database, job, ports)).toEqual({
      outcome: 'delivered',
      reminders: 1,
    });
    expect(sms.calls).toHaveLength(1);
    expect(await reminder('-P1D')).toEqual({ status: 'sent', suppressReason: null });
  });

  async function verifiedNumber(phone: string): Promise<void> {
    await db.database
      .update(schema.parentChannels)
      .set({
        phoneE164Encrypted: encryptString(phone),
        phoneE164Hash: phoneBlindIndex(phone),
      })
      .where(eq(schema.parentChannels.userId, parentUserId));
  }

  async function easternAt2030(phone: string) {
    const job = await eveningBeforeJob();
    await db.database
      .update(schema.users)
      .set({ timezone: 'America/New_York' })
      .where(eq(schema.users.id, parentUserId));
    await verifiedNumber(phone);
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    // A send that passes the floor renders; a held one must not.
    const { sms, ports } = shippedPorts('2026-11-06T01:30:00Z', fakeRenderer); // 20:30 EST, 5 Nov
    return { sms, result: await dispatchLoopMessage(job, ports) };
  }

  it("a Florida parent's own verified number starts the floor at 20:00 through the shipped ports", async () => {
    const { sms, result } = await easternAt2030('+13055550100');
    expect(result.legs).toEqual([{ channel: 'sms', outcome: 'sent' }]);
    expect(sms.calls).toHaveLength(1);
  });

  it('control: a New York parent at the same instant is not held by the floor', async () => {
    const { sms, result } = await easternAt2030('+12125550100');
    expect(result.legs).toEqual([{ channel: 'sms', outcome: 'sent' }]);
    expect(sms.calls).toHaveLength(1);
  });
});
