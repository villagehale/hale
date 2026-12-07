import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { departCoParent } from '~/lib/channel/coparent/depart';
import { POLICY_VERSION } from '~/lib/consent';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { recordBrowserUseProfile, storeProviderSession } from '../signup/browser-use/vault';
import { runDeletionSweep } from './delete';
import {
  ORPHAN_CHECKOUT_WINDOW_MS,
  ORPHAN_MIN_AGE_MS,
  ORPHAN_TEXT_WINDOW_MS,
  ORPHAN_USER_SWEEP_ENABLED_ENV,
  emptyOrphanSweepSummary,
  runOrphanUserSweep,
  selectOrphanedUsers,
} from './orphan-users';

/**
 * VIL-355 follow-up · item 3 — the account nobody can reach and nothing will ever
 * remove.
 *
 * `runDeletionSweep` only ever deleted FAMILIES and let the cascade do the rest, so a
 * `users` row with no seat left anywhere survived with its name, its address, its
 * sign-in tokens and — in the case this exists for — a LIVE verified phone channel.
 * Against the real DDL, because "no remaining seat" is an anti-join and the four
 * user-scoped tables are only user-scoped in the schema.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const NOW = new Date('2026-09-16T14:12:00.000Z');

/** Older than every window the sweep waits out, so only the fact under test keeps anyone. */
const LONG_AGO = new Date('2026-01-05T15:00:00.000Z');

let db: TestDb;
let seq = 0;

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  // ARMED. Everything below asserts what the sweep DOES; the observe-only default is
  // its own test, and leaving it on by accident here would make every one of them pass
  // against a sweep that writes nothing.
  vi.stubEnv(ORPHAN_USER_SWEEP_ENABLED_ENV, 'true');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await db.exec(
    'truncate table families, users, sms_intake_sessions, pricing_checkout_payments, rate_limits, opt_out_held_messages, opt_out_read_holds, stranded_people cascade',
  );
});

async function seedFamily(): Promise<string> {
  seq += 1;
  const [family] = await db.database
    .insert(schema.families)
    .values({ displayName: `Household ${seq}`, provinceOrState: 'ON' })
    .returning({ id: schema.families.id });
  return family?.id as string;
}

interface SeedUser {
  userId: string;
  phone: string;
}

/** A person with a verified channel in this family, optionally seated. */
async function seedUser(
  familyId: string,
  options: { role?: 'primary_parent' | 'co_parent'; live?: boolean } = {},
): Promise<SeedUser> {
  seq += 1;
  const phone = `+1416555${6000 + seq}`;
  const [user] = await db.database
    .insert(schema.users)
    .values({
      externalAuthId: `sms:orphan-${seq}`,
      email: `orphan-${seq}@example.test`,
      name: 'Sam',
      createdAt: LONG_AGO,
    })
    .returning({ id: schema.users.id });
  const userId = user?.id as string;
  if (options.role) {
    await db.database.insert(schema.familyMembers).values({ familyId, userId, role: options.role });
  }
  await db.database.insert(schema.parentChannels).values({
    userId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: LONG_AGO,
    createdAt: LONG_AGO,
    ...(options.live === false ? { revokedAt: LONG_AGO } : {}),
  });
  await db.database.insert(schema.consentRecords).values({
    userId,
    familyId,
    consentType: 'sms_service_messages',
    granted: true,
    consentScope: 'sms_origination',
    policyVersion: POLICY_VERSION,
    grantedAt: NOW,
  });
  // The four tables that hang off users.id alone, and so survive every family cascade.
  await db.database.insert(schema.loopPrefs).values({ userId });
  await db.database.insert(schema.notificationPrefs).values({ userId });
  await db.database.insert(schema.channelSigninTokens).values({
    userId,
    tokenHash: `hash-${seq}`,
    expiresAt: new Date(NOW.getTime() + 900_000),
  });
  await db.database.insert(schema.phoneVerifications).values({
    userId,
    phoneE164Encrypted: encryptString(phone),
    codeHash: `code-${seq}`,
    expiresAt: new Date(LONG_AGO.getTime() + 600_000),
    lastSentAt: LONG_AGO,
    createdAt: LONG_AGO,
  });
  // The FIFTH user-scoped table, and the one the sweep must leave standing: a CASL
  // suppression that a right-to-erasure may not quietly turn back on.
  await db.database
    .insert(schema.emailOptOuts)
    .values({ userId, emailType: 'daily_digest', optedOutAt: NOW });
  return { userId, phone };
}

async function userScopedRowCount(userId: string): Promise<number> {
  const counts = await Promise.all([
    db.database.select({ userId: schema.loopPrefs.userId }).from(schema.loopPrefs),
    db.database.select({ userId: schema.notificationPrefs.userId }).from(schema.notificationPrefs),
    db.database
      .select({ userId: schema.channelSigninTokens.userId })
      .from(schema.channelSigninTokens),
    db.database
      .select({ userId: schema.phoneVerifications.userId })
      .from(schema.phoneVerifications),
  ]);
  return counts.flat().filter((r) => r.userId === userId).length;
}

async function identity(userId: string) {
  const [row] = await db.database
    .select({
      email: schema.users.email,
      name: schema.users.name,
      externalAuthId: schema.users.externalAuthId,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return row;
}

describe('the orphan-user sweep', () => {
  it('closes every live door on a seatless account, and leaves a seated one alone', async () => {
    const familyId = await seedFamily();
    const seated = await seedUser(familyId, { role: 'primary_parent' });
    const orphan = await seedUser(familyId);

    expect((await selectOrphanedUsers(db.database)).map((o) => o.userId)).toEqual([orphan.userId]);
    const summary = await runOrphanUserSweep(db.database, NOW);

    expect(summary).toEqual({
      ...emptyOrphanSweepSummary(),
      swept: 1,
      channelsRevoked: 1,
      consentWithdrawn: 1,
      scopedRowsDeleted: 4,
      identitiesAnonymised: 1,
      billingNoticesStripped: 0,
      sweptWithoutTrail: 0,
      observedOnly: 0,
      emailSuppressionRetained: 1,
    });
    // The orphan: no live channel, nothing user-scoped, no identity.
    const [channel] = await db.database
      .select({ revokedAt: schema.parentChannels.revokedAt })
      .from(schema.parentChannels)
      .where(eq(schema.parentChannels.userId, orphan.userId));
    expect(channel?.revokedAt).toEqual(NOW);
    expect(await userScopedRowCount(orphan.userId)).toBe(0);
    expect(await identity(orphan.userId)).toEqual({
      email: null,
      name: null,
      externalAuthId: null,
    });
    // The CASL evidence is KEPT — the encrypted number is why the users row survives.
    const kept = await db.database
      .select({ id: schema.parentChannels.id })
      .from(schema.parentChannels)
      .where(eq(schema.parentChannels.userId, orphan.userId));
    expect(kept).toHaveLength(1);
    // The withdrawal is APPENDED, never an update (the house ledger convention).
    const consents = await db.database
      .select({ granted: schema.consentRecords.granted })
      .from(schema.consentRecords)
      .where(eq(schema.consentRecords.userId, orphan.userId));
    expect(consents.map((c) => c.granted).sort()).toEqual([false, true]);
    // Rule #6: one row per person, in the household whose channel record they hold.
    const audits = await db.database
      .select({
        actionTaken: schema.auditLog.actionTaken,
        targetId: schema.auditLog.targetId,
        familyId: schema.auditLog.familyId,
      })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'orphan_user_erased'));
    expect(audits).toEqual([
      { actionTaken: 'orphan_user_erased', targetId: orphan.userId, familyId },
    ]);

    // THE POSITIVE CONTROL: the seated parent is untouched, row for row.
    expect(await userScopedRowCount(seated.userId)).toBe(4);
    expect(await identity(seated.userId)).toMatchObject({ name: 'Sam' });
    const [seatedChannel] = await db.database
      .select({ revokedAt: schema.parentChannels.revokedAt })
      .from(schema.parentChannels)
      .where(eq(schema.parentChannels.userId, seated.userId));
    expect(seatedChannel?.revokedAt).toBeNull();
  });

  /**
   * M2 · the default. Everything this sweep does is irreversible, and its FIRST tick is
   * its largest — every historically departed co-parent at once. So off it selects and
   * counts exactly what it would close, and writes nothing.
   */
  it('counts what it WOULD close and writes nothing until it is armed', async () => {
    vi.stubEnv(ORPHAN_USER_SWEEP_ENABLED_ENV, '');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const familyId = await seedFamily();
    await seedUser(familyId, { role: 'primary_parent' });
    const orphan = await seedUser(familyId);

    const observed = await runOrphanUserSweep(db.database, NOW);

    expect(observed).toEqual({
      ...emptyOrphanSweepSummary(),
      swept: 0,
      channelsRevoked: 0,
      consentWithdrawn: 0,
      scopedRowsDeleted: 0,
      identitiesAnonymised: 0,
      billingNoticesStripped: 0,
      sweptWithoutTrail: 0,
      observedOnly: 1,
      emailSuppressionRetained: 0,
    });
    // Row for row, the account is exactly as it was.
    expect(await identity(orphan.userId)).toMatchObject({ name: 'Sam' });
    expect(await userScopedRowCount(orphan.userId)).toBe(4);
    const [channel] = await db.database
      .select({ revokedAt: schema.parentChannels.revokedAt })
      .from(schema.parentChannels)
      .where(eq(schema.parentChannels.userId, orphan.userId));
    expect(channel?.revokedAt).toBeNull();
    expect(
      await db.database
        .select({ id: schema.auditLog.id })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.actionTaken, 'orphan_user_erased')),
    ).toEqual([]);

    // THE POSITIVE CONTROL: armed, the same account on the same tick is closed — so the
    // zeroes above are the flag's doing and not an empty fixture's.
    vi.stubEnv(ORPHAN_USER_SWEEP_ENABLED_ENV, 'true');
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({
      swept: 1,
      observedOnly: 0,
    });
    expect(await identity(orphan.userId)).toMatchObject({ name: null });
  });

  /**
   * M1 · the fifth user-scoped table. `email_opt_outs` hangs off `users.id` with no
   * family column, exactly like the four the sweep empties, and it is the one that must
   * survive: deleting a suppression can only ever make a later send look lawful.
   */
  it('leaves the CASL email suppression standing, and says that it did', async () => {
    const familyId = await seedFamily();
    const orphan = await seedUser(familyId);

    const summary = await runOrphanUserSweep(db.database, NOW);

    expect(summary).toMatchObject({ swept: 1, emailSuppressionRetained: 1 });
    const kept = await db.database
      .select({ emailType: schema.emailOptOuts.emailType })
      .from(schema.emailOptOuts)
      .where(eq(schema.emailOptOuts.userId, orphan.userId));
    expect(kept).toEqual([{ emailType: 'daily_digest' }]);
  });

  it('runs to a fixed point — a second pass finds nothing left to do', async () => {
    const familyId = await seedFamily();
    await seedUser(familyId, { role: 'primary_parent' });
    await seedUser(familyId);

    await runOrphanUserSweep(db.database, NOW);
    const again = await runOrphanUserSweep(db.database, NOW);

    expect(again).toEqual({
      ...emptyOrphanSweepSummary(),
      swept: 0,
      channelsRevoked: 0,
      consentWithdrawn: 0,
      scopedRowsDeleted: 0,
      identitiesAnonymised: 0,
      billingNoticesStripped: 0,
      sweptWithoutTrail: 0,
      observedOnly: 0,
      emailSuppressionRetained: 0,
    });
  });

  it('never touches an account that was never provisioned into a household', async () => {
    // A web signup with no family and no channel is not an orphan, it is a new user —
    // the predicate is "had a household and lost it", never "has no household".
    await db.database
      .insert(schema.users)
      .values({ email: 'brand-new@example.test', name: 'Jo' })
      .returning({ id: schema.users.id });

    expect(await selectOrphanedUsers(db.database)).toEqual([]);
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ swept: 0 });
    const [row] = await db.database
      .select({ email: schema.users.email })
      .from(schema.users)
      .where(eq(schema.users.email, 'brand-new@example.test'));
    expect(row?.email).toBe('brand-new@example.test');
  });

  it('picks up the co-parent a real departure left behind', async () => {
    const familyId = await seedFamily();
    await seedUser(familyId, { role: 'primary_parent' });
    const leaving = await seedUser(familyId, { role: 'co_parent' });

    // The grant above is stamped `NOW`. A withdrawal only supersedes it by being
    // newer — the same instant is a tie, and id order is not insertion order.
    const departedAt = new Date(NOW.getTime() + 1);
    const departure = await departCoParent(db.database, {
      familyId,
      actorUserId: leaving.userId,
      now: departedAt,
    });
    expect(departure).toMatchObject({ outcome: 'departed', identityRetained: true });
    // Before the sweep, the thing depart.ts names as the gap: the row is still theirs.
    expect(await identity(leaving.userId)).toMatchObject({ name: 'Sam' });
    expect(await userScopedRowCount(leaving.userId)).toBe(4);

    // A departure an hour old can still be a mistake: the age floor starts at the departure.
    const kept = await runOrphanUserSweep(db.database, new Date(departedAt.getTime() + 3_600_000));
    expect(kept).toMatchObject({ swept: 0, kept: { too_new: 1 } });

    const summary = await runOrphanUserSweep(
      db.database,
      new Date(departedAt.getTime() + ORPHAN_MIN_AGE_MS),
    );

    // The departure already revoked the channel and appended the withdrawal, so those
    // two counts are zero — and that is the point of counting them separately.
    expect(summary).toEqual({
      ...emptyOrphanSweepSummary(),
      swept: 1,
      channelsRevoked: 0,
      consentWithdrawn: 0,
      scopedRowsDeleted: 4,
      identitiesAnonymised: 1,
      billingNoticesStripped: 0,
      // The departure left their household standing, so the audit row has a home.
      sweptWithoutTrail: 0,
      observedOnly: 0,
      emailSuppressionRetained: 1,
    });
    expect(await identity(leaving.userId)).toEqual({
      email: null,
      name: null,
      externalAuthId: null,
    });
  });

  /**
   * The case the module's own header claims and could not reach: the household was
   * ERASED, so `parent_channels` cascaded away with it and the person who held the
   * channel became invisible to a candidate set built from channel rows. Their name,
   * their address and their sign-in identity survived the erasure they asked for.
   */
  it('reaches the parent whose household was erased on this very tick', async () => {
    const doomed = await seedFamily();
    const erased = await seedUser(doomed, { role: 'primary_parent' });
    const living = await seedFamily();
    const stays = await seedUser(living, { role: 'primary_parent' });
    await db.database
      .update(schema.families)
      .set({ scheduledDeletionAt: new Date(NOW.getTime() - 1_000) })
      .where(eq(schema.families.id, doomed));

    const summary = await runDeletionSweep(db.database, NOW, async () => {});

    expect(summary).toMatchObject({
      erased: 1,
      orphans: {
        swept: 1,
        scopedRowsDeleted: 4,
        identitiesAnonymised: 1,
        billingNoticesStripped: 0,
        // No household is left to hold their audit row — named, never folded into the
        // rest of the tally (rule #11). The cron logs it.
        sweptWithoutTrail: 1,
      },
    });
    expect(await identity(erased.userId)).toEqual({
      email: null,
      name: null,
      externalAuthId: null,
    });
    expect(await userScopedRowCount(erased.userId)).toBe(0);

    // THE POSITIVE CONTROL: a parent whose household was not due is untouched.
    expect(await identity(stays.userId)).toMatchObject({ name: 'Sam' });
    expect(await userScopedRowCount(stays.userId)).toBe(4);
  });

  it('is part of the lifecycle sweep, not a second cron', async () => {
    const familyId = await seedFamily();
    await seedUser(familyId, { role: 'primary_parent' });
    await seedUser(familyId);

    const summary = await runDeletionSweep(db.database, NOW, async () => {});

    expect(summary).toMatchObject({
      erased: 0,
      purgedObjects: 0,
      orphans: { swept: 1, identitiesAnonymised: 1 },
    });
  });
});

describe('who the orphan sweep never touches', () => {
  const ago = (ms: number) => new Date(NOW.getTime() - ms);
  const OTHER_PHONE = '+14165550150';

  /** The exclusion, then its positive control: the same person without the fact IS swept. */
  async function expectKeptOnlyBy(
    userId: string,
    reason: string,
    takeAway: () => Promise<unknown>,
  ) {
    const held = await runOrphanUserSweep(db.database, NOW);
    expect(held).toMatchObject({ swept: 0, channelsRevoked: 0, kept: { [reason]: 1 } });
    expect(await identity(userId)).toMatchObject({ name: 'Sam' });
    expect(await userScopedRowCount(userId)).toBe(4);
    expect(await erasures()).toEqual([]);

    await takeAway();
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ swept: 1 });
    expect(await identity(userId)).toEqual({ email: null, name: null, externalAuthId: null });
  }

  async function erasures() {
    return db.database
      .select({ targetId: schema.auditLog.targetId })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'orphan_user_erased'));
  }

  async function orphan(): Promise<SeedUser & { hash: string; familyId: string }> {
    const familyId = await seedFamily();
    const seeded = await seedUser(familyId);
    return { ...seeded, hash: phoneBlindIndex(seeded.phone), familyId };
  }

  function seedSession(values: Partial<typeof schema.smsIntakeSessions.$inferInsert>) {
    return db.database.insert(schema.smsIntakeSessions).values({
      phoneHash: phoneBlindIndex(OTHER_PHONE),
      phoneEncrypted: encryptString(OTHER_PHONE),
      state: 'awaiting_place',
      dataEncrypted: encryptString('{}'),
      createdAt: LONG_AGO,
      updatedAt: LONG_AGO,
      ...values,
    });
  }

  function seedPurchase(values: Partial<typeof schema.pricingCheckoutPayments.$inferInsert>) {
    seq += 1;
    return db.database.insert(schema.pricingCheckoutPayments).values({
      stripeSessionId: `cs_test_${seq}`,
      tier: 'plus',
      stripeSubscriptionId: `sub_test_${seq}`,
      createdAt: LONG_AGO,
      ...values,
    });
  }

  it.each([
    ['their number', (o: { hash: string }) => ({ phoneHash: o.hash })],
    ['their account, on another number', (o: { userId: string }) => ({ userId: o.userId })],
  ])('keeps someone with an open intake session on %s', async (_on, values) => {
    const o = await orphan();
    await seedSession(values(o));
    await expectKeptOnlyBy(o.userId, 'open_intake', () =>
      db.database.update(schema.smsIntakeSessions).set({ closedAt: LONG_AGO }),
    );
  });

  it('keeps someone with an unbound paid subscription, however old it is', async () => {
    const o = await orphan();
    await seedPurchase({ phoneE164Hash: o.hash });
    await expectKeptOnlyBy(o.userId, 'unbound_purchase', () =>
      db.database.update(schema.pricingCheckoutPayments).set({ endedAt: LONG_AGO }),
    );
  });

  it('keeps someone whose number is the one a checkout code went to', async () => {
    const o = await orphan();
    await seedPurchase({
      stripeSessionId: 'cs_test_code',
      phoneE164Hash: phoneBlindIndex(OTHER_PHONE),
    });
    await db.database.insert(schema.pricingCheckoutCodes).values({
      stripeSessionId: 'cs_test_code',
      phoneE164Encrypted: encryptString(o.phone),
      phoneE164Hash: o.hash,
      codeHash: 'x',
      expiresAt: LONG_AGO,
      createdAt: LONG_AGO,
    });
    await expectKeptOnlyBy(o.userId, 'unbound_purchase', () =>
      db.database.update(schema.pricingCheckoutPayments).set({ boundAt: LONG_AGO }),
    );
  });

  it('keeps an account whose sign-in number, not its channel number, is on the purchase', async () => {
    const o = await orphan();
    const hash = phoneBlindIndex(OTHER_PHONE);
    await db.database
      .update(schema.users)
      .set({ externalAuthId: `sms:${hash}` })
      .where(eq(schema.users.id, o.userId));
    await seedPurchase({ phoneE164Hash: hash });
    await expectKeptOnlyBy(o.userId, 'unbound_purchase', () =>
      db.database.delete(schema.pricingCheckoutPayments),
    );
  });

  const WITHIN = ago(ORPHAN_CHECKOUT_WINDOW_MS - 1);
  const PAST = ago(ORPHAN_CHECKOUT_WINDOW_MS);
  it.each([
    ['created', 'phoneE164Hash', { createdAt: WITHIN, endedAt: LONG_AGO }, { createdAt: PAST }],
    ['bound', 'boundPhoneE164Hash', { boundAt: WITHIN }, { boundAt: PAST }],
    ['ended', 'phoneE164Hash', { endedAt: WITHIN }, { endedAt: PAST }],
  ] as const)(
    'keeps someone whose checkout was %s inside the window, and not past it',
    async (_what, hashColumn, recent, past) => {
      const o = await orphan();
      await seedPurchase({ [hashColumn]: o.hash, ...recent });
      await expectKeptOnlyBy(o.userId, 'recent_checkout', () =>
        db.database.update(schema.pricingCheckoutPayments).set(past),
      );
    },
  );

  it('keeps someone whose number got a checkout code inside the window', async () => {
    const o = await orphan();
    await seedPurchase({ stripeSessionId: 'cs_test_recent', boundAt: LONG_AGO });
    await db.database.insert(schema.pricingCheckoutCodes).values({
      stripeSessionId: 'cs_test_recent',
      phoneE164Encrypted: encryptString(o.phone),
      phoneE164Hash: o.hash,
      codeHash: 'x',
      expiresAt: WITHIN,
      createdAt: WITHIN,
    });
    await expectKeptOnlyBy(o.userId, 'recent_checkout', () =>
      db.database.update(schema.pricingCheckoutCodes).set({ createdAt: PAST }),
    );
  });

  it('keeps someone whose number texted inside the window, whatever that text came to', async () => {
    const o = await orphan();
    await db.database.insert(schema.rateLimits).values({
      identifier: o.hash,
      route: 'sms-inbound',
      windowStart: ago(ORPHAN_TEXT_WINDOW_MS - 1),
      count: 1,
    });
    // Another limiter of the same number says nothing of a text, however recent it is.
    await db.database.insert(schema.rateLimits).values({
      identifier: o.hash,
      route: 'sms-otp-verify',
      windowStart: ago(1_000),
      count: 1,
    });
    await expectKeptOnlyBy(o.userId, 'recent_text', () =>
      db.database
        .update(schema.rateLimits)
        .set({ windowStart: ago(ORPHAN_TEXT_WINDOW_MS) })
        .where(eq(schema.rateLimits.route, 'sms-inbound')),
    );
  });

  it('keeps someone with a held text that has not been read', async () => {
    const o = await orphan();
    await db.database.insert(schema.optOutHeldMessages).values({
      providerMessageId: 'held-1',
      phoneHash: o.hash,
      heldAt: LONG_AGO,
      nextReadAt: LONG_AGO,
    });
    await expectKeptOnlyBy(o.userId, 'unread_text', () =>
      db.database.delete(schema.optOutHeldMessages),
    );
  });

  it('keeps someone with a hold from before holds named their text', async () => {
    const o = await orphan();
    await db.database
      .insert(schema.optOutReadHolds)
      .values({ phoneHash: o.hash, heldAt: LONG_AGO });
    await expectKeptOnlyBy(o.userId, 'unread_text', () =>
      db.database.delete(schema.optOutReadHolds),
    );
  });

  const YOUNG = ago(ORPHAN_MIN_AGE_MS - 1);
  const OF_AGE = ago(ORPHAN_MIN_AGE_MS);
  it.each([
    ['account', (at: Date) => db.database.update(schema.users).set({ createdAt: at })],
    ['channel', (at: Date) => db.database.update(schema.parentChannels).set({ createdAt: at })],
    [
      'verification',
      (at: Date) => db.database.update(schema.parentChannels).set({ verifiedAt: at }),
    ],
    ['departure', (at: Date) => db.database.update(schema.parentChannels).set({ revokedAt: at })],
    [
      'phone code',
      (at: Date) => db.database.update(schema.phoneVerifications).set({ createdAt: at }),
    ],
    [
      'resent phone code',
      (at: Date) => db.database.update(schema.phoneVerifications).set({ lastSentAt: at }),
    ],
  ])('waits out the age floor from the newest %s, to the millisecond', async (_what, setAt) => {
    const o = await orphan();
    await setAt(YOUNG);
    await expectKeptOnlyBy(o.userId, 'too_new', () => setAt(OF_AGE));
  });

  it('holds back only the person the fact is about', async () => {
    const o = await orphan();
    const other = await orphan();
    await seedSession({ phoneHash: o.hash });
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ swept: 1 });
    expect(await identity(o.userId)).toMatchObject({ name: 'Sam' });
    expect(await identity(other.userId)).toMatchObject({ name: null });
  });

  it('observe-only leaves the kept out of what it would close', async () => {
    vi.stubEnv(ORPHAN_USER_SWEEP_ENABLED_ENV, '');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const o = await orphan();
    await orphan();
    await seedSession({ phoneHash: o.hash });
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({
      observedOnly: 1,
      kept: { open_intake: 1 },
    });
  });

  it.each([
    'sms_intake_sessions',
    'pricing_checkout_payments',
    'pricing_checkout_codes',
    'rate_limits',
    'opt_out_held_messages',
    'opt_out_read_holds',
  ])(
    'closes nobody while %s cannot be read, and says how many it could not read',
    async (table) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const o = await orphan();
      const other = await orphan();
      await db.exec(`alter table ${table} rename to ${table}_away`);
      try {
        expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ swept: 0, failed: 2 });
      } finally {
        await db.exec(`alter table ${table}_away rename to ${table}`);
      }
      expect(error).toHaveBeenCalledTimes(2);
      expect(await identity(o.userId)).toMatchObject({ name: 'Sam' });
      expect(await identity(other.userId)).toMatchObject({ name: 'Sam' });
      expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ swept: 2, failed: 0 });
    },
  );

  it.each(['phone_verifications', 'stranded_people'])(
    'throws before anyone is read while %s, which names the people, cannot be read',
    async (table) => {
      const o = await orphan();
      await db.exec(`alter table ${table} rename to ${table}_away`);
      try {
        await expect(runOrphanUserSweep(db.database, NOW)).rejects.toThrow();
      } finally {
        await db.exec(`alter table ${table}_away rename to ${table}`);
      }
      expect(await identity(o.userId)).toMatchObject({ name: 'Sam' });
      expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ swept: 1 });
    },
  );

  /** Runs `happens` after the selection, just before the first person's transaction. */
  function beforeFirstErasure(happens: () => Promise<unknown>) {
    const real = db.database.transaction.bind(db.database);
    vi.spyOn(db.database, 'transaction').mockImplementationOnce(async (run, config) => {
      await happens();
      return real(run, config);
    });
  }

  it.each([
    [
      'start onboarding',
      'open_intake',
      (o: { hash: string }) => seedSession({ phoneHash: o.hash }),
    ],
    [
      'are seated again',
      'seated',
      (o: { userId: string; familyId: string }) =>
        db.database
          .insert(schema.familyMembers)
          .values({ familyId: o.familyId, userId: o.userId, role: 'co_parent' }),
    ],
  ])('keeps people who %s after they were selected', async (_what, reason, happens) => {
    const o = await orphan();
    beforeFirstErasure(() => happens(o));
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({
      swept: 0,
      kept: { [reason]: 1 },
    });
    expect(await identity(o.userId)).toMatchObject({ name: 'Sam' });
  });

  it('a stranded person who starts onboarding after they were selected stays recorded', async () => {
    const o = await orphan();
    await db.database.delete(schema.families).where(eq(schema.families.id, o.familyId));
    const row = {
      userId: o.userId,
      phoneHash: o.hash,
      letGoAt: LONG_AGO,
      askedAt: LONG_AGO,
      createdAt: NOW,
    };
    await db.database.insert(schema.strandedPeople).values(row);
    beforeFirstErasure(() => seedSession({ userId: o.userId }));
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({
      swept: 0,
      kept: { open_intake: 1 },
    });
    expect(await db.database.select().from(schema.strandedPeople)).toEqual([row]);

    // That row is all a later run finds them by: their channel went with the household.
    await db.database.update(schema.smsIntakeSessions).set({ closedAt: NOW });
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ swept: 1 });
    expect(await identity(o.userId)).toMatchObject({ name: null });
  });

  async function erasedHousehold() {
    const o = await orphan();
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId: o.familyId, userId: o.userId, role: 'primary_parent' });
    await db.database
      .update(schema.families)
      .set({ scheduledDeletionAt: ago(1_000) })
      .where(eq(schema.families.id, o.familyId));
    return o;
  }
  const erase = async () => (await runDeletionSweep(db.database, NOW, async () => {})).orphans;

  it('a recent text or a young channel does not outlive the erasure a household asked for', async () => {
    const o = await erasedHousehold();
    await db.database.update(schema.parentChannels).set({ createdAt: ago(1_000) });
    await db.database.insert(schema.rateLimits).values({
      identifier: o.hash,
      route: 'sms-inbound',
      windowStart: ago(3_600_000),
      count: 1,
    });
    expect(await erase()).toMatchObject({ swept: 1, strandedWaiting: 0 });
    expect(await identity(o.userId)).toMatchObject({ name: null });
  });

  it('the age floor still holds a parent who keeps a channel record in another household', async () => {
    const o = await erasedHousehold();
    const standing = await seedFamily();
    await db.database.insert(schema.parentChannels).values({
      userId: o.userId,
      familyId: standing,
      phoneE164Encrypted: encryptString(OTHER_PHONE),
      phoneE164Hash: phoneBlindIndex(OTHER_PHONE),
      createdAt: LONG_AGO,
      revokedAt: YOUNG,
    });
    expect(await erase()).toMatchObject({ swept: 0, kept: { too_new: 1 }, strandedWaiting: 1 });
  });

  async function orphanWithPortalLogin(profileId: string) {
    const familyId = await seedFamily();
    const orphan = await seedUser(familyId);
    const stored = await storeProviderSession(db.database, {
      familyId,
      parentUserId: orphan.userId,
      providerHost: 'portal.example-rec.test',
      storageState: {
        cookies: [{ name: 'SID', value: 'c', domain: '.example-rec.test' }],
      },
      capturedAt: NOW,
    });
    if (!stored.ok) throw new Error(stored.reason);
    const [session] = await db.database
      .select({
        id: schema.providerSignupSessions.id,
        capturedAt: schema.providerSignupSessions.capturedAt,
      })
      .from(schema.providerSignupSessions)
      .where(eq(schema.providerSignupSessions.id, stored.id));
    await recordBrowserUseProfile(db.database, {
      sessionRowId: stored.id,
      profileId,
      parentUserId: orphan.userId,
      capturedAt: session?.capturedAt as Date,
    });
    return { ...orphan, familyId };
  }

  function stubPortalFetch(status: number) {
    const calls: { method: string; url: string; body: string }[] = [];
    vi.stubEnv('BROWSER_USE_API_KEY', 'test-key');
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', 'https://hooks.slack.test/ops-fixture');
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const target = String(url);
      calls.push({ method: init?.method ?? 'GET', url: target, body: String(init?.body ?? '') });
      if (target.startsWith('https://api.browser-use.com/') && init?.method === 'DELETE') {
        return new Response(null, { status });
      }
      if (target === 'https://hooks.slack.test/ops-fixture') {
        return new Response('ok', { status: 200 });
      }
      throw new Error('unexpected fetch');
    });
    return calls;
  }

  it('closes a person only after Browser Use deletes their portal login', async () => {
    const orphan = await orphanWithPortalLogin('profile-person');
    const calls = stubPortalFetch(204);
    const summary = await runOrphanUserSweep(db.database, NOW);
    expect(summary.portalLogins).toEqual({
      unanswered: 0,
      notConfigured: 0,
      page: 'nothing_to_page',
    });
    expect(summary.swept).toBe(1);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'DELETE https://api.browser-use.com/api/v4/profiles/profile-person',
    ]);
    expect(
      calls.some((call) => /resend|sendgrid|postmark|mailgun|ses\.amazonaws/i.test(call.url)),
    ).toBe(false);
    const sessions = await db.database
      .select({ id: schema.providerSignupSessions.id })
      .from(schema.providerSignupSessions)
      .where(eq(schema.providerSignupSessions.parentUserId, orphan.userId));
    expect(sessions).toEqual([]);
    expect(await identity(orphan.userId)).toEqual({
      email: null,
      name: null,
      externalAuthId: null,
    });
    vi.unstubAllGlobals();
  });

  it('keeps the person and the login, and pages #ops, when Browser Use will not answer', async () => {
    const orphan = await orphanWithPortalLogin('profile-waiting');
    const calls = stubPortalFetch(503);
    const summary = await runOrphanUserSweep(db.database, NOW);
    expect(summary.swept).toBe(0);
    expect(summary.portalLogins).toMatchObject({ unanswered: 1, page: 'paged' });
    const posted = calls.find((call) => call.url === 'https://hooks.slack.test/ops-fixture');
    expect(posted?.body).toContain('erasure_portal_login');
    expect(posted?.body).toContain('unanswered');
    expect(posted?.body).not.toContain('profile-waiting');
    expect(posted?.body).not.toContain(orphan.userId);
    expect(
      calls.some((call) => /resend|sendgrid|postmark|mailgun|ses\.amazonaws/i.test(call.url)),
    ).toBe(false);
    const [session] = await db.database
      .select({ profile: schema.providerSignupSessions.browserUseProfileId })
      .from(schema.providerSignupSessions)
      .where(eq(schema.providerSignupSessions.parentUserId, orphan.userId));
    expect(session?.profile).toBe('profile-waiting');
    expect(await identity(orphan.userId)).toMatchObject({ email: expect.stringContaining('@') });
    vi.unstubAllGlobals();
  });
});
