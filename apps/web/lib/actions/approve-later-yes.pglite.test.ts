import { randomUUID } from 'node:crypto';
import { schema } from '@hale/db';
import { type ExecuteApprovedDeps, executeApprovedAction } from '@hale/worker/orchestrator';
import { eq } from 'drizzle-orm';
import PgBoss from 'pg-boss';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DrainHandlers, drainBossFrom, drainHotQueues } from '~/lib/cron/drain';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { approveDraftedAction } from './approve';

/**
 * VIL-831 · a yes the executor refused, or could not carry out, and the yes after it. The
 * real pg-boss and drain on pglite, the real approve and executor; the executor's own ports
 * are the rows it reads and a record of what it did.
 */
const VERDICT = {
  kind: 'approve' as const,
  rationale: 'all green',
  toolResults: [
    'check_action_time_window',
    'check_action_idempotency',
    'check_calendar_conflict',
  ].map((tool) => ({ tool, ok: true, result: {} })),
};

let db: TestDb;
let boss: PgBoss;
let family: { familyId: string; parentUserId: string };
let actionId: string;
let within: boolean;
let broken: boolean;
let executed: string[];
let refused: string[];
let paged: string[];

beforeAll(async () => {
  db = await createTestDb();
  boss = new PgBoss({
    schema: 'pgboss',
    supervise: false,
    schedule: false,
    db: {
      async executeSql(text: string, values?: unknown[]) {
        if (values && values.length > 0) return await db.client.query(text, values);
        const results = await db.client.exec(text);
        return results.at(-1) ?? { rows: [] };
      },
    },
  } as never);
  await boss.start();
  // A run declares its queues, as the first tick after a deploy does.
  await drain();
}, 120_000);

afterAll(async () => {
  await boss.stop({ wait: false });
  await db.close();
});

beforeEach(async () => {
  await db.exec('delete from pgboss.job');
  within = true;
  broken = false;
  executed = [];
  refused = [];
  paged = [];
  family = await seedFamily(db.database);
  const [event] = await db.database
    .insert(schema.events)
    .values({
      familyId: family.familyId,
      source: 'channel_sms',
      eventType: 'calendar_add',
      dedupHash: randomUUID(),
    })
    .returning({ id: schema.events.id });
  const [action] = await db.database
    .insert(schema.actions)
    .values({
      familyId: family.familyId,
      eventId: event?.id as string,
      actionType: 'calendar_add',
      payload: {},
      userVisibleState: 'drafted_for_approval',
      reviewerVerdict: 'approved',
    })
    .returning({ id: schema.actions.id });
  actionId = action?.id as string;
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

const stateOf = async () => {
  const [row] = await db.database
    .select({ state: schema.actions.userVisibleState, eventId: schema.actions.eventId })
    .from(schema.actions)
    .where(eq(schema.actions.id, actionId));
  return row as { state: string; eventId: string };
};

const executor = {
  loadAction: async () => {
    if (broken) throw new Error('the database blinked');
    const { state, eventId } = await stateOf();
    return {
      eventId,
      actionType: 'calendar_add',
      payload: {},
      userVisibleState: state,
      verdict: VERDICT,
    };
  },
  loadConsent: async () => ({ hasCoParent: false, coParentConsentGranted: false }),
  recordApproval: async () => ({ claimed: true, autonomy: { outcome: 'not_reached' } }),
  recordGate: async ({ reason }: { reason: string }) => {
    refused.push(reason);
  },
  checkWindow: async () => ({ withinWindow: within, detail: {} }),
  execute: async (_family: string, _event: string, id: string) => {
    executed.push(id);
    await db.database
      .update(schema.actions)
      .set({ userVisibleState: 'autonomous' })
      .where(eq(schema.actions.id, id));
  },
  log: { info: () => undefined, warn: () => undefined },
} as unknown as ExecuteApprovedDeps;

const yes = () =>
  approveDraftedAction(db.database, boss, {
    actionId,
    familyId: family.familyId,
    approvedBy: family.parentUserId,
  });

/** pglite's clock ticks in milliseconds and a fetch wants a start strictly before now. */
const due = (state: 'created' | 'retry') =>
  db.exec(
    `update pgboss.job set start_after = now() - interval '1 minute' where state = '${state}'`,
  );

async function drain(): Promise<void> {
  await due('created');
  const inert = async () => undefined;
  await drainHotQueues(
    {
      boss: drainBossFrom(boss),
      handlers: {
        runOrchestrator: inert as unknown as DrainHandlers['runOrchestrator'],
        executeApprovedAction: (input) => executeApprovedAction(input, executor),
        approvedActionDead: async (id) => {
          paged.push(id);
        },
        rerank: inert,
        channelSend: inert,
        channelSendDead: inert,
        channelMessage: inert,
        foldedInto: async () => [],
        deepResearch: inert,
        autonomyNotices: inert,
      },
      log: { info: () => undefined, error: () => undefined },
      now: () => Date.now(),
    },
    { queues: ['actions.approved', 'actions.approved.dead'] },
  );
}

const jobs = async () =>
  (
    await db.client.query<{ name: string; state: string }>(
      "select name, state::text as state from pgboss.job where name = 'actions.approved' order by created_on, id",
    )
  ).rows.map(({ state }) => state);

describe('a yes outside the action window', () => {
  it('leaves the draft, and the yes of the next morning executes it once', async () => {
    within = false;
    expect(await yes()).toMatchObject({ status: 202 });
    await drain();
    expect([refused, executed]).toEqual([['outside_time_window'], []]);
    expect((await stateOf()).state).toBe('drafted_for_approval');

    within = true;
    expect(await yes()).toMatchObject({ status: 202 });
    await drain();
    expect(executed).toEqual([actionId]);
    expect((await stateOf()).state).toBe('autonomous');

    // Control: it is done, so a third yes is refused and nothing runs again.
    expect(await yes()).toMatchObject({ status: 409 });
    await drain();
    expect(executed).toEqual([actionId]);
  });

  it('and so does the yes after three refused nights', async () => {
    within = false;
    for (let night = 1; night <= 3; night += 1) {
      await yes();
      await drain();
      expect(refused).toHaveLength(night);
    }
    within = true;
    await yes();
    await drain();
    expect(executed).toEqual([actionId]);
    expect(await jobs()).toEqual(['completed', 'completed', 'completed', 'completed']);
  });

  it('two yeses the next morning make one job and one execution', async () => {
    within = false;
    await yes();
    await drain();
    within = true;
    await Promise.all([yes(), yes()]);
    expect(await jobs()).toEqual(['completed', 'created']);
    await drain();
    expect(executed).toEqual([actionId]);
  });
});

describe('a yes the executor could not carry out', () => {
  it('pages once when its retries are spent, and the next yes executes', async () => {
    broken = true;
    await yes();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await due('retry');
      await drain();
    }
    expect(await jobs()).toEqual(['failed']);
    expect(paged).toEqual([actionId]);
    expect(executed).toEqual([]);

    broken = false;
    await yes();
    await drain();
    expect(executed).toEqual([actionId]);
    expect(paged).toEqual([actionId]);
  });
});

describe('what stays one job', () => {
  it('a double tap before any drain', async () => {
    await Promise.all([yes(), yes()]);
    await yes();
    expect(await jobs()).toEqual(['created']);
    await drain();
    expect(executed).toEqual([actionId]);
  });

  it('a second yes while the first is being carried out', async () => {
    await yes();
    await due('created');
    const [active] = await boss.fetch('actions.approved', { batchSize: 1 });
    expect(active?.id).toBe(actionId);
    expect(await yes()).toMatchObject({ status: 202 });
    expect(await jobs()).toEqual(['active']);
    await drain();
    expect(executed).toEqual([]);
  });

  it('a yes whose first try failed and is waiting for its retry', async () => {
    broken = true;
    await yes();
    await drain();
    broken = false;
    await yes();
    expect(await jobs()).toEqual(['retry']);
    await due('retry');
    await drain();
    expect(executed).toEqual([actionId]);
  });
});
