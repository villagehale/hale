import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import {
  INFERENCE_FAMILY_CONCURRENCY,
  INFERENCE_MAX_DURATION_S,
  type InferenceCronDeps,
  type InferenceResult,
  runInferenceCron,
} from './inference';

/**
 * VIL-992. The nightly inference sweep has to finish every family, stamp after the
 * attempt, stop cleanly before the wall, and put unreached families first next time.
 * The per-family agent is a stand-in: these tests prove the cron loop and the marks,
 * not model quality (rule #8). No live model call.
 */

let db: TestDb;
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-29T06:42:00.000Z');
const YESTERDAY = new Date(NOW.getTime() - DAY_MS);
const OK: InferenceResult = { steps: 1, hitMaxSteps: false, candidateRefusal: null };

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec('truncate table families cascade');
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

async function seedFamilies(n: number): Promise<string[]> {
  const result = await db.database.execute(
    sql`insert into families (display_name, province_or_state, created_at)
        select 'Family ' || g, 'ON', ${YESTERDAY.toISOString()}::timestamptz - (g || ' minutes')::interval
        from generate_series(1, ${n}) as g returning id`,
  );
  const rows = (Array.isArray(result) ? result : (result as { rows: { id: string }[] }).rows) as {
    id: string;
  }[];
  return rows.map((row) => row.id);
}

async function markAll(familyIds: string[], sweptAt: Date): Promise<void> {
  await db.database
    .insert(schema.familySweepMarks)
    .values(familyIds.map((familyId) => ({ familyId, sweep: 'inference' as const, sweptAt })));
}

async function marksByFamily(): Promise<Map<string, Date>> {
  const rows = await db.database
    .select()
    .from(schema.familySweepMarks)
    .where(eq(schema.familySweepMarks.sweep, 'inference'));
  return new Map(rows.map((row) => [row.familyId, row.sweptAt]));
}

function healthyClient(): AgentClient {
  return {
    messages: {
      create: vi.fn(async () => ({
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 1, output_tokens: 1 },
      })),
    },
  } as unknown as AgentClient;
}

function cronDeps(overrides: Partial<InferenceCronDeps> = {}): InferenceCronDeps {
  return {
    client: healthyClient(),
    synthesize: async () => ({ applied: false, families: 0, results: [] }),
    runFamily: async () => OK,
    ...overrides,
  } as InferenceCronDeps;
}

describe('runInferenceCron capacity and sweep marks (VIL-992)', () => {
  it('runs the route at the 800s wall the Pro plan allows', () => {
    const route = readFileSync(
      fileURLToPath(new URL('../../app/api/cron/inference/route.ts', import.meta.url)),
      'utf8',
    );
    expect(/export const maxDuration = (\d+);/.exec(route)?.[1]).toBe(
      String(INFERENCE_MAX_DURATION_S),
    );
    expect(INFERENCE_FAMILY_CONCURRENCY).toBe(2);
  });

  it('processes the 100-family cap with two families in flight', async () => {
    const ids = await seedFamilies(100);
    await markAll(ids, YESTERDAY);
    let inFlight = 0;
    let maxInFlight = 0;
    const seen = new Set<string>();

    const result = await runInferenceCron(
      db.database,
      cronDeps({
        runFamily: async (familyId) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          seen.add(familyId);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlight -= 1;
          return OK;
        },
      }),
      NOW,
    );

    expect(result.processed).toBe(100);
    expect(result.remaining).toBe(0);
    expect(seen.size).toBe(100);
    expect(maxInFlight).toBe(2);
    const marks = await marksByFamily();
    expect(marks.size).toBe(100);
    for (const id of ids) {
      expect(marks.get(id)?.toISOString()).toBe(NOW.toISOString());
    }
  });

  it('stamps a family only after that family is processed, including a failed attempt', async () => {
    const ids = await seedFamilies(3);
    await markAll(ids, YESTERDAY);
    const failedId = ids[1] as string;
    const seenDuring = new Map<string, string | undefined>();

    const result = await runInferenceCron(
      db.database,
      cronDeps({
        concurrency: 1,
        runFamily: async (familyId) => {
          const marks = await marksByFamily();
          seenDuring.set(familyId, marks.get(familyId)?.toISOString());
          if (familyId === failedId) throw new Error('infer failed');
          return OK;
        },
      }),
      NOW,
    );

    expect(result.processed).toBe(3);
    expect(result.remaining).toBe(0);
    expect(result.results.some((row) => 'error' in row && row.familyId === failedId)).toBe(true);
    for (const id of ids) {
      expect(seenDuring.get(id)).toBe(YESTERDAY.toISOString());
    }
    const marks = await marksByFamily();
    for (const id of ids) {
      expect(marks.get(id)?.toISOString()).toBe(NOW.toISOString());
    }
  });

  it('stops starting families before the wall, finishes in-flight ones, and logs remaining', async () => {
    const ids = await seedFamilies(5);
    await markAll(ids, YESTERDAY);
    let t = 0;
    const started: string[] = [];

    const result = await runInferenceCron(
      db.database,
      cronDeps({
        concurrency: 1,
        maxDurationMs: 100,
        stopMarginMs: 30,
        nowMs: () => t,
        runFamily: async (familyId) => {
          started.push(familyId);
          t += 40;
          return OK;
        },
      }),
      NOW,
    );

    // Start budget is 70ms. Family 1 ends at 40, family 2 ends at 80, family 3 is not started.
    expect(started).toHaveLength(2);
    expect(result.processed).toBe(2);
    expect(result.remaining).toBe(3);
    expect(console.info).toHaveBeenCalledWith(
      { processed: 2, remaining: 3, failed: 0 },
      'memory inference cron',
    );

    const marks = await marksByFamily();
    for (const id of started) {
      expect(marks.get(id)?.toISOString()).toBe(NOW.toISOString());
    }
    for (const id of ids.filter((id) => !started.includes(id))) {
      expect(marks.get(id)?.toISOString()).toBe(YESTERDAY.toISOString());
    }
  });

  it('puts families the previous night did not reach first on the next run', async () => {
    const ids = await seedFamilies(5);
    await markAll(ids, YESTERDAY);
    let t = 0;
    const firstStarted: string[] = [];

    const first = await runInferenceCron(
      db.database,
      cronDeps({
        concurrency: 1,
        maxDurationMs: 100,
        stopMarginMs: 30,
        nowMs: () => t,
        runFamily: async (familyId) => {
          firstStarted.push(familyId);
          t += 40;
          return OK;
        },
      }),
      NOW,
    );
    expect(first.remaining).toBe(3);
    const unreached = ids.filter((id) => !firstStarted.includes(id));

    const nextNight = new Date(NOW.getTime() + DAY_MS);
    const secondStarted: string[] = [];
    const second = await runInferenceCron(
      db.database,
      cronDeps({
        concurrency: 1,
        runFamily: async (familyId) => {
          secondStarted.push(familyId);
          return OK;
        },
      }),
      nextNight,
    );

    expect(second.processed).toBe(5);
    expect(second.remaining).toBe(0);
    expect(secondStarted.slice(0, unreached.length).sort()).toEqual([...unreached].sort());
  });

  it('does not process a family twice on the same UTC night', async () => {
    const ids = await seedFamilies(3);
    await markAll(ids, YESTERDAY);
    const firstSeen: string[] = [];
    await runInferenceCron(
      db.database,
      cronDeps({
        runFamily: async (familyId) => {
          firstSeen.push(familyId);
          return OK;
        },
      }),
      NOW,
    );
    expect(firstSeen).toHaveLength(3);

    const secondSeen: string[] = [];
    const second = await runInferenceCron(
      db.database,
      cronDeps({
        runFamily: async (familyId) => {
          secondSeen.push(familyId);
          return OK;
        },
      }),
      new Date(NOW.getTime() + 10 * 60 * 1000),
    );
    expect(secondSeen).toEqual([]);
    expect(second.processed).toBe(0);
    expect(second.remaining).toBe(0);
  });
});
