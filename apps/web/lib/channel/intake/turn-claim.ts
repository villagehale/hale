import { randomUUID } from 'node:crypto';
import { type Database, schema } from '@hale/db';
import { and, eq, isNull, lt } from 'drizzle-orm';
import { LINQ_INBOUND_MAX_DURATION_SECONDS } from '~/lib/channel/linq/signature';

/**
 * VIL-237 / audit P1-4 — claiming an intake turn, so one inbound text is one turn.
 *
 * The machine's step-4 duplicate check reads `session.lastProviderId` — a value saved
 * only AFTER the turn's model calls and sends — so a Linq resend past its webhook timeout
 * (LINQ_WEBHOOK_TIMEOUT_MS) arriving mid-turn passed it and ran the whole turn again: two
 * welcome texts, doubled extractor spend, and a last-write-wins session clobber (the
 * exact resend race migration 0085's comment records firing in production for the
 * post-intake leg). Pre-provisioning sessions write no channel_messages row, so the 0085
 * unique index cannot arbitrate the early funnel; this claim is that arbiter's home.
 *
 * THE INSERT IS THE CLAIM (relay-claim.ts's rule). Not a select-then-insert, which is
 * two statements with a race between them, and not the in-row lastProviderId, which is
 * one session's opinion written after the fact. The unique index on provider_message_id
 * (migration 0106) decides atomically.
 *
 * The intake machine does not keep that insert. It leases the row ({@link ownIntakeTurn},
 * the same primitive as an Apple-ID email turn, VIL-777): a finished claim is a duplicate,
 * a young unfinished one asks Linq to redeliver, and one older than the turn's life is
 * taken over by a single update that rotates the row id. {@link claimIntakeTurn} stays
 * the boolean insert for a burst sibling. A crash leaves `completed_at` NULL (rule #11).
 * Retention is housekeeping only: the exactly-once property is the unique index's.
 */

/** Long enough that no Linq redelivery — including its multi-hour fallback retries —
 * can outlive it, and short enough that the table stays a day of texts. */
const CLAIM_RETENTION_HOURS = 24;

/** One Linq idempotency key per bubble of this inbound. A retry sends the same key. */
export function intakeBubbleSendKey(providerMessageId: string, index: number): string {
  return `intake:${providerMessageId}:${index}`;
}

/** One live intake turn per phone. Never completed: a finished phone row can never be
 * taken over. Released when the turn returns, so the next text can lease it. */
export function intakePhoneLeaseId(phoneHash: string): string {
  return `phone:${phoneHash}`;
}

async function sweepExpiredClaims(database: Database, at: Date): Promise<void> {
  await database
    .delete(schema.smsIntakeTurnClaims)
    .where(
      lt(
        schema.smsIntakeTurnClaims.claimedAt,
        new Date(at.getTime() - CLAIM_RETENTION_HOURS * 3_600_000),
      ),
    );
}

/** True for the first delivery of this provider message id, false for every one
 * after it — including deliveries racing a turn that is still running. */
export async function claimIntakeTurn(
  database: Database,
  providerMessageId: string,
  at: Date,
): Promise<boolean> {
  await sweepExpiredClaims(database, at);
  return insertIntakeTurnClaim(database, providerMessageId, at);
}

/** The claim alone, for a caller whose transaction it belongs to. */
export async function insertIntakeTurnClaim(
  database: Database,
  providerMessageId: string,
  at: Date,
): Promise<boolean> {
  const claimed = await database
    .insert(schema.smsIntakeTurnClaims)
    .values({ providerMessageId, claimedAt: at })
    .onConflictDoNothing({ target: schema.smsIntakeTurnClaims.providerMessageId })
    .returning({ id: schema.smsIntakeTurnClaims.id });

  return claimed.length > 0;
}

export async function readIntakeTurnClaim(
  database: Database,
  providerMessageId: string,
): Promise<{ claimedAt: Date; completedAt: Date | null } | null> {
  const [claim] = await database
    .select({
      claimedAt: schema.smsIntakeTurnClaims.claimedAt,
      completedAt: schema.smsIntakeTurnClaims.completedAt,
    })
    .from(schema.smsIntakeTurnClaims)
    .where(eq(schema.smsIntakeTurnClaims.providerMessageId, providerMessageId))
    .limit(1);
  return claim ?? null;
}

/**
 * Whether an earlier delivery already ran this provider id as a claimed turn. Read-only,
 * for the known-number path, which must not take a claim (it can fall through to C1) and
 * is where the resend of an answer lands once that answer seated the number.
 */
export async function intakeTurnClaimed(
  database: Database,
  providerMessageId: string,
): Promise<boolean> {
  const rows = await database
    .select({ providerMessageId: schema.smsIntakeTurnClaims.providerMessageId })
    .from(schema.smsIntakeTurnClaims)
    .where(eq(schema.smsIntakeTurnClaims.providerMessageId, providerMessageId));
  return rows.some((row) => row.providerMessageId === providerMessageId);
}

/**
 * Gives the provider id back, so a turn that could not be written can be re-driven.
 * A crash still leaves the claim (completed_at NULL). An unwritten moment is not a
 * crash: the same text must run again once the model is back, and a claim that
 * stayed would answer the retry `duplicate`.
 */
export async function releaseIntakeTurn(
  database: Database,
  providerMessageId: string,
): Promise<void> {
  await database
    .delete(schema.smsIntakeTurnClaims)
    .where(eq(schema.smsIntakeTurnClaims.providerMessageId, providerMessageId));
}

/** Stamps the claimed turn finished. A claim whose completed_at stays NULL past the
 * turn's own lifetime is the named crash residue (rule #11) — a text that was claimed
 * and never answered — and it is a row an operator can count, never a silence.
 * False: another delivery of this text had finished it. */
export async function completeIntakeTurn(
  database: Database,
  providerMessageId: string,
  at: Date,
): Promise<boolean> {
  const completed = await database
    .update(schema.smsIntakeTurnClaims)
    .set({ completedAt: at })
    .where(
      and(
        eq(schema.smsIntakeTurnClaims.providerMessageId, providerMessageId),
        isNull(schema.smsIntakeTurnClaims.completedAt),
      ),
    )
    .returning({ id: schema.smsIntakeTurnClaims.id });
  return completed.length > 0;
}

/** The inbound function's whole life and half a minute more: a turn claimed before this
 * long ago, and not finished, is no longer running. A slow one is never run twice. */
const OWNED_TURN_LIFE_MS = (LINQ_INBOUND_MAX_DURATION_SECONDS + 30) * 1000;

export function ownedTurnStaleBefore(now: Date): Date {
  return new Date(now.getTime() - OWNED_TURN_LIFE_MS);
}

export type OwnedTurn =
  | { status: 'owned'; token: string }
  | { status: 'completed' }
  /** Another delivery has it, or had it and died less than a function's life ago. */
  | { status: 'running' };

/**
 * A claim its owner holds by token, for a lane whose whole turn can run again (VIL-777).
 * A death after {@link claimIntakeTurn} refuses every redelivery; here the first one after
 * the dead turn's life takes the claim over. The row id is the token and the takeover
 * rotates it, so a turn that was taken over can neither finish nor release the new one's.
 */
export async function ownIntakeTurn(
  database: Database,
  providerMessageId: string,
  now: Date,
): Promise<OwnedTurn> {
  await sweepExpiredClaims(database, now);
  const claims = schema.smsIntakeTurnClaims;
  const [claimed] = await database
    .insert(claims)
    .values({ providerMessageId, claimedAt: now })
    .onConflictDoNothing({ target: claims.providerMessageId })
    .returning({ id: claims.id });
  if (claimed) return { status: 'owned', token: claimed.id };
  const [taken] = await database
    .update(claims)
    .set({ id: randomUUID(), claimedAt: now })
    .where(
      and(
        eq(claims.providerMessageId, providerMessageId),
        isNull(claims.completedAt),
        lt(claims.claimedAt, ownedTurnStaleBefore(now)),
      ),
    )
    .returning({ id: claims.id });
  if (taken) return { status: 'owned', token: taken.id };
  const state = await ownedTurnState(database, providerMessageId, now);
  return { status: state === 'completed' ? 'completed' : 'running' };
}

/** What an earlier delivery of this text left. `free`: none, or one that died. */
export async function ownedTurnState(
  database: Database,
  providerMessageId: string,
  now: Date,
): Promise<'free' | 'running' | 'completed'> {
  const claims = schema.smsIntakeTurnClaims;
  const [held] = await database
    .select({ claimedAt: claims.claimedAt, completedAt: claims.completedAt })
    .from(claims)
    .where(eq(claims.providerMessageId, providerMessageId));
  if (!held) return 'free';
  if (held.completedAt) return 'completed';
  return held.claimedAt < ownedTurnStaleBefore(now) ? 'free' : 'running';
}

export async function completeOwnedTurn(
  database: Database,
  token: string,
  at: Date,
): Promise<void> {
  await database
    .update(schema.smsIntakeTurnClaims)
    .set({ completedAt: at })
    .where(eq(schema.smsIntakeTurnClaims.id, token));
}

/** Gives the text back so a redelivery runs it. Never one that finished. */
export async function releaseOwnedTurn(database: Database, token: string): Promise<void> {
  await database
    .delete(schema.smsIntakeTurnClaims)
    .where(
      and(eq(schema.smsIntakeTurnClaims.id, token), isNull(schema.smsIntakeTurnClaims.completedAt)),
    );
}

/**
 * The drain's delete of an unfinished claim. Only a row already past its life.
 * A takeover refreshes `claimedAt` in the same moment the drain read "free", so
 * a delete by message id alone would remove the new owner's row.
 */
export async function releaseStaleUnfinishedClaim(
  database: Database,
  providerMessageId: string,
  now: Date,
): Promise<void> {
  const claims = schema.smsIntakeTurnClaims;
  await database
    .delete(claims)
    .where(
      and(
        eq(claims.providerMessageId, providerMessageId),
        isNull(claims.completedAt),
        lt(claims.claimedAt, ownedTurnStaleBefore(now)),
      ),
    );
}

/** The process that held this token has stopped. The row stays unfinished, claimed
 * before the lease window, so the next delivery takes it over. Epoch would be swept
 * as retention and the takeover would never run. A token that no longer owns the row
 * changes nothing. */
export async function yieldOwnedTurn(database: Database, token: string, now: Date): Promise<void> {
  await database
    .update(schema.smsIntakeTurnClaims)
    .set({ claimedAt: new Date(ownedTurnStaleBefore(now).getTime() - 1_000) })
    .where(
      and(eq(schema.smsIntakeTurnClaims.id, token), isNull(schema.smsIntakeTurnClaims.completedAt)),
    );
}
