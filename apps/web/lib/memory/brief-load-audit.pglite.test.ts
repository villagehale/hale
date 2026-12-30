import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findReplyNotJudged } from '~/lib/channel/coach/find-reasoning-judge';
import { channelCoachRuntime, productionChannelCoachPorts } from '~/lib/channel/coach/runtime';
import { loadAgentContext } from '~/lib/coach/context';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { assembleMemoryBrief, renderedFactIdsOf } from './brief';
import { COACH_MEMORY_BRIEF_LOADED, recordCoachMemoryBriefLoad } from './brief-load-audit';

/**
 * VIL-977. The brief bytes stay what they were, and each coach turn writes one
 * audit row of the family_memory_facts ids that brief rendered.
 */

const NOW = new Date('2026-12-15T16:00:00.000Z');
const FAMILY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FACT_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FACT_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const FACT_C = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const TURN_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const CONVERSATION_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const MODEL_ANSWER = 'Outdoor play still fits this afternoon.';

/** Brief assembled for this fixture family on main, before ids were audited. */
const BRIEF_BEFORE = {
  status: 'ok',
  text: 'memory_brief status=ok tz=UTC digest=unavailable facts_as_of=2026-12-03T12:00:00.000Z\npreferences: preference:outdoor_play=loves outdoor play (kind=enduring disposition=confirmed source=parent_message confidence=0.95 valid_from=2026-12-01); routine:saturday_swim=Saturday swim at 9 (kind=enduring disposition=confirmed source=parent_message confidence=0.9 valid_from=2026-12-02)\nlife: logistic:pickup_place=grandma does pickup (kind=enduring disposition=confirmed source=parent_message confidence=0.88 valid_from=2026-12-03)\nas_of=2026-12-15T16:00:00.000Z',
  asOf: '2026-12-15T16:00:00.000Z',
  digestFreshness: 'unavailable',
} as const;

let db: TestDb;
let parentUserId: string;

beforeAll(async () => {
  db = await createTestDb();
  ({ parentUserId } = await seedFamily(db.database, 'Brief Bytes Family', FAMILY_ID));
  await db.database.insert(schema.familyMemoryFacts).values([
    {
      id: FACT_A,
      familyId: FAMILY_ID,
      factType: 'preference',
      factKey: 'outdoor_play',
      factValue: { summary: 'loves outdoor play' },
      confidence: 0.95,
      validFrom: new Date('2026-12-01T12:00:00.000Z'),
      memoryKind: 'lasting',
      memorySource: 'parent_message',
      sourcedAt: new Date('2026-12-01T12:00:00.000Z'),
      sourceAudience: 'family',
    },
    {
      id: FACT_B,
      familyId: FAMILY_ID,
      factType: 'routine',
      factKey: 'saturday_swim',
      factValue: { summary: 'Saturday swim at 9' },
      confidence: 0.9,
      validFrom: new Date('2026-12-02T12:00:00.000Z'),
      memoryKind: 'lasting',
      memorySource: 'parent_message',
      sourcedAt: new Date('2026-12-02T12:00:00.000Z'),
      sourceAudience: 'family',
    },
    {
      id: FACT_C,
      familyId: FAMILY_ID,
      factType: 'logistic',
      factKey: 'pickup_place',
      factValue: { summary: 'grandma does pickup' },
      confidence: 0.88,
      validFrom: new Date('2026-12-03T12:00:00.000Z'),
      memoryKind: 'lasting',
      memorySource: 'parent_message',
      sourcedAt: new Date('2026-12-03T12:00:00.000Z'),
      sourceAudience: 'family',
    },
  ]);
}, 120_000);

afterAll(async () => {
  await db.close();
});

async function briefLoadRows() {
  return db.database
    .select({
      familyId: schema.auditLog.familyId,
      actionTaken: schema.auditLog.actionTaken,
      targetTable: schema.auditLog.targetTable,
      targetId: schema.auditLog.targetId,
      after: schema.auditLog.after,
    })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, FAMILY_ID),
        eq(schema.auditLog.actionTaken, COACH_MEMORY_BRIEF_LOADED),
      ),
    );
}

describe('memory brief load audit', () => {
  it('renders the fixture family brief to the same bytes as before the audit', async () => {
    const brief = await assembleMemoryBrief(db.database, FAMILY_ID, 'every_adult', NOW);
    expect(JSON.stringify(brief)).toBe(JSON.stringify(BRIEF_BEFORE));
    expect(Buffer.from(brief.text, 'utf8').equals(Buffer.from(BRIEF_BEFORE.text, 'utf8'))).toBe(
      true,
    );
    expect(brief.text).not.toContain(FACT_A);
    expect(brief.text).not.toContain(FACT_B);
    expect(brief.text).not.toContain(FACT_C);
  });

  it('writes the rendered fact ids and their count, once per turn', async () => {
    const context = await loadAgentContext(
      {
        familyId: FAMILY_ID,
        question: 'what should we do this afternoon?',
        intent: null,
        focusedChildId: null,
        transcript: [],
        sourceNote: null,
        readerUserId: parentUserId,
      },
      db.database,
      NOW,
    );
    const factIds = renderedFactIdsOf(context.memoryBrief) ?? [];
    expect(factIds).toEqual([FACT_A, FACT_B, FACT_C]);

    await recordCoachMemoryBriefLoad(db.database, {
      familyId: FAMILY_ID,
      turnId: TURN_ID,
      parentUserId,
      inGroup: false,
      now: NOW,
      factIds,
    });
    await recordCoachMemoryBriefLoad(db.database, {
      familyId: FAMILY_ID,
      turnId: TURN_ID,
      parentUserId,
      inGroup: false,
      now: NOW,
      factIds,
    });

    const rows = await briefLoadRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      familyId: FAMILY_ID,
      actionTaken: COACH_MEMORY_BRIEF_LOADED,
      targetTable: 'channel_messages',
      targetId: TURN_ID,
      after: {
        turnId: TURN_ID,
        factIds: [FACT_A, FACT_B, FACT_C],
        count: 3,
      },
    });
    expect(JSON.stringify(rows[0]?.after)).not.toContain('outdoor play');
    expect(JSON.stringify(rows[0]?.after)).not.toContain('grandma');
  });

  it('a coach turn writes the brief-load row for that inbound id', async () => {
    const turnId = '34343434-3434-4343-8343-343434343434';
    const result = await channelCoachRuntime({
      ...productionChannelCoachPorts(db.database),
      readFindTurn: async () => ({ findTurn: false, reason: 'not_find' }),
      judgeFindReply: findReplyNotJudged,
      loadForecast: async () => [],
      runAgent: async () => ({
        answer: MODEL_ANSWER,
        steps: 1,
        hitMaxSteps: false,
        truncatedRetries: 0,
        truncated: false,
        usage: {
          promptTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          completionTokens: 0,
        },
      }),
    }).respond(
      {
        familyId: FAMILY_ID,
        parentUserId,
        conversationId: CONVERSATION_ID,
        body: 'what should we do this afternoon?',
        now: NOW,
        standingQuestions: [],
        audience: 'direct',
        inboundChannelMessageId: turnId,
      },
      [],
    );
    expect(result.reply).toContain(MODEL_ANSWER);
    const rows = await db.database
      .select({ after: schema.auditLog.after, targetId: schema.auditLog.targetId })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.familyId, FAMILY_ID),
          eq(schema.auditLog.actionTaken, COACH_MEMORY_BRIEF_LOADED),
          eq(schema.auditLog.targetId, turnId),
        ),
      );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.after).toMatchObject({
      turnId,
      factIds: [FACT_A, FACT_B, FACT_C],
      count: 3,
    });
  });

  it('still returns the coach reply when the audit write fails', async () => {
    await db.exec(`
      create or replace function refuse_brief_load_audit() returns trigger as $$
      begin raise exception 'brief load audit refused'; end;
      $$ language plpgsql;
      create trigger refuse_brief_load_audit_trg before insert on audit_log
        for each row when (new.action_taken = 'coach_memory_brief_loaded')
        execute function refuse_brief_load_audit();
    `);
    try {
      const result = await channelCoachRuntime({
        ...productionChannelCoachPorts(db.database),
        readFindTurn: async () => ({ findTurn: false, reason: 'not_find' }),
        judgeFindReply: findReplyNotJudged,
        loadForecast: async () => [],
        runAgent: async () => ({
          answer: MODEL_ANSWER,
          steps: 1,
          hitMaxSteps: false,
          truncatedRetries: 0,
          truncated: false,
          usage: {
            promptTokens: 0,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
            completionTokens: 0,
          },
        }),
      }).respond(
        {
          familyId: FAMILY_ID,
          parentUserId,
          conversationId: CONVERSATION_ID,
          body: 'what should we do this afternoon?',
          now: NOW,
          standingQuestions: [],
          audience: 'direct',
          inboundChannelMessageId: '12121212-1212-4121-8121-121212121212',
        },
        [],
      );
      expect(result.reply).toContain(MODEL_ANSWER);
      const failedTurnRows = await db.database
        .select({ id: schema.auditLog.id })
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.familyId, FAMILY_ID),
            eq(schema.auditLog.actionTaken, COACH_MEMORY_BRIEF_LOADED),
            eq(schema.auditLog.targetId, '12121212-1212-4121-8121-121212121212'),
          ),
        );
      expect(failedTurnRows).toEqual([]);
    } finally {
      await db.exec(
        'drop trigger refuse_brief_load_audit_trg on audit_log; drop function refuse_brief_load_audit();',
      );
    }
  });
});
