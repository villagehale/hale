import { resetProviderCircuits } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { servedCallsThisTurn, traceAnthropic, withLlmContext } from '~/lib/analytics/llm-trace';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { createFastReplyClient } from './fast-reply';
import { productionChannelCoachPorts } from './runtime';

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
}, 120_000);

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  resetProviderCircuits();
});

describe('coach turn serve telemetry', () => {
  it('records the serving provider, model, latency, and failover outcome on the coach run', async () => {
    const family = await seedFamily(db.database, 'Coach Serve Family');
    const served = Symbol.for('hale.servedRoute');
    let calls = 0;
    const traced = traceAnthropic(
      {
        messages: {
          create: async (_params: unknown) => {
            calls += 1;
            if (calls === 1) {
              const failure = Object.assign(new Error('timed out'), {
                name: 'APIConnectionTimeoutError',
              });
              Object.defineProperty(failure, served, {
                value: { provider: 'gemini', model: 'gemini-4-hydrogen' },
              });
              throw failure;
            }
            const message = {
              model: 'us.anthropic.claude-sonnet-4-6',
              content: [{ type: 'text', text: 'Saturday swim is at 9.' }],
              usage: { input_tokens: 4, output_tokens: 8 },
            };
            Object.defineProperty(message, served, {
              value: { provider: 'bedrock', model: 'us.anthropic.claude-sonnet-4-6' },
            });
            return message;
          },
        },
      },
      { stage: 'coach' },
      null,
    );

    const ports = productionChannelCoachPorts(db.database);
    await withLlmContext({ stage: 'coach', familyId: family.familyId }, async () => {
      await expect(
        traced.messages.create({
          model: 'gemini-4-hydrogen',
          max_tokens: 16,
          messages: [{ role: 'user', content: 'swim?' }],
        } as never),
      ).rejects.toThrow(/timed out/);
      await traced.messages.create({
        model: 'gemini-4-hydrogen',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'swim?' }],
      } as never);
      expect(servedCallsThisTurn().at(-1)).toMatchObject({
        provider: 'bedrock',
        model: 'us.anthropic.claude-sonnet-4-6',
      });
      await ports.recordRun({
        familyId: family.familyId,
        agentName: 'coach-channel-sms',
        status: 'completed',
        latencyMs: 640,
        promptTokens: 4,
        completionTokens: 8,
        costUsd: 0.001,
        promptCacheHit: false,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        langfuseTraceId: null,
        modelUsed: 'gemini-4-hydrogen',
      });
    });

    const [row] = await db.database
      .select({
        servedProvider: schema.agentRuns.servedProvider,
        servedModel: schema.agentRuns.servedModel,
        servedCalls: schema.agentRuns.servedCalls,
        latencyMs: schema.agentRuns.latencyMs,
      })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.familyId, family.familyId));

    expect(row?.servedProvider).toBe('bedrock');
    expect(row?.servedModel).toBe('us.anthropic.claude-sonnet-4-6');
    expect(row?.latencyMs).toBe(640);
    expect(row?.servedCalls).toEqual([
      expect.objectContaining({
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        outcome: 'failed',
      }),
      expect.objectContaining({
        provider: 'bedrock',
        model: 'us.anthropic.claude-sonnet-4-6',
        outcome: 'failover',
      }),
    ]);
  });

  it('records Bedrock as the serving provider after a Gemini fast-reply timeout', async () => {
    const family = await seedFamily(db.database, 'Coach Failover Family');
    const sonnet = 'us.anthropic.claude-sonnet-4-6';
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (href.includes('generativelanguage.googleapis.com')) {
        return await new Promise<Response>((_, reject) => {
          const fail = () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) fail();
          else init?.signal?.addEventListener('abort', fail, { once: true });
        });
      }
      return new Response(
        JSON.stringify({
          id: 'msg_bedrock',
          type: 'message',
          role: 'assistant',
          model: sonnet,
          content: [{ type: 'text', text: 'Saturday swim is at 9.' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 8 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    const client = createFastReplyClient({
      env: {
        GEMINI_API_KEY: 'AQ.test',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
        BEDROCK_FAILOVER_MODEL: sonnet,
      },
      fetch: fetchImpl,
      timeout: 200,
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ports = productionChannelCoachPorts(db.database);
    try {
      await withLlmContext({ stage: 'coach', familyId: family.familyId }, async () => {
        await client.messages.create({
          model: 'gemini-4-hydrogen',
          max_tokens: 16,
          messages: [{ role: 'user', content: 'swim?' }],
        });
        expect(servedCallsThisTurn().at(-1)).toMatchObject({
          provider: 'bedrock',
          model: sonnet,
          outcome: 'failover',
        });
        await ports.recordRun({
          familyId: family.familyId,
          agentName: 'coach-channel-sms',
          status: 'completed',
          latencyMs: 640,
          promptTokens: 1,
          completionTokens: 8,
          costUsd: 0.001,
          promptCacheHit: false,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          langfuseTraceId: null,
          modelUsed: 'gemini-4-hydrogen',
        });
      });
    } finally {
      error.mockRestore();
    }

    const [row] = await db.database
      .select({
        servedProvider: schema.agentRuns.servedProvider,
        servedModel: schema.agentRuns.servedModel,
        servedCalls: schema.agentRuns.servedCalls,
      })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.familyId, family.familyId));

    expect(row?.servedProvider).toBe('bedrock');
    expect(row?.servedModel).toBe(sonnet);
    expect(row?.servedCalls).toEqual([
      expect.objectContaining({
        provider: 'bedrock',
        model: sonnet,
        outcome: 'failover',
        httpStatus: null,
        errorKind: 'APIConnectionTimeoutError',
        timeoutReason: 'attempt_timeout',
        geminiRetry: true,
      }),
    ]);
    expect(row?.servedCalls?.[0]?.latencyMs).toEqual(expect.any(Number));
  });
});
