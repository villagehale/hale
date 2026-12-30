import { readFileSync } from 'node:fs';
import type Anthropic from '@anthropic-ai/sdk';
import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import {
  rememberWorkstreamTurn,
  workstreamExtractClient,
  workstreamExtractEnv,
} from './workstream-extract';
import { WORKSTREAMS_ENABLED_ENV } from './workstreams';

/**
 * Request mechanics at the extract client port (rule #8). The fake fails or
 * returns a structured payload. It does not stand in for the model's judgement.
 */

const NOW = new Date('2026-08-12T15:00:00.000Z');
const OPEN_SWIM = {
  ops: [
    {
      action: 'open',
      title: 'Saturday swim',
      status: 'waiting_on_parent',
      nextStep: 'parent has not picked',
    },
  ],
};

function usage(): Anthropic.Usage {
  return {
    input_tokens: 20,
    output_tokens: 20,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
    server_tool_use: null,
  };
}

function timeoutError(): Error {
  const err = new Error('Request timed out.');
  err.name = 'APIConnectionTimeoutError';
  return err;
}

function scriptedClient(script: Array<'timeout' | 'fail' | unknown>): {
  client: AgentClient;
  calls: () => number;
} {
  let calls = 0;
  const client = {
    messages: {
      create: async () => {
        const step = script[calls] ?? script[script.length - 1];
        calls += 1;
        if (step === 'timeout') throw timeoutError();
        if (step === 'fail') throw new Error('gemini unavailable');
        return {
          id: 'msg-tool',
          type: 'message',
          role: 'assistant',
          model: 'gemini-4-hydrogen',
          stop_reason: 'end_turn',
          stop_sequence: null,
          content: [{ type: 'text', text: JSON.stringify(step) }],
          usage: usage(),
        } as Anthropic.Message;
      },
    },
  } as unknown as AgentClient;
  return { client, calls: () => calls };
}

async function workstreamCount(database: TestDb['database'], familyId: string): Promise<number> {
  const rows = await database
    .select({ id: schema.familyWorkstreams.id })
    .from(schema.familyWorkstreams)
    .where(eq(schema.familyWorkstreams.familyId, familyId));
  return rows.length;
}

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.stubEnv(WORKSTREAMS_ENABLED_ENV, 'true');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('workstream extract Gemini retry', () => {
  it('pins the extract route to Gemini and turns failover off', () => {
    expect(
      workstreamExtractEnv({ MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:x' }),
    ).toMatchObject({
      MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-4-hydrogen',
    });
    const src = readFileSync(new URL('./workstream-extract.ts', import.meta.url), 'utf8');
    expect(src).toContain('failover: false');
    expect(src).not.toContain('modelConfigured');
  });

  it('returns no client when the Gemini key is absent, even if Bedrock keys exist', () => {
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'bedrock-test');
    vi.stubEnv('BEDROCK_AWS_ACCESS_KEY_ID', 'bedrock-test');
    expect(workstreamExtractClient()).toBeNull();
  });

  it('stores the first successful Gemini extraction', async () => {
    const { familyId } = await seedFamily(db.database, 'First ok');
    const scripted = scriptedClient([OPEN_SWIM]);
    const result = await rememberWorkstreamTurn({
      database: db.database,
      familyId,
      parentText: 'Can you find a Saturday swim?',
      haleText: 'Three options.',
      provenance: 'msg-first-ok',
      now: NOW,
      client: scripted.client,
    });
    expect(result.skipped).toBeUndefined();
    expect(result.applied[0]).toMatchObject({ outcome: 'opened', status: 'waiting_on_parent' });
    expect(scripted.calls()).toBe(1);
    expect(await workstreamCount(db.database, familyId)).toBe(1);
  });

  it('retries Gemini once after a timeout and stores the retry', async () => {
    const { familyId } = await seedFamily(db.database, 'Retry ok');
    const scripted = scriptedClient(['timeout', OPEN_SWIM]);
    const result = await rememberWorkstreamTurn({
      database: db.database,
      familyId,
      parentText: 'Can you find a Saturday swim?',
      haleText: 'Three options.',
      provenance: 'msg-retry-ok',
      now: NOW,
      client: scripted.client,
    });
    expect(result.skipped).toBeUndefined();
    expect(result.applied[0]).toMatchObject({ outcome: 'opened' });
    expect(scripted.calls()).toBe(2);
    expect(await workstreamCount(db.database, familyId)).toBe(1);
  });

  it('fails closed after two Gemini misses, logs the reason, and writes nothing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { familyId } = await seedFamily(db.database, 'Both fail');
    const scripted = scriptedClient(['timeout', 'timeout']);
    await expect(
      rememberWorkstreamTurn({
        database: db.database,
        familyId,
        parentText: 'Can you find a Saturday swim?',
        haleText: 'Three options.',
        provenance: 'msg-both-fail',
        now: NOW,
        client: scripted.client,
      }),
    ).resolves.toEqual({ applied: [], skipped: 'extract_failed' });
    expect(scripted.calls()).toBe(2);
    expect(await workstreamCount(db.database, familyId)).toBe(0);
    expect(error).toHaveBeenCalledWith(
      { skipped: 'extract_failed', reason: 'timeout', retried: true },
      'workstream extract failed',
    );
  });

  it('does not write a second row when the same turn is extracted again', async () => {
    const { familyId } = await seedFamily(db.database, 'Idempotent');
    const first = scriptedClient([OPEN_SWIM]);
    const opened = await rememberWorkstreamTurn({
      database: db.database,
      familyId,
      parentText: 'Can you find a Saturday swim?',
      haleText: 'Three options.',
      provenance: 'msg-same-turn',
      now: NOW,
      client: first.client,
    });
    expect(opened.applied[0]).toMatchObject({ outcome: 'opened' });
    const second = scriptedClient([OPEN_SWIM]);
    await expect(
      rememberWorkstreamTurn({
        database: db.database,
        familyId,
        parentText: 'Can you find a Saturday swim?',
        haleText: 'Three options.',
        provenance: 'msg-same-turn',
        now: NOW,
        client: second.client,
      }),
    ).resolves.toEqual({ applied: [], skipped: 'already_applied' });
    expect(second.calls()).toBe(0);
    expect(await workstreamCount(db.database, familyId)).toBe(1);
  });
});
