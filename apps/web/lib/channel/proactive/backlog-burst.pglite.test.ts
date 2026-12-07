import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeTransport } from '~/lib/channel/intake/transport';
import type { OutboundGatePorts } from '~/lib/channel/outbound-gate';
import { threadProactiveMessage } from '~/lib/channel/thread';
import { fulfillCommitment } from '~/lib/commitments/ledger';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import type { WriterResult } from './compose';
import type { DecideResult, DeciderDecision } from './decide';
import { type CandidateDraft, handOffProactive } from './queue';
import { type ProactiveReviewDeps, runProactiveReview } from './review';
import type { FamilySnapshot } from './snapshot';
import {
  DECIDER_TOOL_SCHEMA,
  DECIDER_TOOL_SCHEMA_BATCH,
  type ToolCandidate,
  parseDeciderDecision,
} from './tools';

/**
 * 2026-12-07 · a founder's line got one 2,005-character text of ten sweep-written lines at
 * 05:23 HST. The decider had held the family's queue as one batch, re-held it for three
 * weeks, and the hold ran out at 10:00 Toronto. On send_now every line was joined as
 * written: three Croque Matin reminders from different weeks, a dinner booked for a
 * Wednesday that had passed, two check-backs about the same haircut, a Chinese find, each
 * line still saying "today" about the day it was queued. The decider never saw the words
 * or the age, so it could not tell.
 *
 * The fixture is that queue, with a fake family. The decider and writer are ports: their
 * judgment is graded with real models in apps/worker/evals. This file owns what the review
 * DOES with the batch: what the decider is shown, what it may drop, and that one written
 * text leaves.
 */

const TZ = 'America/Toronto';
/** The review that sent the burst: 2026-12-07 10:23 Toronto. */
const BURST_REVIEW = new Date('2026-12-07T15:23:06.212Z');
/** The hold the decider placed on 2026-11-30 for the whole queue. */
const HELD_UNTIL = new Date('2026-12-07T15:00:00.000Z');
const PHONE = '+15555550123';
const WRITTEN = 'Quick one: how did the haircut go?';

interface Line {
  key: string;
  kind: 'email_alert' | 'followup' | 'activity_followup';
  templateKey: string;
  queuedAt: string;
  what: string;
}

const BACKLOG: Line[] = [
  {
    key: 'email_alert:conn:msg-croque-1',
    kind: 'email_alert',
    templateKey: 'connector:email_alert',
    queuedAt: '2026-11-19T14:29:56Z',
    what: 'Heads up, your Google Calendar reminder came in this morning: Croque Matin is today from 10 to 11 AM at the Georgetown Branch, 9 Church Street.',
  },
  {
    key: 'email_alert:conn:msg-skate-1',
    kind: 'email_alert',
    templateKey: 'connector:email_alert',
    queuedAt: '2026-11-19T15:00:30Z',
    what: "Heads up, your Google Calendar sent a reminder this morning that Mia's Parent & Tot Skate is today, 10:30 to 11:20 AM at Mold-Masters SportsPlex.",
  },
  {
    key: 'email_alert:conn:msg-dinner',
    kind: 'email_alert',
    templateKey: 'connector:email_alert',
    queuedAt: '2026-11-19T15:36:04Z',
    what: "Got a booking email from Eventbrite this morning: you're all set for the EarlyON Holiday Dinner on Wednesday, Dec 2 at 5:00 PM. Want me to add it to the calendar?",
  },
  {
    key: 'followup:activity:kidscut',
    kind: 'followup',
    templateKey: 'followup:activity',
    queuedAt: '2026-11-19T21:17:46Z',
    what: 'How did KidsCut with Anyone go? Hope it was an easy one!',
  },
  {
    key: 'followup:activity:haircut',
    kind: 'followup',
    templateKey: 'followup:activity',
    queuedAt: '2026-11-20T13:17:48Z',
    what: 'Hey! How did the kids haircut go?',
  },
  {
    key: 'email_alert:conn:msg-storytime-1',
    kind: 'email_alert',
    templateKey: 'connector:email_alert',
    queuedAt: '2026-11-20T14:30:10Z',
    what: 'Heads up, your Google Calendar reminded you this morning that Gellert Family Storytime is at 10 AM today at the Gellert Centre.',
  },
  {
    key: 'activity_followup:gymnastics',
    kind: 'activity_followup',
    templateKey: 'activity_followup:kept',
    queuedAt: '2026-11-21T13:18:52Z',
    what: 'Halton Hills Gymnastics Centre 的亲子班(18个月至3岁11个月,家长陪同,30分钟), 冬季班1月2日至4月1日上课。',
  },
  {
    key: 'email_alert:conn:msg-storytime-2',
    kind: 'email_alert',
    templateKey: 'connector:email_alert',
    queuedAt: '2026-11-21T14:30:26Z',
    what: 'Heads up, your Google Calendar reminder this morning says Family Storytime is today at 10 AM at the Georgetown Branch.',
  },
  {
    key: 'email_alert:conn:msg-skate-2',
    kind: 'email_alert',
    templateKey: 'connector:email_alert',
    queuedAt: '2026-11-24T15:00:03Z',
    what: 'Parent & Tot Skate starts at 10:30 this morning at Mold-Masters SportsPlex and runs until 11:20.',
  },
  {
    key: 'email_alert:conn:msg-croque-2',
    kind: 'email_alert',
    templateKey: 'connector:email_alert',
    queuedAt: '2026-11-26T14:30:22Z',
    what: 'Heads up, your Google Calendar reminder this morning is for Croque Matin, today 10 to 11 AM at the Georgetown Branch.',
  },
];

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
  vi.unstubAllEnvs();
  const family = await seedFamily(db.database);
  familyId = family.familyId;
  parentUserId = family.parentUserId;
  await db.database
    .update(schema.users)
    .set({ timezone: TZ })
    .where(eq(schema.users.id, parentUserId));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** The queue as it stood at 05:22 HST: every line held, as one batch, until 10:00 Toronto. */
async function seedBacklog(over: Partial<CandidateDraft> = {}): Promise<Map<string, string>> {
  vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
  await handOffProactive(
    db.database,
    BACKLOG.map((line) => ({
      familyId,
      parentUserId,
      kind: line.kind,
      category: line.kind,
      templateKey: line.templateKey,
      what: line.what,
      why: line.kind,
      sourceUrl: null,
      worthlessAfter: null,
      parentRequested: false,
      dedupeKey: line.key,
      ...over,
    })),
    'candidate',
  );
  vi.stubEnv('PROACTIVE_CADENCE', 'live');
  const ids = new Map<string, string>();
  for (const line of BACKLOG) {
    await db.database
      .update(schema.proactiveCandidates)
      .set({
        status: 'held',
        decision: 'hold',
        reason: 'The parent is travelling; look again next week.',
        holdUntil: HELD_UNTIL,
        createdAt: new Date(line.queuedAt),
        decidedAt: new Date('2026-11-30T15:23:12Z'),
      })
      .where(eq(schema.proactiveCandidates.dedupeKey, line.key));
    const [row] = await db.database
      .select({ id: schema.proactiveCandidates.id })
      .from(schema.proactiveCandidates)
      .where(eq(schema.proactiveCandidates.dedupeKey, line.key));
    ids.set(line.key, row?.id as string);
  }
  return ids;
}

const openGate = (): OutboundGatePorts => ({
  channelEnrolled: async () => true,
  watchConsentGranted: async () => true,
  countProactiveSends: async () => 0,
  proactiveSentSince: async () => true,
  parentTimeZone: async () => TZ,
});

function harness(decision: (snapshot: FamilySnapshot) => DeciderDecision) {
  const transport = new FakeTransport();
  const state = {
    transport,
    snapshots: [] as FamilySnapshot[],
    written: [] as ToolCandidate[][],
    localNows: [] as Array<string | null | undefined>,
    deps: {} as ProactiveReviewDeps,
  };
  state.deps = {
    client: null,
    transport,
    decide: async ({ snapshot }): Promise<DecideResult> => {
      state.snapshots.push(snapshot);
      return { decision: decision(snapshot), skipped: null };
    },
    compose: async ({ items, localNow }): Promise<WriterResult> => {
      state.written.push([...items]);
      state.localNows.push(localNow);
      return { message: WRITTEN };
    },
    buildGate: openGate,
    resolveSendablePhone: async () => PHONE,
    lineHold: async () => null,
    loadRecipients: async () => [{ parentUserId, timeZone: TZ, role: 'primary_parent' }],
    outboundTarget: async () => ({ channel: 'legacy' }),
    threadMessage: threadProactiveMessage,
    fulfillCommitment,
    recheckOpenAsk: async () => ({ verdict: 'owed', timeZone: TZ }),
    page: async () => 'paged',
  } as ProactiveReviewDeps;
  return state;
}

const sendEverything = (snapshot: FamilySnapshot): DeciderDecision => ({
  reason: 'The hold is over and nothing here is unwanted.',
  action: 'send_now',
  itemIds: snapshot.candidates.map((candidate) => candidate.id),
  holdUntil: null,
  frequencyPreference: null,
});

async function rows() {
  return db.database
    .select()
    .from(schema.proactiveCandidates)
    .where(eq(schema.proactiveCandidates.familyId, familyId));
}

async function audits(action: string) {
  return db.database
    .select()
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.familyId, familyId), eq(schema.auditLog.actionTaken, action)));
}

describe('the 2026-12-07 backlog burst', () => {
  it('repro, batch writer off: the decider sees no words or age, and every line is joined as written', async () => {
    await seedBacklog();
    const h = harness(sendEverything);

    await runProactiveReview(db.database, h.deps, BURST_REVIEW);

    const [snapshot] = h.snapshots;
    expect(snapshot?.candidates).toHaveLength(BACKLOG.length);
    for (const offered of snapshot?.candidates ?? []) {
      expect(offered).not.toHaveProperty('what');
      expect(offered).not.toHaveProperty('queuedAt');
    }
    expect(h.written).toEqual([]);
    const bodies = h.transport.bodies();
    expect(bodies).toHaveLength(1);
    const paragraphs = (bodies[0] ?? '').split('\n\n');
    expect(paragraphs.slice(0, BACKLOG.length)).toEqual(BACKLOG.map((line) => line.what));
    expect((await rows()).every((row) => row.status === 'sent')).toBe(true);
  });

  describe('batch writer on', () => {
    beforeEach(() => {
      vi.stubEnv('PROACTIVE_BATCH_WRITER_ENABLED', 'true');
    });

    it('shows the decider each line and when it was queued', async () => {
      await seedBacklog();
      const h = harness(sendEverything);

      await runProactiveReview(db.database, h.deps, BURST_REVIEW);

      const offered = h.snapshots[0]?.candidates ?? [];
      expect(
        offered.map((candidate) => ({ what: candidate.what, queuedAt: candidate.queuedAt })),
      ).toEqual(
        BACKLOG.map((line) => ({
          what: line.what,
          queuedAt: new Date(line.queuedAt).toISOString(),
        })),
      );
    });

    it('drops what the decider names stale or a repeat, and writes the rest as one text', async () => {
      const ids = await seedBacklog();
      const keep = ids.get('followup:activity:haircut') as string;
      const h = harness((snapshot) => ({
        reason: 'Every reminder was for a day that has passed; one haircut check-back is left.',
        action: 'send_now',
        itemIds: [keep],
        holdUntil: null,
        frequencyPreference: null,
        dropItemIds: snapshot.candidates.map((c) => c.id).filter((id) => id !== keep),
      }));

      const summary = await runProactiveReview(db.database, h.deps, BURST_REVIEW);

      expect(summary).toMatchObject({ sent: 1 });
      expect(h.transport.bodies()).toEqual([WRITTEN]);
      expect(h.written).toHaveLength(1);
      expect(h.written[0]?.map((item) => item.id)).toEqual([keep]);
      expect(h.localNows[0]).toMatch(/10:23 AM America\/Toronto/);
      const after = await rows();
      expect(after.find((row) => row.id === keep)).toMatchObject({ status: 'sent' });
      const dropped = after.filter((row) => row.id !== keep);
      expect(dropped).toHaveLength(BACKLOG.length - 1);
      for (const row of dropped) {
        expect(row).toMatchObject({ status: 'dropped', reason: 'stale_or_repeat', what: '' });
      }
      const [skipped] = await audits('proactive_cadence_skipped');
      expect(skipped?.after).toMatchObject({ reason: 'stale_or_repeat' });
      expect((skipped?.after as { itemIds: string[] }).itemIds).toHaveLength(BACKLOG.length - 1);
      const [decided] = await audits('proactive_cadence_decision');
      expect((decided?.after as { dropped: string[] }).dropped).toHaveLength(BACKLOG.length - 1);
    });

    it('writes sweep lines with the rest: one writer call and one text, never the lines joined', async () => {
      await seedBacklog();
      const h = harness(sendEverything);

      await runProactiveReview(db.database, h.deps, BURST_REVIEW);

      expect(h.written).toHaveLength(1);
      expect(h.written[0]?.map((item) => item.what)).toEqual(BACKLOG.map((line) => line.what));
      expect(h.transport.bodies()).toEqual([WRITTEN]);
    });

    it('does not drop what the parent asked for on the decider word alone', async () => {
      await seedBacklog({ parentRequested: true });
      const h = harness((snapshot) => ({
        reason: 'All of these have passed.',
        action: 'drop',
        itemIds: [],
        holdUntil: null,
        frequencyPreference: null,
        dropItemIds: snapshot.candidates.map((c) => c.id),
      }));

      await runProactiveReview(db.database, h.deps, BURST_REVIEW);

      expect(h.transport.bodies()).toEqual([]);
      expect((await rows()).every((row) => row.status === 'held')).toBe(true);
    });
  });
});

describe('the batch decider schema', () => {
  it('asks for drop_item_ids only in the batch schema', () => {
    expect(DECIDER_TOOL_SCHEMA.required).not.toContain('drop_item_ids');
    expect(DECIDER_TOOL_SCHEMA_BATCH.required).toContain('drop_item_ids');
  });

  it('never drops an id it also sends', () => {
    const parsed = parseDeciderDecision({
      reason: 'One is current.',
      action: 'send_now',
      item_ids: ['a'],
      hold_until: null,
      frequency_direction: null,
      frequency_note: null,
      drop_item_ids: ['a', 'b'],
    });
    expect(parsed?.dropItemIds).toEqual(['b']);
    expect(
      parseDeciderDecision({
        reason: 'x',
        action: 'hold',
        item_ids: [],
        hold_until: null,
        frequency_direction: null,
        frequency_note: null,
      }),
    ).not.toHaveProperty('dropItemIds');
  });
});
