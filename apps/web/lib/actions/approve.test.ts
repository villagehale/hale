import { describe, expect, it, vi } from 'vitest';
import { HOT_QUEUE_EXPIRE_SECONDS } from '~/lib/cron/drain';
import { type ApproveQueue, approveDraftedAction } from './approve.js';

const FAMILY_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_FAMILY = '22222222-2222-4222-8222-222222222222';
const ACTION_ID = '33333333-3333-4333-8333-333333333333';
const APPROVER = 'user_clerk_abc';

/** Fakes the single select(...).from(...).where(...).limit(1) chain the
 * precondition lookup runs. Returns whatever `rows` is given — no real db. */
function fakeDb(
  rows: Array<{
    id: string;
    familyId: string;
    userVisibleState: string;
    reviewerVerdict: string;
  }>,
) {
  const limit = vi.fn().mockResolvedValue(rows);
  const where = vi.fn().mockReturnValue({ limit });
  const from = vi.fn().mockReturnValue({ where });
  const select = vi.fn().mockReturnValue({ from });
  return { select } as never;
}

function fakeQueue(): ApproveQueue & { send: ReturnType<typeof vi.fn> } {
  return { send: vi.fn().mockResolvedValue('job-1'), getJobById: async () => null };
}

const AWAITING = {
  id: ACTION_ID,
  familyId: FAMILY_ID,
  userVisibleState: 'drafted_for_approval',
  reviewerVerdict: 'approved',
};
const APPROVE = { actionId: ACTION_ID, familyId: FAMILY_ID, approvedBy: APPROVER };

/** A queue that holds these jobs, by id, and answers as pg-boss does. */
function queueHolding(states: Record<string, string>) {
  const jobs = new Map(Object.entries(states));
  return {
    jobs,
    send: vi.fn(async (_name: string, _data: unknown, options?: { id: string }) => {
      const id = options?.id ?? '';
      if (jobs.has(id)) return null;
      jobs.set(id, 'created');
      return id;
    }),
    getJobById: async (_name: string, id: string) => {
      const state = jobs.get(id);
      return state ? { state } : null;
    },
  };
}

describe('approveDraftedAction', () => {
  it('enqueues actions.approved with the approver stamped, returns 202', async () => {
    const db = fakeDb([
      {
        id: ACTION_ID,
        familyId: FAMILY_ID,
        userVisibleState: 'drafted_for_approval',
        reviewerVerdict: 'approved',
      },
    ]);
    const queue = fakeQueue();

    const result = await approveDraftedAction(db, queue, {
      actionId: ACTION_ID,
      familyId: FAMILY_ID,
      approvedBy: APPROVER,
    });

    expect(result.status).toBe(202);
    expect(queue.send).toHaveBeenCalledTimes(1);
    expect(queue.send).toHaveBeenCalledWith(
      'actions.approved',
      expect.objectContaining({
        action_id: ACTION_ID,
        family_id: FAMILY_ID,
        approved_by: APPROVER,
        approved_at: expect.any(String),
      }),
      // The job ID is the action id (audit P1-4): pg-boss's ON CONFLICT DO NOTHING on
      // it is what makes a double-tap, or the SMS "YES" arc racing the web button, one
      // job instead of two deliveries racing the executor's gate.
      { expireInSeconds: HOT_QUEUE_EXPIRE_SECONDS, id: ACTION_ID },
    );
    const payload = queue.send.mock.calls[0]?.[1];
    expect(payload).toBeDefined();
    expect(Number.isNaN(Date.parse(payload?.approved_at ?? ''))).toBe(false);
  });

  it.each(['created', 'retry', 'active'])(
    'answers 202 and makes no second job while one is %s: the approval is on its way',
    async (state) => {
      const queue = queueHolding({ [ACTION_ID]: state });
      const result = await approveDraftedAction(fakeDb([AWAITING]), queue, APPROVE);
      expect(result.status).toBe(202);
      expect(queue.send).toHaveBeenCalledTimes(1);
      expect([...queue.jobs.keys()]).toEqual([ACTION_ID]);
    },
  );

  it.each(['completed', 'cancelled', 'failed'])(
    'makes the later yes a job of its own when the one before is %s',
    async (state) => {
      const queue = queueHolding({ [ACTION_ID]: state });
      expect(await approveDraftedAction(fakeDb([AWAITING]), queue, APPROVE)).toMatchObject({
        status: 202,
      });
      const [, next, ...more] = [...queue.jobs.keys()];
      expect(more).toEqual([]);
      expect(next).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(queue.send.mock.calls.at(-1)).toEqual([
        'actions.approved',
        expect.objectContaining({ action_id: ACTION_ID, approved_by: APPROVER }),
        { expireInSeconds: HOT_QUEUE_EXPIRE_SECONDS, id: next },
      ]);
    },
  );

  it('keeps one live job however many ended before it, and two yeses at once make one', async () => {
    const queue = queueHolding({ [ACTION_ID]: 'completed' });
    for (let refused = 0; refused < 3; refused += 1) {
      await approveDraftedAction(fakeDb([AWAITING]), queue, APPROVE);
      for (const id of queue.jobs.keys()) queue.jobs.set(id, 'completed');
    }
    expect(queue.jobs.size).toBe(4);
    await Promise.all([
      approveDraftedAction(fakeDb([AWAITING]), queue, APPROVE),
      approveDraftedAction(fakeDb([AWAITING]), queue, APPROVE),
    ]);
    expect([...queue.jobs.values()].filter((state) => state === 'created')).toHaveLength(1);
    expect(queue.jobs.size).toBe(5);
  });

  it('throws when the queue made no job and holds none: a yes is never lost by that name', async () => {
    const queue: ApproveQueue = { send: async () => null, getJobById: async () => null };
    await expect(approveDraftedAction(fakeDb([AWAITING]), queue, APPROVE)).rejects.toThrow(
      'created no job',
    );
  });

  it('returns 409 and does NOT enqueue when the action is not awaiting approval', async () => {
    const db = fakeDb([
      {
        id: ACTION_ID,
        familyId: FAMILY_ID,
        userVisibleState: 'autonomous',
        reviewerVerdict: 'approved',
      },
    ]);
    const queue = fakeQueue();

    const result = await approveDraftedAction(db, queue, {
      actionId: ACTION_ID,
      familyId: FAMILY_ID,
      approvedBy: APPROVER,
    });

    expect(result.status).toBe(409);
    expect(queue.send).not.toHaveBeenCalled();
  });

  it('returns 409 and does NOT enqueue when the reviewer verdict is not approved (rule #3)', async () => {
    for (const reviewerVerdict of ['pending', 'flagged', 'rejected'] as const) {
      const db = fakeDb([
        {
          id: ACTION_ID,
          familyId: FAMILY_ID,
          userVisibleState: 'drafted_for_approval',
          reviewerVerdict,
        },
      ]);
      const queue = fakeQueue();

      const result = await approveDraftedAction(db, queue, {
        actionId: ACTION_ID,
        familyId: FAMILY_ID,
        approvedBy: APPROVER,
      });

      expect(result.status).toBe(409);
      expect(queue.send).not.toHaveBeenCalled();
    }
  });

  it('returns 403 and does NOT enqueue when the action belongs to another family', async () => {
    const db = fakeDb([
      {
        id: ACTION_ID,
        familyId: OTHER_FAMILY,
        userVisibleState: 'drafted_for_approval',
        reviewerVerdict: 'approved',
      },
    ]);
    const queue = fakeQueue();

    const result = await approveDraftedAction(db, queue, {
      actionId: ACTION_ID,
      familyId: FAMILY_ID,
      approvedBy: APPROVER,
    });

    expect(result.status).toBe(403);
    expect(queue.send).not.toHaveBeenCalled();
  });

  it('returns 404 and does NOT enqueue when no action matches the id', async () => {
    const db = fakeDb([]);
    const queue = fakeQueue();

    const result = await approveDraftedAction(db, queue, {
      actionId: ACTION_ID,
      familyId: FAMILY_ID,
      approvedBy: APPROVER,
    });

    expect(result.status).toBe(404);
    expect(queue.send).not.toHaveBeenCalled();
  });
});
