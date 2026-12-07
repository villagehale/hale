import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { OPS_PAGE_ROUTE, pageOps } from '~/lib/monitoring/failure-page';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { DELETION_GRACE_MS, runDeletionSweep } from './delete';
import {
  ORPHAN_USER_SWEEP_ENABLED_ENV,
  dropStrandedWhileOff,
  runOrphanUserSweep,
} from './orphan-users';
import {
  ERASURE_PROMISE_MS,
  STRANDED_OFF_RETENTION_MS,
  STRANDED_WAIT_PAGE_MS,
} from './stranded-people';

/**
 * VIL-820 · a person whose household was erased is found again by a later sweep until they
 * are closed. Against the real DDL, through the real sweeps.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const NOW = new Date('2026-12-02T15:32:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LONG_AGO = new Date('2026-01-05T15:00:00.000Z');
const WEBHOOK = 'https://hooks.example.test/ops';
const OTHER_PHONE = '+14165550199';
/** A number no household in these tests holds. */
const NOBODYS_PHONE = '+14165550198';
const later = (ms: number) => new Date(NOW.getTime() + ms);
const NEXT_RUN = later(HOUR);

let db: TestDb;
let seq = 0;
let posted: string[] = [];

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  vi.stubEnv(ORPHAN_USER_SWEEP_ENABLED_ENV, 'true');
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('OPS_SLACK_WEBHOOK_URL', WEBHOOK);
  posted = [];
  vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
    if (url === WEBHOOK) posted.push(JSON.parse(init?.body ?? '{}').text);
    return new Response('ok', { status: 200 });
  });
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await db.exec(
    'truncate table families, users, sms_intake_sessions, pricing_checkout_payments, rate_limits, opt_out_held_messages, opt_out_read_holds, stranded_people cascade',
  );
});

interface Parent {
  userId: string;
  familyId: string;
  phone: string;
  hash: string;
}

async function seedHousehold(): Promise<string> {
  const [family] = await db.database
    .insert(schema.families)
    .values({ displayName: 'Household', provinceOrState: 'ON' })
    .returning({ id: schema.families.id });
  return family?.id as string;
}

function seedChannel(
  parent: { userId: string; familyId: string; phone: string },
  revokedAt: Date | null = null,
) {
  return db.database.insert(schema.parentChannels).values({
    userId: parent.userId,
    familyId: parent.familyId,
    phoneE164Encrypted: encryptString(parent.phone),
    phoneE164Hash: phoneBlindIndex(parent.phone),
    verifiedAt: LONG_AGO,
    createdAt: LONG_AGO,
    revokedAt,
  });
}

/** A seated parent on a number of their own, which is also their sign-in. */
async function seedParent(
  options: { revokedAt?: Date | null; seated?: boolean } = {},
): Promise<Parent> {
  seq += 1;
  const familyId = await seedHousehold();
  const phone = `+1416555${String(100 + (seq % 90)).padStart(4, '0')}`;
  const hash = phoneBlindIndex(phone);
  const [user] = await db.database
    .insert(schema.users)
    .values({
      externalAuthId: `sms:${hash}`,
      email: `stranded-${seq}@example.test`,
      name: 'Sam',
      createdAt: LONG_AGO,
    })
    .returning({ id: schema.users.id });
  const userId = user?.id as string;
  if (options.seated !== false) {
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId, userId, role: 'primary_parent' });
  }
  await seedChannel({ userId, familyId, phone }, options.revokedAt ?? null);
  return { userId, familyId, phone, hash };
}

/** A second adult of a household, with no channel in it. */
async function seedMember(
  familyId: string,
  account: Partial<typeof schema.users.$inferInsert>,
): Promise<string> {
  const [user] = await db.database
    .insert(schema.users)
    .values({ name: 'Sam', createdAt: LONG_AGO, ...account })
    .returning({ id: schema.users.id });
  const userId = user?.id as string;
  await db.database.insert(schema.familyMembers).values({ familyId, userId, role: 'co_parent' });
  return userId;
}

/** When everyone of a {@link scheduled} household asked: its erasure is a second overdue. */
const ASKED = new Date(NOW.getTime() - 1_000 - DELETION_GRACE_MS);

async function scheduled(parent: Parent, askedAt: Date = ASKED): Promise<Parent> {
  await db.database
    .update(schema.families)
    .set({ scheduledDeletionAt: new Date(askedAt.getTime() + DELETION_GRACE_MS) })
    .where(eq(schema.families.id, parent.familyId));
  return parent;
}

/** Their household is gone and only its row of them is left. */
async function stranded(
  letGoAt: Date = LONG_AGO,
  createdAt: Date = new Date(NOW.getTime() - HOUR),
  askedAt: Date = new Date(createdAt.getTime() - DELETION_GRACE_MS),
): Promise<Parent> {
  const parent = await seedParent();
  await db.database.delete(schema.families).where(eq(schema.families.id, parent.familyId));
  await db.database
    .insert(schema.strandedPeople)
    .values({ userId: parent.userId, phoneHash: parent.hash, letGoAt, askedAt, createdAt });
  return parent;
}

const erase = (removeObject = async (_path: string) => {}) =>
  runDeletionSweep(db.database, NOW, removeObject);

const rows = () =>
  db.database.select().from(schema.strandedPeople).orderBy(schema.strandedPeople.phoneHash);

async function name(userId: string) {
  const [row] = await db.database
    .select({ name: schema.users.name })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return row?.name;
}

function seedSession(values: Partial<typeof schema.smsIntakeSessions.$inferInsert>) {
  return db.database.insert(schema.smsIntakeSessions).values({
    phoneHash: phoneBlindIndex(NOBODYS_PHONE),
    phoneEncrypted: encryptString(NOBODYS_PHONE),
    state: 'awaiting_place',
    dataEncrypted: encryptString('{}'),
    createdAt: LONG_AGO,
    updatedAt: LONG_AGO,
    ...values,
  });
}

const closeSessions = () => db.database.update(schema.smsIntakeSessions).set({ closedAt: NOW });

describe('a person a household’s erasure stranded', () => {
  it('is kept, then closed by a later run once the fact is gone, with no new erasure in between', async () => {
    const parent = await scheduled(await seedParent());
    await seedSession({ userId: parent.userId });

    expect(await erase()).toMatchObject({
      erased: 1,
      orphans: { swept: 0, kept: { open_intake: 1 }, strandedWaiting: 1 },
    });
    expect(await name(parent.userId)).toBe('Sam');
    // Exactly what a later run needs: the account, its number's index, and three clocks.
    expect(await rows()).toEqual([
      {
        userId: parent.userId,
        phoneHash: parent.hash,
        letGoAt: NOW,
        askedAt: ASKED,
        createdAt: NOW,
      },
    ]);
    // Still there, still kept: the fact has not gone.
    expect(await runOrphanUserSweep(db.database, NEXT_RUN)).toMatchObject({
      swept: 0,
      kept: { open_intake: 1 },
      strandedWaiting: 1,
    });

    await closeSessions();
    expect(await runOrphanUserSweep(db.database, later(2 * HOUR))).toMatchObject({
      swept: 1,
      sweptWithoutTrail: 1,
      strandedWaiting: 0,
    });
    expect(await name(parent.userId)).toBeNull();
    expect(await rows()).toEqual([]);
  });

  it('closes on the run that erases the household when nothing keeps them, and leaves no row', async () => {
    const parent = await scheduled(await seedParent());
    expect((await erase()).orphans).toMatchObject({ swept: 1, strandedWaiting: 0 });
    expect(await name(parent.userId)).toBeNull();
    expect(await rows()).toEqual([]);
  });

  it('carries the time each number was let go, not the time of the erasure', async () => {
    const revokedAt = new Date('2026-11-20T09:00:00.000Z');
    const parent = await scheduled(await seedParent({ revokedAt }));
    await seedChannel({ ...parent, phone: OTHER_PHONE });
    await seedSession({ userId: parent.userId });
    await erase();
    const held = new Map((await rows()).map((row) => [row.phoneHash, row.letGoAt]));
    expect(held).toEqual(
      new Map([
        [parent.hash, revokedAt],
        [phoneBlindIndex(OTHER_PHONE), NOW],
      ]),
    );
  });

  it.each([
    ['live first', null, LONG_AGO],
    ['live last', LONG_AGO, null],
  ])('a number recorded twice was let go at the newest, %s', async (_order, first, second) => {
    const parent = await scheduled(await seedParent({ revokedAt: first }));
    await seedChannel(parent, second);
    await seedSession({ userId: parent.userId });
    await erase();
    expect((await rows()).map((row) => row.letGoAt)).toEqual([NOW]);
  });

  it('a member with no channel there is recorded by the number they sign in with', async () => {
    const parent = await scheduled(await seedParent());
    const partner = await seedMember(parent.familyId, {
      externalAuthId: `sms:${phoneBlindIndex(OTHER_PHONE)}`,
    });
    await seedSession({ userId: parent.userId });
    await seedSession({ userId: partner, phoneHash: phoneBlindIndex(OTHER_PHONE) });
    await erase();
    expect(new Map((await rows()).map((row) => [row.userId, row]))).toEqual(
      new Map([
        [
          parent.userId,
          {
            userId: parent.userId,
            phoneHash: parent.hash,
            letGoAt: NOW,
            askedAt: ASKED,
            createdAt: NOW,
          },
        ],
        [
          partner,
          {
            userId: partner,
            phoneHash: phoneBlindIndex(OTHER_PHONE),
            letGoAt: NOW,
            askedAt: ASKED,
            createdAt: NOW,
          },
        ],
      ]),
    );
    await closeSessions();
    expect(await runOrphanUserSweep(db.database, NEXT_RUN)).toMatchObject({ swept: 2 });
    expect(await name(partner)).toBeNull();
  });

  it.each([
    ['on', 'true'],
    ['off', ''],
  ])(
    'a person seated again is recorded again when that household is erased too, though they hold no channel there, with the sweep %s',
    async (_state, flag) => {
      vi.stubEnv(ORPHAN_USER_SWEEP_ENABLED_ENV, flag);
      const parent = await stranded();
      const second = await seedHousehold();
      await db.database
        .insert(schema.familyMembers)
        .values({ familyId: second, userId: parent.userId, role: 'co_parent' });
      await runOrphanUserSweep(db.database, NOW);
      expect(await rows()).toEqual([]);

      await scheduled({ ...parent, familyId: second });
      await seedSession({ userId: parent.userId });
      expect(await erase()).toMatchObject({ erased: 1, orphans: { strandedWaiting: 1 } });
      expect(await rows()).toEqual([
        {
          userId: parent.userId,
          phoneHash: parent.hash,
          letGoAt: NOW,
          askedAt: ASKED,
          createdAt: NOW,
        },
      ]);
    },
  );

  it('nothing names a number for a member with no channel there whose sign-in is not one', async () => {
    const parent = await scheduled(await seedParent());
    const partner = await seedMember(parent.familyId, { externalAuthId: 'google-subject' });
    await seedSession({ userId: parent.userId });
    await erase();
    expect((await rows()).map((row) => row.userId)).toEqual([parent.userId]);
    expect(await name(partner)).toBe('Sam');
  });

  it('a household whose deletion was called off after it was selected is not erased', async () => {
    const parent = await scheduled(await seedParent());
    // The last step before the DELETE's own transaction.
    const real = db.database.transaction.bind(db.database);
    vi.spyOn(db.database, 'transaction').mockImplementation(async (run, config) => {
      await db.database
        .update(schema.families)
        .set({ scheduledDeletionAt: null })
        .where(eq(schema.families.id, parent.familyId));
      return real(run, config);
    });
    await expect(erase()).rejects.toThrow('no deletion is scheduled');
    expect(await db.database.select({ id: schema.families.id }).from(schema.families)).toEqual([
      { id: parent.familyId },
    ]);
    expect(await rows()).toEqual([]);

    // Positive control: the same household, still scheduled, goes.
    vi.restoreAllMocks();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    await scheduled(parent);
    expect(await erase()).toMatchObject({ erased: 1 });
  });

  it('is written with the DELETE or not at all', async () => {
    const parent = await scheduled(await seedParent());
    await db.exec(`
      create function refuse_delete() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$;
      create constraint trigger refuse_family_delete after delete on families initially deferred for each row execute function refuse_delete();
    `);
    try {
      await expect(erase()).rejects.toThrow();
    } finally {
      await db.exec(
        'drop trigger refuse_family_delete on families; drop function refuse_delete();',
      );
    }
    expect(await rows()).toEqual([]);
    // Positive control: the same household, with the DELETE allowed, records its person.
    await seedSession({ userId: parent.userId });
    expect(await erase()).toMatchObject({ erased: 1 });
    expect(await rows()).toHaveLength(1);
  });
});

describe('an error after the delete loses nobody', () => {
  it('the next household’s files cannot be removed', async () => {
    const parents = [await scheduled(await seedParent()), await scheduled(await seedParent())];
    for (const { familyId } of parents) {
      await db.database.insert(schema.children).values({
        familyId,
        name: 'Pip',
        dateOfBirth: '2023-01-10',
        avatarPath: `avatars/${familyId}/pip`,
      });
    }
    let removals = 0;
    await expect(
      erase(async () => {
        removals += 1;
        if (removals === 2) throw new Error('storage is down');
      }),
    ).rejects.toThrow('storage is down');
    const [lost] = await rows();
    expect(parents.map((p) => p.userId)).toContain(lost?.userId);
    expect(await name(lost?.userId as string)).toBe('Sam');

    expect(await runOrphanUserSweep(db.database, NEXT_RUN)).toMatchObject({ swept: 1 });
    expect(await name(lost?.userId as string)).toBeNull();
    // Positive control: the parent whose household still stands is untouched.
    const standing = parents.find((p) => p.userId !== lost?.userId) as Parent;
    expect(await name(standing.userId)).toBe('Sam');
  });

  it('the people cannot be selected', async () => {
    const parent = await scheduled(await seedParent());
    await db.exec('alter table loop_prefs rename to loop_prefs_away');
    try {
      await expect(erase()).rejects.toThrow();
    } finally {
      await db.exec('alter table loop_prefs_away rename to loop_prefs');
    }
    expect(await name(parent.userId)).toBe('Sam');
    expect(await runOrphanUserSweep(db.database, NEXT_RUN)).toMatchObject({ swept: 1 });
    expect(await name(parent.userId)).toBeNull();
  });

  it('one person’s closing throws: the rest are closed, and they are closed next time', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const parents = [await stranded(), await stranded(), await stranded()];
    const [unlucky] = [...parents].sort((a, b) => a.userId.localeCompare(b.userId));
    await db.exec(`
      create function refuse_close() returns trigger language plpgsql as $$ begin raise exception 'refused for %', old.name; end $$;
      create trigger refuse_close before update on users for each row when (old.id = '${unlucky?.userId}') execute function refuse_close();
    `);
    try {
      expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({
        swept: 2,
        failed: 1,
        strandedWaiting: 1,
      });
    } finally {
      await db.exec('drop trigger refuse_close on users; drop function refuse_close();');
    }
    expect((await rows()).map((row) => row.userId)).toEqual([unlucky?.userId]);
    // Named in the log by the error's name alone: no id, and no word of the row.
    expect(error).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).toContain('orphan sweep');
    expect(logged).not.toContain('Sam');
    expect(logged).not.toContain(unlucky?.userId as string);

    expect(await runOrphanUserSweep(db.database, NEXT_RUN)).toMatchObject({ swept: 1, failed: 0 });
    expect(await name(unlucky?.userId as string)).toBeNull();
    expect(await rows()).toEqual([]);
  });

  it('one person’s facts cannot be read: the rest are closed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const parents = [await stranded(), await stranded()];
    const [first, second] = [...parents].sort((a, b) => a.userId.localeCompare(b.userId));
    const real = db.client.query.bind(db.client);
    vi.spyOn(db.client, 'query').mockImplementation((async (
      text: string,
      params: unknown[] = [],
      ...rest: unknown[]
    ) => {
      if (text.includes('"sms_intake_sessions"') && params.includes(first?.userId)) {
        throw new Error('connection lost');
      }
      return (real as (...args: unknown[]) => unknown)(text, params, ...rest);
    }) as typeof db.client.query);
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ swept: 1, failed: 1 });
    expect(await name(first?.userId as string)).toBe('Sam');
    expect(await name(second?.userId as string)).toBeNull();
  });
});

describe('a number that changed hands', () => {
  const LET_GO = new Date('2026-06-01T12:00:00.000Z');
  const NEXT_HOLDERS = new Date(LET_GO.getTime());
  const THEIRS = new Date(LET_GO.getTime() - 1);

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

  const FACTS: [string, (hash: string, at: Date) => Promise<unknown>][] = [
    ['open_intake', (phoneHash, createdAt) => seedSession({ phoneHash, createdAt })],
    ['unbound_purchase', (phoneE164Hash, createdAt) => seedPurchase({ phoneE164Hash, createdAt })],
    [
      'unbound_purchase',
      async (phoneE164Hash, createdAt) => {
        await seedPurchase({ stripeSessionId: 'cs_test_code' });
        await db.database.insert(schema.pricingCheckoutCodes).values({
          stripeSessionId: 'cs_test_code',
          phoneE164Encrypted: encryptString(OTHER_PHONE),
          phoneE164Hash,
          codeHash: 'x',
          expiresAt: createdAt,
          createdAt,
        });
      },
    ],
    [
      'unread_text',
      (phoneHash, heldAt) =>
        db.database
          .insert(schema.optOutHeldMessages)
          .values({ providerMessageId: 'held-1', phoneHash, heldAt, nextReadAt: heldAt }),
    ],
    [
      'unread_text',
      (phoneHash, heldAt) =>
        db.database.insert(schema.optOutReadHolds).values({ phoneHash, heldAt }),
    ],
  ];

  describe.each([
    ['a person whose household was erased', () => stranded(LET_GO)],
    ['a person whose household stands', () => seedParent({ seated: false, revokedAt: LET_GO })],
  ])('%s', (_who, seed) => {
    it.each(FACTS)('is not kept by the next holder’s %s', async (_reason, happens) => {
      const parent = await seed();
      await happens(parent.hash, NEXT_HOLDERS);
      expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ swept: 1 });
      expect(await name(parent.userId)).toBeNull();
    });

    it.each(FACTS)(
      'is kept by their own %s, from before they let it go',
      async (reason, happens) => {
        const parent = await seed();
        await happens(parent.hash, THEIRS);
        expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({
          swept: 0,
          kept: { [reason]: 1 },
        });
        expect(await name(parent.userId)).toBe('Sam');
      },
    );

    it('is kept by a fact that names their account, whatever its number and its age', async () => {
      const parent = await seed();
      await seedSession({ userId: parent.userId, phoneHash: parent.hash, createdAt: NEXT_HOLDERS });
      expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({
        swept: 0,
        kept: { open_intake: 1 },
      });
    });
  });

  it.each([
    [
      'text',
      'recent_text',
      (hash: string, at: Date) =>
        db.database
          .insert(schema.rateLimits)
          .values({ identifier: hash, route: 'sms-inbound', windowStart: at, count: 1 }),
    ],
    [
      'bound purchase',
      'recent_checkout',
      (hash: string, at: Date) => seedPurchase({ boundPhoneE164Hash: hash, boundAt: at }),
    ],
  ])('the next holder’s recent %s does not keep the old holder', async (_what, reason, happens) => {
    // Let go past the age floor, so only the text or the purchase can keep them.
    const letGo = new Date(NOW.getTime() - 30 * DAY);
    const old = await seedParent({ seated: false, revokedAt: letGo });
    const still = await seedParent({ seated: false });
    await happens(old.hash, new Date(NOW.getTime() - DAY));
    await happens(still.hash, new Date(NOW.getTime() - DAY));
    // Positive control: the same fact on a number its holder never let go of keeps them.
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({
      swept: 1,
      kept: { [reason]: 1 },
    });
    expect(await name(old.userId)).toBeNull();
    expect(await name(still.userId)).toBe('Sam');
  });

  it('a number held again counts every fact on it', async () => {
    const parent = await seedParent({ seated: false, revokedAt: LET_GO });
    await seedChannel(parent);
    await seedSession({ phoneHash: parent.hash, createdAt: NEXT_HOLDERS });
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({
      swept: 0,
      kept: { open_intake: 1 },
    });
  });

  it('a number still held counts every fact on it, whatever older record let it go', async () => {
    const parent = await seedParent({ seated: false });
    await seedChannel(parent, LET_GO);
    await seedSession({ phoneHash: parent.hash, createdAt: NEXT_HOLDERS });
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({
      swept: 0,
      kept: { open_intake: 1 },
    });
  });

  it.each([
    ['newest first', LET_GO, LONG_AGO],
    ['oldest first', LONG_AGO, LET_GO],
  ])('a number let go twice was let go the second time, %s', async (_order, first, second) => {
    const parent = await seedParent({ seated: false, revokedAt: first });
    await seedChannel(parent, second);
    await seedSession({ phoneHash: parent.hash, createdAt: THEIRS });
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ kept: { open_intake: 1 } });
  });

  it('the old holder of an erased household is closed on that run, and the new holder’s intake stands', async () => {
    const parent = await scheduled(await seedParent({ revokedAt: LET_GO }));
    await seedSession({ phoneHash: parent.hash, createdAt: new Date(NOW.getTime() - HOUR) });
    expect((await erase()).orphans).toMatchObject({ swept: 1, strandedWaiting: 0 });
    expect(await name(parent.userId)).toBeNull();
    const [session] = await db.database
      .select({ closedAt: schema.smsIntakeSessions.closedAt })
      .from(schema.smsIntakeSessions);
    expect(session).toEqual({ closedAt: null });
  });

  it('a sign-in number no row names was let go when the household was erased', async () => {
    const parent = await stranded(LET_GO, LET_GO);
    const hash = phoneBlindIndex(OTHER_PHONE);
    await db.database
      .update(schema.users)
      .set({ externalAuthId: `sms:${hash}` })
      .where(eq(schema.users.id, parent.userId));
    await seedSession({ phoneHash: hash, createdAt: THEIRS });
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ kept: { open_intake: 1 } });
    await db.database.update(schema.smsIntakeSessions).set({ createdAt: NEXT_HOLDERS });
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ swept: 1 });
  });
});

describe('a name read from Google', () => {
  const givenName = async (userId: string) => {
    const [row] = await db.database
      .select({ givenName: schema.users.googleGivenName })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    return row?.givenName;
  };
  const nameFromGoogle = (userId: string) =>
    db.database
      .update(schema.users)
      .set({ googleGivenName: 'Sam' })
      .where(eq(schema.users.id, userId));

  it('goes with the rest of their identity', async () => {
    const parent = await stranded();
    await nameFromGoogle(parent.userId);
    const standing = await seedParent();
    await nameFromGoogle(standing.userId);
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ swept: 1 });
    expect(await givenName(parent.userId)).toBeNull();
    expect(await givenName(standing.userId)).toBe('Sam');
  });

  it('is an identity still to close when it is the only one left', async () => {
    const parent = await stranded();
    await db.database
      .update(schema.users)
      .set({ email: null, name: null, externalAuthId: null })
      .where(eq(schema.users.id, parent.userId));
    await nameFromGoogle(parent.userId);
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ swept: 1 });
    expect(await givenName(parent.userId)).toBeNull();
  });

  it('keeps their row while it is the only identity left', async () => {
    vi.stubEnv(ORPHAN_USER_SWEEP_ENABLED_ENV, '');
    const named = await stranded();
    const empty = await stranded();
    for (const { userId } of [named, empty]) {
      await db.database
        .update(schema.users)
        .set({ email: null, name: null, externalAuthId: null })
        .where(eq(schema.users.id, userId));
    }
    await nameFromGoogle(named.userId);
    await runOrphanUserSweep(db.database, NOW);
    expect((await rows()).map((row) => row.userId)).toEqual([named.userId]);
  });
});

describe('the rows go when there is nobody left to close', () => {
  it.each([
    ['sooner', -3 * DAY, -3 * DAY],
    ['later', 3 * DAY, 0],
  ])(
    'a number two households held keeps the first row’s age, the newer time, and the day asked first: the standing row asked %s',
    async (_when, offset, expected) => {
      const parent = await scheduled(await seedParent());
      const letGoAt = new Date(NOW.getTime() - 3 * DAY);
      const createdAt = new Date(NOW.getTime() - 2 * DAY);
      await db.database.insert(schema.strandedPeople).values({
        userId: parent.userId,
        phoneHash: parent.hash,
        letGoAt,
        askedAt: new Date(ASKED.getTime() + offset),
        createdAt,
      });
      await seedSession({ userId: parent.userId });
      await erase();
      expect(await rows()).toEqual([
        {
          userId: parent.userId,
          phoneHash: parent.hash,
          letGoAt: NOW,
          askedAt: new Date(ASKED.getTime() + expected),
          createdAt,
        },
      ]);
    },
  );

  it('a number two households held keeps the newer time when it is the standing row’s', async () => {
    const parent = await scheduled(await seedParent({ revokedAt: LONG_AGO }));
    const standing = {
      userId: parent.userId,
      phoneHash: parent.hash,
      letGoAt: new Date(NOW.getTime() - 3 * DAY),
      askedAt: ASKED,
      createdAt: new Date(NOW.getTime() - 2 * DAY),
    };
    await db.database.insert(schema.strandedPeople).values(standing);
    await seedSession({ userId: parent.userId });
    await erase();
    expect(await rows()).toEqual([standing]);
  });

  it('a person seated in another household keeps no row of the erased one', async () => {
    const parent = await scheduled(await seedParent());
    const other = await seedHousehold();
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId: other, userId: parent.userId, role: 'co_parent' });
    expect((await erase()).orphans).toMatchObject({ swept: 0, strandedWaiting: 0 });
    expect(await rows()).toEqual([]);
    expect(await name(parent.userId)).toBe('Sam');
  });

  it('two households of one person erased on one run carry both numbers', async () => {
    const parent = await scheduled(await seedParent({ revokedAt: LONG_AGO }));
    const familyId = await seedHousehold();
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId, userId: parent.userId, role: 'co_parent' });
    await seedChannel({ userId: parent.userId, familyId, phone: OTHER_PHONE });
    await scheduled({ ...parent, familyId });
    await seedSession({ userId: parent.userId });
    expect((await erase()).orphans).toMatchObject({ kept: { open_intake: 1 }, strandedWaiting: 1 });
    expect((await rows()).map((row) => row.phoneHash).sort()).toEqual(
      [parent.hash, phoneBlindIndex(OTHER_PHONE)].sort(),
    );
  });

  it('a person closed before their household was erased keeps no row', async () => {
    const parent = await seedParent({ seated: false, revokedAt: LONG_AGO });
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ swept: 1 });
    await scheduled(parent);
    expect((await erase()).orphans).toMatchObject({ swept: 0, strandedWaiting: 0 });
    expect(await rows()).toEqual([]);
  });

  it('a person seated again after they were selected is kept and keeps no row', async () => {
    const parent = await stranded();
    const familyId = await seedHousehold();
    const real = db.database.transaction.bind(db.database);
    vi.spyOn(db.database, 'transaction').mockImplementationOnce(async (run, config) => {
      await db.database
        .insert(schema.familyMembers)
        .values({ familyId, userId: parent.userId, role: 'co_parent' });
      return real(run, config);
    });
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({
      swept: 0,
      kept: { seated: 1 },
      strandedWaiting: 0,
    });
    expect(await rows()).toEqual([]);
    expect(await name(parent.userId)).toBe('Sam');
  });

  it('a person whose seat went between the two reads keeps their row', async () => {
    const parent = await stranded();
    const familyId = await seedHousehold();
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId, userId: parent.userId, role: 'co_parent' });
    const real = db.database.transaction.bind(db.database);
    vi.spyOn(db.database, 'transaction').mockImplementationOnce(async (run, config) => {
      await db.database
        .delete(schema.familyMembers)
        .where(eq(schema.familyMembers.userId, parent.userId));
      return real(run, config);
    });
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ strandedWaiting: 1 });
    expect(await runOrphanUserSweep(db.database, NEXT_RUN)).toMatchObject({ swept: 1 });
  });

  it('the rows go with the users row', async () => {
    const parent = await stranded();
    expect(await rows()).toHaveLength(1);
    await db.database.delete(schema.users).where(eq(schema.users.id, parent.userId));
    expect(await rows()).toEqual([]);
  });
});

describe('what is locked before it is read or written', () => {
  /**
   * The rows of a table a transaction holds locked, this strongly or more, just before each of
   * its statements that match. A row's `xmax` alone does not say: the stamp outlives the lock,
   * and every seat and channel seeded here left its foreign key's. So the lock is asked for
   * again in a savepoint. A row the transaction holds keeps the transaction's stamp, and any
   * other takes the savepoint's.
   */
  function heldBefore(
    statement: RegExp,
    lock: 'update' | 'key share',
    table: 'users' | 'families',
  ): string[][] {
    const held: string[][] = [];
    const real = db.client.transaction.bind(db.client);
    vi.spyOn(db.client, 'transaction').mockImplementation((run) =>
      real((tx) => {
        const query = tx.query.bind(tx);
        tx.query = (async (text: string, ...rest: unknown[]) => {
          if (statement.test(text)) {
            await query('savepoint look');
            await query(`select id from ${table} for ${lock}`);
            const { rows: own } = await query<{ id: string }>(
              `select id from ${table} where xmax = pg_current_xact_id()::xid order by id`,
            );
            await query('rollback to savepoint look');
            held.push(own.map(({ id }) => id));
          }
          return (query as (...args: unknown[]) => unknown)(text, ...rest);
        }) as typeof tx.query;
        return run(tx);
      }),
    );
    return held;
  }

  // Negative control: a person and a household that nothing below has a reason to lock.
  beforeEach(async () => {
    await seedParent();
  });

  async function seatedAgain(): Promise<Parent> {
    const parent = await stranded();
    const familyId = await seedHousehold();
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId, userId: parent.userId, role: 'co_parent' });
    return parent;
  }

  it.each([
    ['closed', () => stranded()],
    ['forgotten', seatedAgain],
  ])('a person who is %s, before their facts are read again', async (_what, seed) => {
    const { userId } = await seed();
    const held = heldBefore(/^select "user_id" from "family_members"/, 'update', 'users');
    await runOrphanUserSweep(db.database, NOW);
    expect(held).toEqual([[userId]]);
    expect(await rows()).toEqual([]);
  });

  it('a household, before its channels and its seats are read', async () => {
    const { familyId } = await scheduled(await seedParent());
    const held = heldBefore(
      /^select .*"user_id".* from "(?:parent_channels|family_members)" .*"family_id" = /,
      'update',
      'families',
    );
    expect(await erase()).toMatchObject({ erased: 1 });
    expect(held).toEqual([[familyId], [familyId]]);
  });

  it('everyone recorded, before their rows are written', async () => {
    const parent = await scheduled(await seedParent());
    const partner = await seedMember(parent.familyId, {
      externalAuthId: `sms:${phoneBlindIndex(OTHER_PHONE)}`,
    });
    const held = heldBefore(/^insert into "stranded_people"/, 'key share', 'users');
    expect(await erase()).toMatchObject({ erased: 1 });
    expect(held).toEqual([[parent.userId, partner].sort()]);
  });
});

describe('a person who waits too long', () => {
  const keep = async (waitedMs: number) => {
    const parent = await stranded(LONG_AGO, new Date(NOW.getTime() - waitedMs));
    await seedSession({ userId: parent.userId, phoneHash: parent.hash });
    return parent;
  };

  it('pages #ops with counts only, once a day', async () => {
    const late = [await keep(STRANDED_WAIT_PAGE_MS + 1), await keep(STRANDED_WAIT_PAGE_MS + DAY)];
    await keep(HOUR);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({
      strandedWaiting: 3,
      strandedOverdue: 2,
      strandedPage: 'paged',
    });
    expect(posted).toEqual(['Hale: ops page. site erased_person_waiting. count 2.']);
    for (const parent of late) {
      expect(posted[0]).not.toContain(parent.userId);
      expect(posted[0]).not.toContain(parent.hash);
    }

    expect(await runOrphanUserSweep(db.database, NEXT_RUN)).toMatchObject({
      strandedOverdue: 2,
      strandedPage: 'already_paged',
    });
    expect(posted).toHaveLength(1);
    expect(await runOrphanUserSweep(db.database, later(DAY))).toMatchObject({
      strandedPage: 'paged',
    });
    expect(posted).toHaveLength(2);
  });

  it('does not page for anyone who has waited exactly that long, or who is closed on this run', async () => {
    await keep(STRANDED_WAIT_PAGE_MS);
    await stranded(LONG_AGO, new Date(NOW.getTime() - STRANDED_WAIT_PAGE_MS - DAY));
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({
      swept: 1,
      strandedWaiting: 1,
      strandedOverdue: 0,
      strandedPage: 'nothing_to_page',
    });
    expect(posted).toEqual([]);
  });

  it('a page that does not leave is named, and the next run tries again', async () => {
    await keep(STRANDED_WAIT_PAGE_MS + 1);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', async () => new Response('no', { status: 500 }));
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({
      strandedPage: 'page_failed',
    });
    const claims = await db.database
      .select({ id: schema.rateLimits.id })
      .from(schema.rateLimits)
      .where(eq(schema.rateLimits.route, OPS_PAGE_ROUTE));
    expect(claims).toEqual([]);
  });

  it('another site still pages once an hour', async () => {
    const page = { site: 'opt_out_hold_id_collision' as const, facts: {} };
    const post = async () => 'sent' as const;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await pageOps(db.database, page, { post, now: NOW })).toBe('paged');
    expect(await pageOps(db.database, page, { post, now: NEXT_RUN })).toBe('paged');
  });
});

describe('while the sweep is off', () => {
  beforeEach(() => {
    vi.stubEnv(ORPHAN_USER_SWEEP_ENABLED_ENV, '');
  });

  it('closes nobody, records them, counts them, pages nobody, and closes them once it is on', async () => {
    const parent = await scheduled(await seedParent());
    expect((await erase()).orphans).toMatchObject({
      swept: 0,
      observedOnly: 1,
      strandedWaiting: 1,
    });
    const late = later(STRANDED_WAIT_PAGE_MS + 1);
    expect(await runOrphanUserSweep(db.database, late)).toMatchObject({
      observedOnly: 1,
      strandedOverdue: 1,
      strandedPage: 'sweep_off',
    });
    expect(posted).toEqual([]);
    expect(await name(parent.userId)).toBe('Sam');

    vi.stubEnv(ORPHAN_USER_SWEEP_ENABLED_ENV, 'true');
    expect(await runOrphanUserSweep(db.database, late)).toMatchObject({ swept: 1 });
    expect(await name(parent.userId)).toBeNull();
    expect(await rows()).toEqual([]);
  });

  it('the window is the thirty days the privacy page promises, less one for a late cron', () => {
    expect(ERASURE_PROMISE_MS).toBe(30 * DAY);
    expect(STRANDED_OFF_RETENTION_MS).toBe(29 * DAY);
  });

  it('keeps no row longer than its window from the day they asked, to the millisecond, however late the erasure', async () => {
    const erasedAt = new Date(NOW.getTime() - HOUR);
    const young = await stranded(LONG_AGO, erasedAt, later(-29 * DAY + 1));
    const aged = await stranded(LONG_AGO, erasedAt, later(-29 * DAY));
    expect(await dropStrandedWhileOff(db.database, NOW)).toBe(1);
    expect((await rows()).map((row) => row.userId)).toEqual([young.userId]);
    // Nothing of the person is written: only Hale's note of them is gone.
    expect(await name(aged.userId)).toBe('Sam');
  });

  it('a household erased at the end of its longest wait is recorded and dropped on the same day as any other', async () => {
    const askedAt = later(-2 * DELETION_GRACE_MS);
    await scheduled(await seedParent(), askedAt);
    await erase();
    const lastRun = new Date(askedAt.getTime() + 29 * DAY);
    expect(await dropStrandedWhileOff(db.database, new Date(lastRun.getTime() - 1))).toBe(0);
    expect(await rows()).toMatchObject([{ askedAt }]);
    expect(await dropStrandedWhileOff(db.database, lastRun)).toBe(1);
    expect(await rows()).toEqual([]);
  });

  it('positive control: on, an older row than that stands until its person is closed', async () => {
    vi.stubEnv(ORPHAN_USER_SWEEP_ENABLED_ENV, 'true');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const kept = await stranded(LONG_AGO, later(-STRANDED_OFF_RETENTION_MS - DAY));
    await seedSession({ userId: kept.userId });
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ strandedWaiting: 1 });
    expect(await dropStrandedWhileOff(db.database, NOW)).toBe(0);
    expect(await rows()).toHaveLength(1);
    // Switched off: the first run takes them, and switched on again nobody finds them.
    vi.stubEnv(ORPHAN_USER_SWEEP_ENABLED_ENV, '');
    expect(await dropStrandedWhileOff(db.database, NEXT_RUN)).toBe(1);
    expect(await rows()).toEqual([]);
    vi.stubEnv(ORPHAN_USER_SWEEP_ENABLED_ENV, 'true');
    await closeSessions();
    expect(await runOrphanUserSweep(db.database, later(2 * HOUR))).toMatchObject({ swept: 0 });
    expect(await name(kept.userId)).toBe('Sam');
  });

  it('still forgets a person who holds a seat again', async () => {
    const parent = await stranded();
    const familyId = await seedHousehold();
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId, userId: parent.userId, role: 'co_parent' });
    expect(await runOrphanUserSweep(db.database, NOW)).toMatchObject({ strandedWaiting: 0 });
    expect(await rows()).toEqual([]);
  });
});
