import { type Database, schema } from '@hale/db';
import type { FactReader } from '@hale/worker/memory-context';
import { and, eq } from 'drizzle-orm';
import { assembleMemoryBrief, renderedFactIdsOf } from './brief';

/**
 * VIL-977. One audit row per coach turn naming the family_memory_facts rows the
 * brief rendered. Ids and a count only: no fact text, and no other family data.
 *
 * Best-effort: a write failure is logged and never thrown, so the reply is
 * unchanged. Idempotent on the inbound turn id, so a retry does not double-log
 * (principle-make-operations-idempotent).
 */

export const COACH_MEMORY_BRIEF_LOADED = 'coach_memory_brief_loaded';

export interface RecordCoachMemoryBriefLoadInput {
  familyId: string;
  turnId: string;
  parentUserId: string;
  inGroup: boolean;
  now: Date;
  /** Ids from the brief this turn actually loaded. Absent on a resumed turn. */
  factIds?: readonly string[];
}

function readerFor(input: RecordCoachMemoryBriefLoadInput): FactReader {
  return input.parentUserId && input.inGroup !== true
    ? { adult: input.parentUserId }
    : 'every_adult';
}

async function factIdsForTurn(
  database: Database,
  input: RecordCoachMemoryBriefLoadInput,
): Promise<readonly string[]> {
  if (input.factIds !== undefined) return input.factIds;
  const brief = await assembleMemoryBrief(database, input.familyId, readerFor(input), input.now);
  return renderedFactIdsOf(brief) ?? [];
}

export async function recordCoachMemoryBriefLoad(
  database: Database,
  input: RecordCoachMemoryBriefLoadInput,
): Promise<void> {
  try {
    await database.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: schema.auditLog.id })
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.familyId, input.familyId),
            eq(schema.auditLog.actionTaken, COACH_MEMORY_BRIEF_LOADED),
            eq(schema.auditLog.targetId, input.turnId),
          ),
        )
        .limit(1);
      if (existing) return;

      const factIds = [...(await factIdsForTurn(tx as unknown as Database, input))];
      await tx.insert(schema.auditLog).values({
        familyId: input.familyId,
        actor: 'system',
        // A literal, so the trail's drift guard reads it (trail/verbs-drift.test.ts).
        actionTaken: 'coach_memory_brief_loaded',
        targetTable: 'channel_messages',
        targetId: input.turnId,
        audience: input.inGroup ? null : input.parentUserId,
        after: {
          turnId: input.turnId,
          factIds,
          count: factIds.length,
        },
      });
    });
  } catch (err) {
    console.error(
      {
        familyId: input.familyId,
        turnId: input.turnId,
        fault: err instanceof Error ? err.name : typeof err,
      },
      'coach: memory brief load audit failed',
    );
  }
}
