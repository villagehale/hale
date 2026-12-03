import { type Database, schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';

/**
 * The coach-path probe's reply.
 *
 * A direction=out `channel_messages` row is a message a parent was sent, and
 * its body is null (rule #1). This probe never sends, so that row would be a
 * lie, and reading it is how every tick ended `never_answered`. The composed
 * text is recorded here instead, on the inbound message, for the next tick
 * and the prod gate. The probe number is synthetic. The words are not logged.
 */

export const CANARY_COACH_REPLY_ACTION = 'sms_canary_coach_reply';

export async function recordCanaryCoachReply(
  database: Database,
  input: {
    familyId: string;
    actor: string;
    inboundChannelMessageId: string;
    body: string;
    part: number;
    deploymentId: string | null;
  },
): Promise<void> {
  await database.insert(schema.auditLog).values({
    familyId: input.familyId,
    actor: input.actor,
    actionTaken: CANARY_COACH_REPLY_ACTION,
    targetTable: 'channel_messages',
    targetId: input.inboundChannelMessageId,
    after: {
      body: input.body,
      part: input.part,
      deploymentId: input.deploymentId,
    },
  });
}

interface ReplyPart {
  body: string;
  part: number;
  at: number;
  deploymentId: string | null;
}

function readPart(after: unknown, at: Date): ReplyPart {
  const record = after && typeof after === 'object' ? (after as Record<string, unknown>) : {};
  const part =
    typeof record.part === 'number' && Number.isSafeInteger(record.part) ? record.part : 0;
  const deploymentId =
    typeof record.deploymentId === 'string' && record.deploymentId.trim()
      ? record.deploymentId.trim()
      : null;
  return {
    body: typeof record.body === 'string' ? record.body : '',
    part,
    at: at.getTime(),
    deploymentId,
  };
}

/**
 * The composed reply for one inbound, bubbles in order, joined with a newline.
 * One deployment id, or null when the parts disagree or none was stamped.
 * No rows is a null body: the checker calls that empty.
 */
export async function readCanaryCoachReply(
  database: Database,
  input: { familyId: string; inboundChannelMessageId: string },
): Promise<{ body: string | null; deploymentId: string | null }> {
  const rows = await database
    .select({ after: schema.auditLog.after, occurredAt: schema.auditLog.occurredAt })
    .from(schema.auditLog)
    .where(
      and(
        // family_id leads audit_log's only index. The inbound id is the join,
        // so a stamp that sits before that row's createdAt is still this reply.
        eq(schema.auditLog.familyId, input.familyId),
        eq(schema.auditLog.actionTaken, CANARY_COACH_REPLY_ACTION),
        eq(schema.auditLog.targetTable, 'channel_messages'),
        eq(schema.auditLog.targetId, input.inboundChannelMessageId),
      ),
    );
  if (rows.length === 0) return { body: null, deploymentId: null };

  const latest = new Map<number, ReplyPart>();
  for (const row of rows) {
    const part = readPart(row.after, row.occurredAt);
    const prev = latest.get(part.part);
    if (!prev || part.at >= prev.at) latest.set(part.part, part);
  }
  const ordered = [...latest.values()].sort((a, b) => a.part - b.part);
  const deploymentIds = new Set(ordered.map((part) => part.deploymentId));
  const only = deploymentIds.size === 1 ? ordered[0] : undefined;
  return {
    body: ordered.map((part) => part.body).join('\n'),
    deploymentId: only ? only.deploymentId : null,
  };
}
