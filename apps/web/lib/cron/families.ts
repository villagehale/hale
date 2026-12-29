import { type Database, schema } from '@hale/db';
import { and, asc, eq, lt, or, sql } from 'drizzle-orm';

/**
 * Per-run family caps. A cron run iterates families, runs a real (token-spending)
 * agent for each, and must NEVER be able to fan out across the whole table in one
 * invocation — that is the budget blast-radius bound (the per-family spend guard
 * caps each family; this caps how many families a single run touches at all).
 *
 * The caps are deliberately small: a scheduled run processes a bounded slice, and
 * {@link selectFamiliesForRun} rotates the slice so every family is reached within
 * ceil(families / cap) runs. Raising a cap is a one-line edit here.
 */
export const MAX_FAMILIES_PER_RUN = {
  inference: 100,
  /** Memory digests are deterministic, but a bad rule still has to be bounded. */
  memoryDigest: 50,
  /**
   * Hourly proactive review, once `PROACTIVE_REVIEW_GUARDS_ENABLED` is exactly `true`.
   * One model decision per family, inside a 300s cron: fifty is the slice one tick
   * can finish. The rest wait for the next hour, oldest due first.
   */
  proactiveReview: 50,
} as const;

/** Each bounded sweep keeps its own rotation in `family_sweep_marks`. */
export type FamilySweep = 'inference' | 'memory_digest';

export interface SelectFamiliesOptions {
  /**
   * Default true: stamp every selected family before returning, so a family whose
   * run fails still moves to the back. Inference passes false and stamps each
   * family after that family's attempt (VIL-992).
   */
  stamp?: boolean;
  /**
   * When set, families whose mark for this sweep is already at or after this
   * instant are left out. Inference uses the UTC day start so a retry the same
   * night does not run a family twice.
   */
  skipSweptSince?: Date;
}

/**
 * The bounded set of families a sweep processes this run: families this sweep has
 * never taken first, then the ones it took longest ago, ties broken by creation. By
 * default the chosen families are stamped before the caller works on them, so a
 * family whose run fails or does nothing still moves to the back of the line
 * instead of holding a slot every night.
 */
export async function selectFamiliesForRun(
  database: Database,
  sweep: FamilySweep,
  limit: number,
  now: Date,
  options: SelectFamiliesOptions = {},
): Promise<string[]> {
  const rows = await database
    .select({ id: schema.families.id })
    .from(schema.families)
    .leftJoin(
      schema.familySweepMarks,
      and(
        eq(schema.familySweepMarks.familyId, schema.families.id),
        eq(schema.familySweepMarks.sweep, sweep),
      ),
    )
    .where(
      options.skipSweptSince
        ? or(
            sql`${schema.familySweepMarks.sweptAt} is null`,
            lt(schema.familySweepMarks.sweptAt, options.skipSweptSince),
          )
        : undefined,
    )
    .orderBy(
      sql`${schema.familySweepMarks.sweptAt} asc nulls first`,
      asc(schema.families.createdAt),
      asc(schema.families.id),
    )
    .limit(limit);
  const ids = rows.map((r) => r.id);
  if (ids.length === 0) return ids;

  if (options.stamp !== false) {
    await stampFamiliesForSweep(database, sweep, ids, now);
  }
  return ids;
}

/** Stamp one family, or a batch, after the sweep has actually taken them. */
export async function stampFamiliesForSweep(
  database: Database,
  sweep: FamilySweep,
  familyIds: readonly string[],
  now: Date,
): Promise<void> {
  if (familyIds.length === 0) return;
  await database
    .insert(schema.familySweepMarks)
    .values(familyIds.map((familyId) => ({ familyId, sweep, sweptAt: now })))
    .onConflictDoUpdate({
      target: [schema.familySweepMarks.familyId, schema.familySweepMarks.sweep],
      set: { sweptAt: now },
    });
}

export async function stampFamilySweep(
  database: Database,
  sweep: FamilySweep,
  familyId: string,
  now: Date,
): Promise<void> {
  await stampFamiliesForSweep(database, sweep, [familyId], now);
}
