import { createHash } from 'node:crypto';
import { type Database, schema } from '@hale/db';
import { type ApprovedActionPayload, approvedActionPayloadSchema } from '@hale/tools-contracts';
import { eq } from 'drizzle-orm';
import { HOT_QUEUE_EXPIRE_SECONDS } from '~/lib/cron/drain';

/**
 * Minimal queue surface the approve flow needs — `send`, and the job a `null` from it is
 * about. Injected so the precondition + payload-build logic is unit-testable without a
 * real pg-boss.
 */
export interface ApproveQueue {
  send(
    name: string,
    data: ApprovedActionPayload,
    options?: { expireInSeconds: number; id: string },
  ): Promise<string | null>;
  getJobById(name: string, id: string): Promise<{ state: string } | null>;
}

const ACTIONS_APPROVED = 'actions.approved';

/** A job in one of these never runs again, and its row still holds its id. */
const ENDED_JOB_STATES: ReadonlySet<string> = new Set(['completed', 'cancelled', 'failed']);

/** The job id of the approval after the one that had `id`. Derived, so two yeses at once
 * still make one job. */
function nextApprovalJobId(id: string): string {
  const hex = createHash('sha256').update(id).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

/**
 * Put one approval of this action on the queue, unless one is on it already.
 *
 * The job id is the action's: one action is one live job, the identity the inbound leg
 * already rides (inbound-deps.ts sendOptions). pg-boss's insert ends in ON CONFLICT DO
 * NOTHING, so a double-tapped Approve, or the SMS "YES" arc racing the web button, creates
 * ONE job instead of two deliveries that both pass the executor's gate (audit P1-4).
 *
 * A job that ENDED holds its id too, for twelve hours, and it may have ended without
 * executing: the executor refuses a yes that lands outside the action window and leaves
 * the draft for a later one, and a job out of retries is dead-lettered (VIL-831). The later
 * yes is a job of its own then, under the next id.
 */
async function enqueueApproval(queue: ApproveQueue, payload: ApprovedActionPayload): Promise<void> {
  let id = payload.action_id;
  for (;;) {
    const jobId = await queue.send(ACTIONS_APPROVED, payload, {
      // Set per-job so it applies regardless of the queue default.
      expireInSeconds: HOT_QUEUE_EXPIRE_SECONDS,
      id,
    });
    if (jobId) return;
    const holder = await queue.getJobById(ACTIONS_APPROVED, id);
    if (!holder) {
      // pg-boss answers null for a queue that is not there, too.
      throw new Error(
        `${ACTIONS_APPROVED}: pg-boss created no job for action ${payload.action_id}`,
      );
    }
    if (!ENDED_JOB_STATES.has(holder.state)) {
      // The approval is already on its way, exactly once. Named rather than silent (rule #11).
      console.info(
        { actionId: payload.action_id },
        'approve: actions.approved job already exists for this action — nothing new enqueued',
      );
      return;
    }
    id = nextApprovalJobId(id);
  }
}

export type ApproveResult =
  | { status: 202; payload: ApprovedActionPayload }
  | { status: 403; error: string }
  | { status: 404; error: string }
  | { status: 409; error: string };

/**
 * Validates that `actionId` exists, belongs to `familyId`, and is in
 * `drafted_for_approval`, then enqueues an actions.approved payload stamped with
 * the approving user id. The worker (other maker) does the actual
 * execution — this only records the human's consent and hands it off.
 *
 * Order matters: cross-family is a 403 (it exists but isn't yours), a missing
 * action is 404, and a wrong-state OR non-approved-verdict action is 409 (no
 * enqueue). No event is sent unless every precondition holds — an approval must
 * never fire a real action the caller isn't entitled to (hard rule #4), and a
 * draft the reviewer did not approve is never executable by a parent's click
 * (hard rule #3): the reviewer's verdict is a structural gate, not advisory.
 */
export async function approveDraftedAction(
  database: Database,
  queue: ApproveQueue,
  args: { actionId: string; familyId: string; approvedBy: string },
): Promise<ApproveResult> {
  const rows = await database
    .select({
      id: schema.actions.id,
      familyId: schema.actions.familyId,
      userVisibleState: schema.actions.userVisibleState,
      reviewerVerdict: schema.actions.reviewerVerdict,
    })
    .from(schema.actions)
    .where(eq(schema.actions.id, args.actionId))
    .limit(1);

  const action = rows[0];
  if (!action) {
    return { status: 404, error: 'action_not_found' };
  }
  if (action.familyId !== args.familyId) {
    return { status: 403, error: 'action_belongs_to_another_family' };
  }
  if (action.userVisibleState !== 'drafted_for_approval') {
    return { status: 409, error: 'action_not_awaiting_approval' };
  }
  if (action.reviewerVerdict !== 'approved') {
    return { status: 409, error: 'action_not_reviewer_approved' };
  }

  const payload: ApprovedActionPayload = approvedActionPayloadSchema.parse({
    action_id: action.id,
    family_id: action.familyId,
    approved_by: args.approvedBy,
    approved_at: new Date().toISOString(),
  });

  await enqueueApproval(queue, payload);
  return { status: 202, payload };
}
