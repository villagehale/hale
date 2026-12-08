import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeTransport } from '~/lib/channel/intake/transport';
import type { OutboundGatePorts } from '~/lib/channel/outbound-gate';
import { threadProactiveMessage } from '~/lib/channel/thread';
import { fulfillCommitment } from '~/lib/commitments/ledger';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { BURST_LINES, burstBubble } from './burst-lines';
import type { WriterResult } from './compose';
import type { DecideResult, DeciderDecision } from './decide';
import { type CandidateDraft, handOffProactive } from './queue';
import { type ProactiveReviewDeps, runProactiveReview } from './review';
import type { FamilySnapshot } from './snapshot';
import {
  DECIDER_TOOL_SCHEMA,
  DECIDER_TOOL_SCHEMA_BATCH,
  type ToolCandidate,
  boundedText,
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
 * DOES with the batch: what the decider is shown, what send time drops, and that the
 * 2,005-character join is not what leaves.
 */

const TZ = 'America/Toronto';
/** The review that sent the burst: 2026-12-07 10:23 Toronto. */
const BURST_REVIEW = new Date('2026-12-07T15:23:06.212Z');
/** The hold the decider placed on 2026-11-30 for the whole queue. */
const HELD_UNTIL = new Date('2026-12-07T15:00:00.000Z');
const PHONE = '+15555550123';
const WRITTEN = 'Quick one: how did the haircut go?';
/** What the port returns for the Chinese class note. Not a template the send path stores. */
const GYM_LINE = 'Halton Hills has a parent-and-tot class from January.';
const HAIRCUT = 'Hey! How did the kids haircut go?';

const BACKLOG = BURST_LINES;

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

function defaultMessage(items: readonly ToolCandidate[]): string {
  const [only] = items;
  if (items.length === 1 && only && /[\u4e00-\u9fff]/.test(only.what)) return GYM_LINE;
  return WRITTEN;
}

function harness(
  decision: (snapshot: FamilySnapshot) => DeciderDecision,
  messageFor: (items: readonly ToolCandidate[]) => string = defaultMessage,
) {
  const transport = new FakeTransport();
  const state = {
    transport,
    snapshots: [] as FamilySnapshot[],
    written: [] as ToolCandidate[][],
    localNows: [] as Array<string | null | undefined>,
    languages: [] as Array<string | null | undefined>,
    deps: {} as ProactiveReviewDeps,
  };
  state.deps = {
    client: null,
    transport,
    decide: async ({ snapshot }): Promise<DecideResult> => {
      state.snapshots.push(snapshot);
      return { decision: decision(snapshot), skipped: null };
    },
    compose: async ({ items, localNow, language }): Promise<WriterResult> => {
      state.written.push([...items]);
      state.localNows.push(localNow);
      state.languages.push(language);
      return { message: messageFor(items) };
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

interface SeedLine {
  key: string;
  kind: 'email_alert' | 'followup' | 'activity_followup';
  templateKey: string;
  queuedAt: string;
  what: string;
}

/** A held queue whose clock has already run out, so this review may send it. */
async function seedQueue(lines: readonly SeedLine[]): Promise<void> {
  vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
  await handOffProactive(
    db.database,
    lines.map((line) => ({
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
    })),
    'candidate',
  );
  vi.stubEnv('PROACTIVE_CADENCE', 'live');
  for (const line of lines) {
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
  }
}

describe('the 2026-12-07 backlog burst', () => {
  it('sends the haircut and an English class note, and not the 2005-character join', async () => {
    await seedBacklog();
    const h = harness(sendEverything);

    const summary = await runProactiveReview(db.database, h.deps, BURST_REVIEW);

    const [snapshot] = h.snapshots;
    expect(snapshot?.candidates).toHaveLength(BACKLOG.length);
    for (const offered of snapshot?.candidates ?? []) {
      expect(offered).not.toHaveProperty('what');
      expect(offered).not.toHaveProperty('queuedAt');
    }
    expect(summary).toMatchObject({ sent: 2, dropped: 8 });
    expect(h.written).toHaveLength(1);
    expect(h.written[0]?.map((item) => item.what)).toEqual([
      BACKLOG.find((line) => line.key === 'activity_followup:gymnastics')?.what,
    ]);
    expect(h.languages).toEqual(['en']);
    const bodies = h.transport.bodies();
    expect(bodies).toEqual([HAIRCUT, GYM_LINE]);
    expect(bodies.join('\n\n')).not.toBe(burstBubble());
    for (const body of bodies) {
      expect(body).not.toMatch(/\p{Script=Han}/u);
      expect(body).not.toContain('Dec 2');
      expect(body).not.toContain('Want me to add it');
      expect(body).not.toContain('Croque');
      expect(body).not.toContain('Storytime');
      expect(body).not.toContain('Heads up');
    }
    const after = await rows();
    const byKey = new Map(after.map((row) => [row.dedupeKey, row]));
    expect(byKey.get('followup:activity:haircut')).toMatchObject({ status: 'sent' });
    expect(byKey.get('activity_followup:gymnastics')).toMatchObject({ status: 'sent' });
    expect(byKey.get('followup:activity:kidscut')).toMatchObject({
      status: 'dropped',
      reason: 'repeat_event',
      what: '',
    });
    for (const line of BACKLOG.filter((item) => item.kind === 'email_alert')) {
      expect(byKey.get(line.key)).toMatchObject({
        status: 'dropped',
        reason: 'past_event',
        what: '',
      });
    }
  });

  it('does not send a class note the writer returned in another script', async () => {
    const chinese = BACKLOG.find((line) => line.key === 'activity_followup:gymnastics')?.what ?? '';
    await seedBacklog();
    const h = harness(sendEverything, () => chinese);

    await runProactiveReview(db.database, h.deps, BURST_REVIEW);

    expect(h.transport.bodies()).toEqual([HAIRCUT]);
    const after = await rows();
    expect(after.find((row) => row.dedupeKey === 'activity_followup:gymnastics')).toMatchObject({
      status: 'held',
      reason: 'unvoiced:wrong_language',
    });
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
          what: boundedText(line.what),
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

    it('writes the lines still going out as one text, never the ten joined', async () => {
      await seedBacklog();
      const h = harness(sendEverything);

      await runProactiveReview(db.database, h.deps, BURST_REVIEW);

      expect(h.written).toHaveLength(1);
      expect(h.written[0]?.map((item) => item.what)).toEqual([
        HAIRCUT,
        BACKLOG.find((line) => line.key === 'activity_followup:gymnastics')?.what,
      ]);
      expect(h.transport.bodies()).toEqual([WRITTEN]);
      expect(h.transport.bodies()[0]).not.toBe(burstBubble());
    });

    it('does not send a writer text that stacks the calendar openers', async () => {
      await seedBacklog();
      const h = harness(sendEverything, () => burstBubble());

      await runProactiveReview(db.database, h.deps, BURST_REVIEW);

      expect(h.transport.bodies()).toEqual([HAIRCUT]);
      expect(h.transport.bodies()[0]).not.toContain('Heads up');
      const after = await rows();
      expect(after.find((row) => row.dedupeKey === 'activity_followup:gymnastics')).toMatchObject({
        status: 'held',
        reason: 'unvoiced:stacked_openers',
      });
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

  it('sends two current storytimes as two bubbles', async () => {
    const gellert =
      'Heads up, your Google Calendar reminder this morning says Family Storytime is today at 10 AM at the Gellert Centre.';
    const branch =
      'Heads up, your Google Calendar reminder this morning says Family Storytime is today at 10 AM at the Georgetown Branch.';
    await seedQueue([
      {
        key: 'email_alert:current:gellert',
        kind: 'email_alert',
        templateKey: 'connector:email_alert',
        queuedAt: '2026-12-07T14:00:00Z',
        what: gellert,
      },
      {
        key: 'email_alert:current:branch',
        kind: 'email_alert',
        templateKey: 'connector:email_alert',
        queuedAt: '2026-12-07T14:30:00Z',
        what: branch,
      },
    ]);
    const h = harness(sendEverything);

    await runProactiveReview(db.database, h.deps, BURST_REVIEW);

    expect(h.written).toEqual([]);
    expect(h.transport.bodies()).toEqual([gellert, branch]);
    for (const body of h.transport.bodies()) {
      expect(body.match(/Heads up, your Google Calendar/g)).toHaveLength(1);
    }
  });

  it('holds the oldest current line once a send is past three', async () => {
    const lines: SeedLine[] = ['Alpha', 'Beta', 'Gamma', 'Delta'].map((name, index) => ({
      key: `email_alert:current:${name.toLowerCase()}`,
      kind: 'email_alert' as const,
      templateKey: 'connector:email_alert',
      queuedAt: new Date(Date.UTC(2026, 11, 7, 14, index)).toISOString(),
      what: `${name} club meets Thursday at the hall.`,
    }));
    await seedQueue(lines);
    const h = harness(sendEverything);

    await runProactiveReview(db.database, h.deps, BURST_REVIEW);

    expect(h.written).toEqual([]);
    expect(h.transport.bodies()).toEqual([
      lines
        .slice(1)
        .map((line) => line.what)
        .join('\n\n'),
    ]);
    const after = await rows();
    expect(after.find((row) => row.dedupeKey === 'email_alert:current:alpha')).toMatchObject({
      status: 'held',
      reason: 'batch_cap',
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
