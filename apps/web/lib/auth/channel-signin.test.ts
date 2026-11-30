import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import {
  CHANNEL_SIGNIN_TTL_MS,
  channelSigninTokenBelongsToUser,
  consumeChannelSigninToken,
  consumeChannelSigninTokenById,
  mintChannelSigninTokens,
  presentChannelSigninToken,
  recallChannelSigninParent,
} from './channel-signin';

/**
 * The phone-channel sign-in token — the retired magic-link lifecycle, keyed on
 * user_id, because an SMS-onboarded parent has no email for a magic link to reach
 * and redeeming one would fork a second, empty account (the
 * resolver-keyed-on-unwritten-field shape).
 *
 * Over REAL Postgres because everything that matters here is SQL: the atomic
 * conditional burn that makes it single-use, the expiry read, and the
 * invalidate-prior-on-ask UPDATE.
 */

const NOW = new Date('2026-08-31T15:00:00.000Z');
const SMS_IDENTITY = 'sms:feedfacefeedface';

describe('channel sign-in tokens', () => {
  let db: TestDb;
  let userId: string;
  let familyId: string;

  beforeEach(async () => {
    db = await createTestDb();
    const seeded = await seedFamily(db.database);
    userId = seeded.parentUserId;
    familyId = seeded.familyId;
    await db.database
      .update(schema.users)
      .set({ externalAuthId: SMS_IDENTITY })
      .where(eq(schema.users.id, userId));
  });

  afterEach(async () => {
    await db.close();
  });

  /** One link's worth of the ask — what every case but the pair below needs. */
  async function mintOne(now: Date = NOW) {
    const [minted] = await mintChannelSigninTokens(db.database, {
      userId,
      familyId,
      count: 1,
      now,
    });
    if (!minted) throw new Error('no token minted');
    return minted;
  }

  it('stores only the hash, with a 15-minute expiry', async () => {
    const minted = await mintOne();

    const rows = await db.database.select().from(schema.channelSigninTokens);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) throw new Error('no token row');
    expect(row.userId).toBe(userId);
    expect(row.tokenHash).not.toContain(minted.token);
    expect(row.tokenHash).toHaveLength(64); // sha256 hex — never the token itself
    expect(row.consumedAt).toBeNull();
    expect(row.expiresAt.getTime()).toBe(NOW.getTime() + CHANNEL_SIGNIN_TTL_MS);
    expect(CHANNEL_SIGNIN_TTL_MS).toBe(15 * 60 * 1000);
  });

  it('invalidates the prior unconsumed token on a fresh ask', async () => {
    const first = await mintOne();
    await mintOne(new Date(NOW.getTime() + 1000));

    const stale = await consumeChannelSigninToken(first.token, db.database, {
      now: new Date(NOW.getTime() + 2000),
    });
    expect(stale.ok).toBe(false);
  });

  /**
   * The links of ONE message live alongside each other. A message that offers two
   * connectors carries two links, and a mint that invalidated its own sibling would
   * ship one that was dead before the text arrived.
   */
  it('issues a whole ask at once, each link redeemable on its own', async () => {
    const [calendar, gmail] = await mintChannelSigninTokens(db.database, {
      userId,
      familyId,
      count: 2,
      now: NOW,
    });
    if (!calendar || !gmail) throw new Error('expected two tokens');
    const later = new Date(NOW.getTime() + 1000);

    expect(calendar.token).not.toBe(gmail.token);
    expect(calendar.tokenId).not.toBe(gmail.tokenId);
    expect((await consumeChannelSigninToken(calendar.token, db.database, { now: later })).ok).toBe(
      true,
    );
    // The sibling survives the first tap — the parent connects both from one message.
    expect((await consumeChannelSigninToken(gmail.token, db.database, { now: later })).ok).toBe(
      true,
    );
  });

  /** The invalidation is per ASK, not per link: the next ask kills the whole previous
   * message, not just its last link. */
  it('kills every link of the prior ask, not only its last', async () => {
    const pair = await mintChannelSigninTokens(db.database, {
      userId,
      familyId,
      count: 2,
      now: NOW,
    });
    await mintOne(new Date(NOW.getTime() + 1000));

    for (const dead of pair) {
      const stale = await consumeChannelSigninToken(dead.token, db.database, {
        now: new Date(NOW.getTime() + 2000),
      });
      expect(stale.ok).toBe(false);
    }
  });

  it('redeems once and only once, resolving the identity the account already has', async () => {
    const minted = await mintOne();
    const later = new Date(NOW.getTime() + 60_000);

    const first = await consumeChannelSigninToken(minted.token, db.database, { now: later });
    expect(first).toEqual({ ok: true, identity: { id: SMS_IDENTITY, email: null } });

    // The replay: the conditional burn already matched nothing.
    const replay = await consumeChannelSigninToken(minted.token, db.database, { now: later });
    expect(replay.ok).toBe(false);

    const [row] = await db.database.select().from(schema.channelSigninTokens);
    expect(row?.consumedAt).not.toBeNull();
  });

  it('writes the redemption audit row (rule #6) — ids only, never the token', async () => {
    const minted = await mintOne();
    await consumeChannelSigninToken(minted.token, db.database, {
      now: new Date(NOW.getTime() + 1000),
    });

    const audits = await db.database
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'connector_link_signed_in'));
    expect(audits).toHaveLength(1);
    expect(audits[0]?.familyId).toBe(familyId);
    expect(audits[0]?.actor).toBe(userId);
    expect(JSON.stringify(audits[0])).not.toContain(minted.token);
  });

  it('refuses an expired token', async () => {
    const minted = await mintOne();
    const past = new Date(NOW.getTime() + CHANNEL_SIGNIN_TTL_MS + 1);

    expect((await consumeChannelSigninToken(minted.token, db.database, { now: past })).ok).toBe(
      false,
    );
    // Positive control for the expiry read: one millisecond inside the window works.
    const fresh = await mintOne();
    const inside = new Date(NOW.getTime() + CHANNEL_SIGNIN_TTL_MS - 1);
    expect((await consumeChannelSigninToken(fresh.token, db.database, { now: inside })).ok).toBe(
      true,
    );
  });

  it('refuses garbage and over-long probes without a table read', async () => {
    expect((await consumeChannelSigninToken('', db.database)).ok).toBe(false);
    expect((await consumeChannelSigninToken('x'.repeat(65), db.database)).ok).toBe(false);
  });

  it('signs the parent in on Redeem without burning the link', async () => {
    const minted = await mintOne();
    const later = new Date(NOW.getTime() + 60_000);

    const first = await presentChannelSigninToken(minted.token, db.database, { now: later });
    const second = await presentChannelSigninToken(minted.token, db.database, { now: later });

    expect(first).toEqual({
      ok: true,
      identity: { id: SMS_IDENTITY, email: null },
      tokenId: minted.tokenId,
    });
    expect(second.ok).toBe(true);
    const [row] = await db.database.select().from(schema.channelSigninTokens);
    expect(row?.consumedAt).toBeNull();
  });

  it('burns the presented token when consent succeeds, and only that token', async () => {
    const [calendar, gmail] = await mintChannelSigninTokens(db.database, {
      userId,
      familyId,
      count: 2,
      now: NOW,
    });
    if (!calendar || !gmail) throw new Error('expected two tokens');
    const later = new Date(NOW.getTime() + 60_000);
    await presentChannelSigninToken(calendar.token, db.database, { now: later });

    const burned = await consumeChannelSigninTokenById(db.database, {
      tokenId: calendar.tokenId,
      userId,
      now: later,
    });
    expect(burned).toEqual({ ok: true });
    expect(
      await channelSigninTokenBelongsToUser(db.database, {
        tokenId: calendar.tokenId,
        userId,
        now: later,
      }),
    ).toBe(false);
    expect((await presentChannelSigninToken(gmail.token, db.database, { now: later })).ok).toBe(
      true,
    );
    const again = await consumeChannelSigninTokenById(db.database, {
      tokenId: calendar.tokenId,
      userId,
      now: later,
    });
    expect(again).toEqual({ ok: false, reason: 'spent' });
  });

  it('recalls a spent token so a fresh link can be texted to that parent', async () => {
    const minted = await mintOne();
    const later = new Date(NOW.getTime() + 60_000);
    await consumeChannelSigninToken(minted.token, db.database, { now: later });

    const recalled = await recallChannelSigninParent(minted.token, db.database, { now: later });
    expect(recalled).toEqual({
      userId,
      familyId,
      tokenId: minted.tokenId,
      usable: false,
      confirmed: false,
    });
    expect(await recallChannelSigninParent('missing-token', db.database)).toBeNull();
  });

  it('refuses a token whose account has no identity to sign in as', async () => {
    await db.database
      .update(schema.users)
      .set({ externalAuthId: null })
      .where(eq(schema.users.id, userId));
    const minted = await mintOne();

    const result = await consumeChannelSigninToken(minted.token, db.database, {
      now: new Date(NOW.getTime() + 1000),
    });
    expect(result.ok).toBe(false);
  });
});
