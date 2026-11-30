import { type Database, schema } from '@hale/db';
import { eq } from 'drizzle-orm';

/**
 * Whoever seats an account reads it here first, in the transaction that writes the seat
 * (VIL-820). The account sweep closes an account nobody holds a seat for (rights/
 * orphan-users.ts) by clearing the sign-in identity it was found by, under the row's lock.
 * The same row locked by that identity means one of the two always comes first: a seat
 * commits and the sweep sees it, or the close commits and no account answers.
 *
 * `key share` is the lock the seat's own foreign key takes when it is written, so nothing
 * waits here that did not wait there.
 */
export async function lockAccount(tx: Database, externalAuthId: string): Promise<string | null> {
  const [row] = await tx
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.externalAuthId, externalAuthId))
    .for('key share');
  return row?.id ?? null;
}

/** The account of this sign-in identity, created when there is none, locked as above. */
export async function ensureAccount(
  tx: Database,
  account: typeof schema.users.$inferInsert & { externalAuthId: string },
): Promise<string> {
  const insert = () =>
    tx
      .insert(schema.users)
      .values(account)
      .onConflictDoNothing({ target: schema.users.externalAuthId });
  await insert();
  const held = await lockAccount(tx, account.externalAuthId);
  if (held) return held;
  // It was closed while this waited for it, so the identity is free.
  await insert();
  const made = await lockAccount(tx, account.externalAuthId);
  if (!made) throw new Error('ensureAccount: no users row after upsert');
  return made;
}
