import { z } from 'zod';

/**
 * VIL-945 — a first text, or any Linq turn the webhook must not run inline,
 * carried on the existing `channel.message.received` queue.
 *
 * The conversation payload requires a family and a parent. A new family's
 * first text has neither, and `channel_messages.family_id` is NOT NULL, so
 * this shape is a pointer at the encrypted `linq_inbound_events` row. It is
 * not a new queue. The body and the phone stay off the job.
 */
export const linqIntakeTurnPayloadSchema = z.object({
  kind: z.literal('linq_intake'),
  event_id: z.string().min(1),
  received_at: z.string().datetime(),
  // Set only for a prod-text-gate turn. The claim skips the job on every other
  // deployment. Absent on a parent's turn and on a job queued before the tag.
  gate_deployment_id: z.string().min(1).optional(),
});

export type LinqIntakeTurnJob = z.infer<typeof linqIntakeTurnPayloadSchema>;

/** Distinct from `channel-sms:<userId>` so a pre-family text does not share a
 * conversation key it does not have a user for. One number stays FIFO. */
export const LINQ_INTAKE_SINGLETON_PREFIX = 'linq:';

export function linqIntakeSingletonKey(senderPhoneHash: string | null, eventId: string): string {
  return `${LINQ_INTAKE_SINGLETON_PREFIX}${senderPhoneHash ?? eventId}`;
}

/** What the webhook asks the queue to accept. `id` is the event row's uuid,
 * and pg-boss's ON CONFLICT DO NOTHING makes a second enqueue of it a no-op. */
export interface LinqIntakeEnqueue {
  id: string;
  eventId: string;
  receivedAt: string;
  singletonKey: string;
  /** The candidate's `VERCEL_DEPLOYMENT_ID`, for a prod-text-gate turn only. */
  gateDeploymentId?: string;
}

/** The queue payload. The deployment id is copied onto the job when the webhook
 * named one, and left off otherwise so an older claim still parses the row. */
export function linqIntakeTurnData(input: LinqIntakeEnqueue): LinqIntakeTurnJob {
  return {
    kind: 'linq_intake',
    event_id: input.eventId,
    received_at: input.receivedAt,
    ...(input.gateDeploymentId ? { gate_deployment_id: input.gateDeploymentId } : {}),
  };
}
