import { type Database, schema } from '@hale/db';
import { eq, inArray, lte, sql } from 'drizzle-orm';
import { smsNumberOf } from '../billing/new-visitor-join.js';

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
 * How long a person may wait before #ops is told. A household is erased seven days after it
 * was asked for, and fourteen when Google or Stripe would not answer, and thirty days is what
 * the site promises: past two weeks of this there are nine days left for a person to act, or
 * two.
 */
export const STRANDED_WAIT_PAGE_MS = 14 * DAY_MS;

/**
 * "deleted within 30 days of you asking us to delete them": the privacy page
 * (apps/site/app/[locale]/privacy/page.tsx, Retention).
 */
export const ERASURE_PROMISE_MS = 30 * DAY_MS;

/**
 * How long a row stands while the sweep is off, counted from the day the household's deletion
 * was asked for. The promise, less a day so that an hourly cron that is late, or fails for a
 * day, still takes the row inside it.
 *
 * Asked on day 0, erased on day 7 (14 when Google or Stripe would not answer), so a row
 * stands 22 days at most. SWITCHING THE FLAG OFF takes every row already past this on the
 * next run, and those people are not found when it goes on again. The promise is worth more
 * than finding them: a blind index is not kept for a sweep that is not running. Whoever
 * switches it off reads `strandedWaiting` first; nothing on that run can bring them back.
 */
export const STRANDED_OFF_RETENTION_MS = ERASURE_PROMISE_MS - DAY_MS;

/** What names a person on their `users` row. Closing an account clears every one of these,
 * and an account is closed when none is left. */
export const NO_IDENTITY = {
  email: null,
  name: null,
  googleGivenName: null,
  externalAuthId: null,
} as const;

/** The columns {@link holdsIdentity} reads. */
export const IDENTITY_COLUMNS = {
  email: schema.users.email,
  name: schema.users.name,
  googleGivenName: schema.users.googleGivenName,
  externalAuthId: schema.users.externalAuthId,
};

export function holdsIdentity(account: Record<keyof typeof NO_IDENTITY, string | null>): boolean {
  return Object.values(account).some((value) => value !== null);
}

/**
 * Records everyone who holds a channel or a seat in this household. Runs in the transaction
 * of the household's DELETE, just before it: the household's row is locked first, so neither
 * can be added between this read and the cascade.
 *
 * A member with no channel here is recorded by the number they sign in with, so nobody's
 * record depends on one an earlier household left. One who signs in some other way has no
 * number, and the sweep only ever closes people who held one.
 *
 * Someone seated elsewhere is recorded too, because their other household may be erased later
 * on the same run; the sweep forgets them otherwise ({@link forgetSettled}).
 */
export async function recordStrandedPeople(
  tx: Database,
  familyId: string,
  now: Date,
  graceMs: number,
): Promise<void> {
  const [family] = await tx
    .select({ scheduledDeletionAt: schema.families.scheduledDeletionAt })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .for('update');
  if (!family) return;
  if (!family.scheduledDeletionAt) {
    throw new Error('recordStrandedPeople: no deletion is scheduled for this household');
  }
  const askedAt = new Date(family.scheduledDeletionAt.getTime() - graceMs);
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
    rows.set(key, { userId, phoneHash, letGoAt, askedAt, createdAt: now });
  }
  const channelHolders = new Set(channels.map((row) => row.userId));
  const members = await tx
    .select({
      userId: schema.familyMembers.userId,
      externalAuthId: schema.users.externalAuthId,
    })
    .from(schema.familyMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.familyMembers.userId))
    .where(eq(schema.familyMembers.familyId, familyId));
  for (const { userId, externalAuthId } of members) {
    const phoneHash = smsNumberOf(externalAuthId);
    if (channelHolders.has(userId) || phoneHash === null) continue;
    rows.set(`${userId}:${phoneHash}`, {
      userId,
      phoneHash,
      letGoAt: now,
      askedAt,
      createdAt: now,
    });
  }
  if (rows.size === 0) return;
  // The person before their rows, the order of lockPerson: the insert would take them after.
  await tx
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(
      inArray(
        schema.users.id,
        [...rows.values()].map((row) => row.userId),
      ),
    )
    .orderBy(schema.users.id)
    .for('key share');
  // A row another household left for the same number keeps its age and the day that was
  // asked for first, and takes the newer time.
  await tx
    .insert(schema.strandedPeople)
    .values([...rows.values()])
    .onConflictDoUpdate({
      target: [schema.strandedPeople.userId, schema.strandedPeople.phoneHash],
      set: {
        letGoAt: sql`greatest(${schema.strandedPeople.letGoAt}, excluded.let_go_at)`,
        askedAt: sql`least(${schema.strandedPeople.askedAt}, excluded.asked_at)`,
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
      .select(IDENTITY_COLUMNS)
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    const closed = account !== undefined && !holdsIdentity(account);
    if (seat || closed) await forgetStranded(tx, userId);
  });
}

/** Takes every row past its window ({@link STRANDED_OFF_RETENTION_MS}), and answers how many. */
export async function dropAgedStranded(database: Database, now: Date): Promise<number> {
  const dropped = await database
    .delete(schema.strandedPeople)
    .where(lte(schema.strandedPeople.askedAt, new Date(now.getTime() - STRANDED_OFF_RETENTION_MS)))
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
