import type { Database } from '@hale/db';
import { sql } from 'drizzle-orm';
import { FOUNDING_FAMILY_LIMIT } from './plan-v2-prices.js';

const UNIQUE_VIOLATION = '23505';

export type FoundingClaim =
  | { status: 'founding'; foundingNumber: number }
  | { status: 'list'; foundingNumber: null };

/**
 * Claims families.founding_number for a plan_v2 annual Family checkout.
 *
 * The same column is the signup badge (`assignFoundingNumber`). That path
 * still forfeits on a unique race and must not fail onboarding. This claim is
 * only for the price: 1–100 pays the founding Price, and everyone else pays
 * the Family list price. It does not store 101. A gap below the max is left
 * unused rather than filled, matching the signup counter (next is max+1, and
 * only while that next is still inside 1–100 and fewer than 100 numbers in
 * that range exist).
 *
 * The advisory lock is held for the statement that reads the max and writes
 * it, so two checkouts cannot take the same number. A unique collision
 * (the signup badge racing this claim) is tried once more, then the family's
 * current number is read. A family that already holds 1–100 keeps it and does
 * not take another slot.
 */
export async function claimFoundingSlot(
  database: Database,
  familyId: string,
): Promise<FoundingClaim> {
  try {
    return await claimOnce(database, familyId);
  } catch (error) {
    if (postgresCode(error) !== UNIQUE_VIOLATION) throw error;
    try {
      return await claimOnce(database, familyId);
    } catch (retryError) {
      if (postgresCode(retryError) !== UNIQUE_VIOLATION) throw retryError;
      return readExisting(database, familyId);
    }
  }
}

async function claimOnce(database: Database, familyId: string): Promise<FoundingClaim> {
  return database.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('hale.families.founding_number'))`);
    const updated = await tx.execute(sql`
      UPDATE families AS f
      SET founding_number = slot.next
      FROM (
        SELECT coalesce(max(founding_number), 0) + 1 AS next,
               count(*) FILTER (WHERE founding_number BETWEEN 1 AND ${FOUNDING_FAMILY_LIMIT}) AS n
        FROM families
      ) AS slot
      WHERE f.id = ${familyId}
        AND f.founding_number IS NULL
        AND slot.n < ${FOUNDING_FAMILY_LIMIT}
        AND slot.next <= ${FOUNDING_FAMILY_LIMIT}
      RETURNING f.founding_number
    `);
    const assigned = numberFrom(updated);
    if (assigned !== null) return claimFrom(assigned);
    const current = await tx.execute(
      sql`SELECT founding_number FROM families WHERE id = ${familyId}`,
    );
    return claimFrom(numberFrom(current));
  });
}

async function readExisting(database: Database, familyId: string): Promise<FoundingClaim> {
  const current = await database.execute(
    sql`SELECT founding_number FROM families WHERE id = ${familyId}`,
  );
  return claimFrom(numberFrom(current));
}

function claimFrom(foundingNumber: number | null): FoundingClaim {
  if (foundingNumber !== null && foundingNumber >= 1 && foundingNumber <= FOUNDING_FAMILY_LIMIT) {
    return { status: 'founding', foundingNumber };
  }
  return { status: 'list', foundingNumber: null };
}

function numberFrom(result: unknown): number | null {
  const row = firstRow(result);
  if (!row) return null;
  const value = row.founding_number;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value);
  return null;
}

function firstRow(result: unknown): Record<string, unknown> | null {
  const rows = Array.isArray(result)
    ? result
    : result && typeof result === 'object' && 'rows' in result
      ? (result as { rows: unknown[] }).rows
      : [];
  const row = rows[0];
  return row && typeof row === 'object' ? (row as Record<string, unknown>) : null;
}

function postgresCode(error: unknown): string | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    if ('code' in current && typeof (current as { code: unknown }).code === 'string') {
      return (current as { code: string }).code;
    }
    current = 'cause' in current ? (current as { cause: unknown }).cause : null;
  }
  return null;
}
