import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordAgentRun } from '~/lib/agent-run';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
}, 120_000);

afterAll(async () => {
  await db.close();
});

async function readCacheColumns(id: string) {
  const [row] = await db.database
    .select({
      cacheReadTokens: schema.agentRuns.cacheReadTokens,
      cacheWriteTokens: schema.agentRuns.cacheWriteTokens,
    })
    .from(schema.agentRuns)
    .where(eq(schema.agentRuns.id, id));
  if (!row) throw new Error('agent_runs row not found');
  return row;
}

const BASE = {
  agentName: 'coach-channel-sms' as const,
  modelUsed: 'test-model',
  promptTokens: 150,
  completionTokens: 20,
  costUsd: 0.001,
  status: 'completed' as const,
};

describe('recordAgentRun — served provider', () => {
  it('stores the last served call and every call on the turn', async () => {
    const family = await seedFamily(db.database, 'Served Family');
    const id = await recordAgentRun(db.database, {
      ...BASE,
      familyId: family.familyId,
      modelUsed: 'claude-sonnet-5-5',
      servedCalls: [
        { provider: 'gemini', model: 'gemini-4-hydrogen' },
        { provider: 'bedrock', model: 'claude-haiku-4-5' },
      ],
    });
    const [row] = await db.database
      .select({
        modelUsed: schema.agentRuns.modelUsed,
        servedProvider: schema.agentRuns.servedProvider,
        servedModel: schema.agentRuns.servedModel,
        servedCalls: schema.agentRuns.servedCalls,
      })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, id));
    expect(row?.modelUsed).toBe('claude-sonnet-5-5');
    expect(row?.servedProvider).toBe('bedrock');
    expect(row?.servedModel).toBe('claude-haiku-4-5');
    expect(row?.servedCalls).toEqual([
      { provider: 'gemini', model: 'gemini-4-hydrogen' },
      { provider: 'bedrock', model: 'claude-haiku-4-5' },
    ]);
  });

  it('stores latency and failover outcome on each served call', async () => {
    const family = await seedFamily(db.database, 'Failover Family');
    const id = await recordAgentRun(db.database, {
      ...BASE,
      familyId: family.familyId,
      modelUsed: 'gemini-4-hydrogen',
      latencyMs: 640,
      servedCalls: [
        {
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          latencyMs: 200,
          outcome: 'failed',
        },
        {
          provider: 'bedrock',
          model: 'us.anthropic.claude-sonnet-4-6',
          latencyMs: 440,
          outcome: 'failover',
        },
      ],
    });
    const [row] = await db.database
      .select({
        servedProvider: schema.agentRuns.servedProvider,
        servedModel: schema.agentRuns.servedModel,
        servedCalls: schema.agentRuns.servedCalls,
        latencyMs: schema.agentRuns.latencyMs,
      })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, id));
    expect(row?.servedProvider).toBe('bedrock');
    expect(row?.servedModel).toBe('us.anthropic.claude-sonnet-4-6');
    expect(row?.latencyMs).toBe(640);
    expect(row?.servedCalls).toEqual([
      {
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        latencyMs: 200,
        outcome: 'failed',
      },
      {
        provider: 'bedrock',
        model: 'us.anthropic.claude-sonnet-4-6',
        latencyMs: 440,
        outcome: 'failover',
      },
    ]);
  });

  it('stores the failover reason on the served call', async () => {
    const family = await seedFamily(db.database, 'Failover Reason Family');
    const id = await recordAgentRun(db.database, {
      ...BASE,
      familyId: family.familyId,
      modelUsed: 'gemini-4-hydrogen',
      servedCalls: [
        {
          provider: 'bedrock',
          model: 'us.anthropic.claude-sonnet-4-6',
          latencyMs: 440,
          outcome: 'failover',
          httpStatus: 503,
          errorKind: 'InternalServerError',
          timeoutReason: null,
          geminiRetry: true,
        },
      ],
    });
    const [row] = await db.database
      .select({ servedCalls: schema.agentRuns.servedCalls })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, id));
    expect(row?.servedCalls).toEqual([
      {
        provider: 'bedrock',
        model: 'us.anthropic.claude-sonnet-4-6',
        latencyMs: 440,
        outcome: 'failover',
        httpStatus: 503,
        errorKind: 'InternalServerError',
        timeoutReason: null,
        geminiRetry: true,
      },
    ]);
  });

  it('stores NULL when the turn made no model call', async () => {
    const family = await seedFamily(db.database, 'Unserved Family');
    const id = await recordAgentRun(db.database, { ...BASE, familyId: family.familyId });
    const [row] = await db.database
      .select({
        servedProvider: schema.agentRuns.servedProvider,
        servedModel: schema.agentRuns.servedModel,
        servedCalls: schema.agentRuns.servedCalls,
      })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, id));
    expect(row?.servedProvider).toBeNull();
    expect(row?.servedModel).toBeNull();
    expect(row?.servedCalls).toBeNull();
  });
});

describe('recordAgentRun — prompt-cache tokens', () => {
  it('persists the cache read and write counts it is given', async () => {
    const family = await seedFamily(db.database, 'Cache Family');
    const id = await recordAgentRun(db.database, {
      ...BASE,
      familyId: family.familyId,
      cacheReadTokens: 400,
      cacheWriteTokens: 50,
    });
    const row = await readCacheColumns(id);
    expect(row.cacheReadTokens).toBe(400);
    expect(row.cacheWriteTokens).toBe(50);
  });

  it('stores NULL in both columns when the writer does not measure the cache', async () => {
    const family = await seedFamily(db.database, 'Unmeasured Family');
    const id = await recordAgentRun(db.database, { ...BASE, familyId: family.familyId });
    const row = await readCacheColumns(id);
    expect(row.cacheReadTokens).toBeNull();
    expect(row.cacheWriteTokens).toBeNull();
  });
});
