import { type Database, schema } from '@hale/db';
import { eq, lte, sql } from 'drizzle-orm';

/**
 * VIL-820 · the rows that let a later run of the account sweep (orphan-users.ts) find a
 * person whose household was erased (packages/db/src/schema/stranded-people.ts).
 *
 * A row exists from the household's DELETE, in whose transaction it is written, until its
 * person is closed, holds a seat again, or loses their `users` row. It is written whether or
 * not the sweep is on, so whoever is erased today is found when it goes on.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long a person may wait before #ops is told. A household waits seven days for its own
 * erasure, and thirty days is what the site promises: past two weeks of this there are
 * nine days left for a person to act.
 */
export const STRANDED_WAIT_PAGE_MS = 14 * DAY_MS;

/**
 * How long a row stands while the sweep is off, counted from when it was made. Off, nobody is
 * closed, so this is what bounds the table and what takes the rows of a flag that was
 * withdrawn. Longer than any pause of the flag should last, because a row that goes this way
 * takes the last thing its person could be found by; the sweep counts and logs each.
 */
export const STRANDED_OFF_RETENTION_MS = 90 * DAY_MS;

/**
 * Records everyone who holds a channel in this household. Runs in the transaction of the
 * household's DELETE, just before it: the household's row is locked first, so no channel can
 * be added between this read and the cascade.
 *
 * Someone seated elsewhere is recorded too, because their other household may be erased later
 * on the same run; the sweep forgets them otherwise ({@link forgetSettled}).
 */
export async function recordStrandedPeople(
  tx: Database,
  familyId: string,
  now: Date,
): Promise<void> {
  await tx
    .select({ id: schema.families.id })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .for('update');
  const channels = await tx
    .select({
      userId: schema.parentChannels.userId,
      phoneHash: schema.parentChannels.phoneE164Hash,
      revokedAt: schema.parentChannels.revokedAt,
    })
    .from(schema.parentChannels)
    .where(eq(schema.parentChannels.familyId, familyId));
  const rows = new Map<string, typeof schema.strandedPeople.$inferInsert>();
  for (const { userId, phoneHash, revokedAt } of channels) {
    const key = `${userId}:${phoneHash}`;
    // A number they still hold is let go now, with the household.
    const letGoAt = revokedAt ?? now;
    const earlier = rows.get(key);
    if (earlier && earlier.letGoAt >= letGoAt) continue;
    rows.set(key, { userId, phoneHash, letGoAt, createdAt: now });
  }
  if (rows.size === 0) return;
  // A row another household left for the same number keeps its age, and the newer time.
  await tx
    .insert(schema.strandedPeople)
    .values([...rows.values()])
    .onConflictDoUpdate({
      target: [schema.strandedPeople.userId, schema.strandedPeople.phoneHash],
      set: {
        letGoAt: sql`greatest(${schema.strandedPeople.letGoAt}, excluded.let_go_at)`,
      },
    });
}

export async function strandedUserIds(database: Database): Promise<string[]> {
  const rows = await database
    .select({ userId: schema.strandedPeople.userId })
    .from(schema.strandedPeople);
  return [...new Set(rows.map((row) => row.userId))];
}

/**
 * Locks a person and their rows, in this order everywhere. A seat naming them commits before
 * this and is seen by the next read, or waits; and so does the row of another household of
 * theirs being erased.
 */
export async function lockPerson(tx: Database, userId: string): Promise<void> {
  await tx
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .for('update');
  await tx
    .select({ userId: schema.strandedPeople.userId })
    .from(schema.strandedPeople)
    .where(eq(schema.strandedPeople.userId, userId))
    .for('update');
}

export async function forgetStranded(tx: Database, userId: string): Promise<void> {
  await tx.delete(schema.strandedPeople).where(eq(schema.strandedPeople.userId, userId));
}

/**
 * Forgets a recorded person the sweep has nothing to close for: they hold a seat, or their
 * account is already closed. Read again under the lock; anyone else keeps their rows.
 */
export async function forgetSettled(database: Database, userId: string): Promise<void> {
  await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    await lockPerson(tx, userId);
    const [seat] = await tx
      .select({ userId: schema.familyMembers.userId })
      .from(schema.familyMembers)
      .where(eq(schema.familyMembers.userId, userId))
      .limit(1);
    const [account] = await tx
      .select({
        email: schema.users.email,
        name: schema.users.name,
        externalAuthId: schema.users.externalAuthId,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    const closed =
      account !== undefined &&
      account.email === null &&
      account.name === null &&
      account.externalAuthId === null;
    if (seat || closed) await forgetStranded(tx, userId);
  });
}

/** While the sweep is off: takes every row past its window, and answers how many. */
export async function dropAgedStranded(database: Database, now: Date): Promise<number> {
  const dropped = await database
    .delete(schema.strandedPeople)
    .where(
      lte(schema.strandedPeople.createdAt, new Date(now.getTime() - STRANDED_OFF_RETENTION_MS)),
    )
    .returning({ userId: schema.strandedPeople.userId });
  return dropped.length;
}

/** How many people still have a row, and how many of those have waited too long. */
export async function countStranded(
  database: Database,
  now: Date,
): Promise<{ waiting: number; overdue: number }> {
  const rows = await database
    .select({ userId: schema.strandedPeople.userId, createdAt: schema.strandedPeople.createdAt })
    .from(schema.strandedPeople);
  const late = rows.filter(
    (row) => now.getTime() - row.createdAt.getTime() > STRANDED_WAIT_PAGE_MS,
  );
  return {
    waiting: new Set(rows.map((row) => row.userId)).size,
    overdue: new Set(late.map((row) => row.userId)).size,
  };
}
