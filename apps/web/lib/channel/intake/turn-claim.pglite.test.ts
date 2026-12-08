import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import {
  claimIntakeTurn,
  completeIntakeTurn,
  completeOwnedTurn,
  ownIntakeTurn,
  ownedTurnState,
  releaseOwnedTurn,
  releaseStaleUnfinishedClaim,
} from './turn-claim';

/**
 * The intake turn claim against the REAL DDL (migration 0106): the machine-level tests
 * ride the intake fake's model of the unique index, and a fake of an index can never
 * prove the index. This is the arbitration itself — first delivery wins, every later
 * one loses, completion stamps, retention sweeps — on real Postgres.
 */

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

const NOW = new Date('2026-09-03T12:00:00.000Z');

describe('claimIntakeTurn', () => {
  it('first delivery wins, every later delivery of the same sid loses', async () => {
    expect(await claimIntakeTurn(db.database, 'SM-claim-1', NOW)).toBe(true);
    expect(await claimIntakeTurn(db.database, 'SM-claim-1', NOW)).toBe(false);
    expect(await claimIntakeTurn(db.database, 'SM-claim-1', new Date(NOW.getTime() + 5_000))).toBe(
      false,
    );
    // Independent messages claim independently — the claim cannot fail closed.
    expect(await claimIntakeTurn(db.database, 'SM-claim-2', NOW)).toBe(true);
  });

  it('completion stamps the row; an unfinished claim is the visible residue', async () => {
    await claimIntakeTurn(db.database, 'SM-finished', NOW);
    await claimIntakeTurn(db.database, 'SM-crashed', NOW);
    await completeIntakeTurn(db.database, 'SM-finished', NOW);

    const rows = await db.database
      .select({
        providerMessageId: schema.smsIntakeTurnClaims.providerMessageId,
        completedAt: schema.smsIntakeTurnClaims.completedAt,
      })
      .from(schema.smsIntakeTurnClaims);
    const finished = rows.find((r) => r.providerMessageId === 'SM-finished');
    const crashed = rows.find((r) => r.providerMessageId === 'SM-crashed');
    expect(finished?.completedAt).toEqual(NOW);
    expect(crashed?.completedAt).toBeNull();
  });

  it('retention: a claim past its window is swept by the next claim, not resurrected', async () => {
    const old = new Date(NOW.getTime() - 25 * 3_600_000);
    await claimIntakeTurn(db.database, 'SM-ancient', old);

    // A later claim sweeps the aged row out...
    expect(await claimIntakeTurn(db.database, 'SM-today', NOW)).toBe(true);
    const swept = await db.database
      .select({ id: schema.smsIntakeTurnClaims.id })
      .from(schema.smsIntakeTurnClaims)
      .where(eq(schema.smsIntakeTurnClaims.providerMessageId, 'SM-ancient'));
    expect(swept).toHaveLength(0);
  });
});

describe('ownIntakeTurn (VIL-777)', () => {
  // The inbound function lives 300 seconds; half a minute more is the margin.
  const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
  const own = async (id: string, when: Date) => {
    const turn = await ownIntakeTurn(db.database, id, when);
    if (turn.status !== 'owned') throw new Error(`not owned: ${turn.status}`);
    return turn.token;
  };

  it('a turn is running for as long as its function may live, then the next delivery has it', async () => {
    await own('SM-own-1', NOW);
    expect(await ownIntakeTurn(db.database, 'SM-own-1', at(330))).toEqual({ status: 'running' });
    expect(await ownedTurnState(db.database, 'SM-own-1', at(330))).toBe('running');
    expect(await ownedTurnState(db.database, 'SM-own-1', at(331))).toBe('free');
    expect((await ownIntakeTurn(db.database, 'SM-own-1', at(331))).status).toBe('owned');
    expect(await ownIntakeTurn(db.database, 'SM-own-1', at(332))).toEqual({ status: 'running' });
  });

  it('a finished turn is never taken over, however old', async () => {
    await completeOwnedTurn(db.database, await own('SM-own-2', NOW), NOW);
    expect(await ownIntakeTurn(db.database, 'SM-own-2', at(86_000))).toEqual({
      status: 'completed',
    });
    expect(await ownedTurnState(db.database, 'SM-own-2', at(86_000))).toBe('completed');
  });

  it('an owner whose turn was taken over can neither finish nor release the new one', async () => {
    const dead = await own('SM-own-3', NOW);
    const live = await own('SM-own-3', at(331));
    expect(live).not.toBe(dead);
    await completeOwnedTurn(db.database, dead, at(332));
    await releaseOwnedTurn(db.database, dead);
    expect(await ownedTurnState(db.database, 'SM-own-3', at(333))).toBe('running');
    await releaseOwnedTurn(db.database, live);
    expect(await ownedTurnState(db.database, 'SM-own-3', at(333))).toBe('free');
  });

  it('a release does not undo a turn that finished', async () => {
    const token = await own('SM-own-4', NOW);
    await completeOwnedTurn(db.database, token, NOW);
    await releaseOwnedTurn(db.database, token);
    expect(await ownedTurnState(db.database, 'SM-own-4', NOW)).toBe('completed');
  });

  it('a stale delete leaves the takeover and removes only the dead row', async () => {
    const dead = await own('SM-own-drain', NOW);
    const live = await own('SM-own-drain', at(331));
    expect(live).not.toBe(dead);
    await releaseStaleUnfinishedClaim(db.database, 'SM-own-drain', at(331));
    const [row] = await db.database
      .select({ id: schema.smsIntakeTurnClaims.id })
      .from(schema.smsIntakeTurnClaims)
      .where(eq(schema.smsIntakeTurnClaims.providerMessageId, 'SM-own-drain'));
    expect(row?.id).toBe(live);

    await own('SM-own-young', NOW);
    await releaseStaleUnfinishedClaim(db.database, 'SM-own-young', NOW);
    expect(await ownedTurnState(db.database, 'SM-own-young', NOW)).toBe('running');

    await own('SM-own-stale', NOW);
    await releaseStaleUnfinishedClaim(db.database, 'SM-own-stale', at(331));
    expect(await ownedTurnState(db.database, 'SM-own-stale', at(331))).toBe('free');

    const finished = await own('SM-own-kept', NOW);
    await completeOwnedTurn(db.database, finished, NOW);
    await releaseStaleUnfinishedClaim(db.database, 'SM-own-kept', at(400));
    expect(await ownedTurnState(db.database, 'SM-own-kept', at(400))).toBe('completed');
  });

  it('two deliveries of a dead turn: one takes it', async () => {
    await own('SM-own-5', NOW);
    const taken = await Promise.all([
      ownIntakeTurn(db.database, 'SM-own-5', at(400)),
      ownIntakeTurn(db.database, 'SM-own-5', at(400)),
    ]);
    expect(taken.map((turn) => turn.status).sort()).toEqual(['owned', 'running']);
  });
});
