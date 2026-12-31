import { type Database, schema } from '@hale/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { linqChatBlindIndex } from '~/lib/crypto/blind-index';
import { makeFakeDb } from './fakes';
import { childNameForStorage, provisionFromIntake } from './provision';

/**
 * The transcript REPLAY, which is the only place a pre-provisioning message becomes a
 * ledger row. What it writes there is the only thing every downstream surface — the
 * founder health digest, the funnel scoreboard, a support answer — will ever know about
 * whether Hale's first message actually reached the parent.
 *
 * A pre-provisioning greeting has no ledger row while it is in flight, so its delivery
 * receipt resolves `unknown_message` and cannot be applied. The replay therefore knows
 * exactly one thing about that message: it was handed to the provider. Recording it as
 * 'sent' — carrier accepted it — asserts a fact nothing in the system ever learned, and
 * a carrier silently filtering every first message looks identical to one delivering
 * them.
 */

/**
 * A fake Drizzle handle: one transaction, insert/select chains that record what they
 * were given. Each table gets a stable synthetic id so the real code's
 * "insert returned no row" guards pass and the ids stay distinguishable.
 */
function fakeDatabase() {
  const inserts: Array<{ table: string; values: unknown }> = [];

  function tableName(table: unknown): string {
    const symbols = Object.getOwnPropertySymbols(table as object);
    for (const sym of symbols) {
      if (String(sym).includes('Name')) {
        const value = (table as Record<symbol, unknown>)[sym];
        if (typeof value === 'string') return value;
      }
    }
    return 'unknown';
  }

  function insert(table: unknown) {
    const name = tableName(table);
    const rows = [{ id: `${name}-id` }];
    const builder = {
      values(v: unknown) {
        inserts.push({ table: name, values: v });
        return builder;
      },
      returning: async () => rows,
      onConflictDoNothing: async () => rows,
      // biome-ignore lint/suspicious/noThenProperty: test double of a thenable query builder
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(rows).then(resolve),
    };
    return builder;
  }

  function update(_table: unknown) {
    const builder = {
      set(_values: unknown) {
        return builder;
      },
      where(_clause: unknown) {
        return builder;
      },
      // biome-ignore lint/suspicious/noThenProperty: test double of a thenable query builder
      then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
    };
    return builder;
  }

  const handle = {
    insert,
    update,
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          const rows = [{ id: `${tableName(table)}-id` }];
          return {
            limit: async () => rows,
            for: async () => rows,
            // The open-invite sweep awaits the `where` itself, with no `limit` after it
            // — a builder whose only terminal is `limit` makes that read explode rather
            // than come back with the rows it is post-filtering.
            // biome-ignore lint/suspicious/noThenProperty: test double of a thenable query builder
            then: (resolve: (v: unknown) => unknown) => Promise.resolve(rows).then(resolve),
          };
        },
      }),
    }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(handle),
  };

  return { database: handle as unknown as Database, inserts };
}

function channelMessageRows(inserts: Array<{ table: string; values: unknown }>) {
  return inserts
    .filter((row) => row.table === 'channel_messages')
    .map((row) => row.values as Record<string, unknown>);
}

const NOW = new Date('2026-08-12T14:00:00Z');

function input(sourceCode: string | null = null) {
  return {
    phoneE164: '+14165551234',
    phoneHash: 'blind-index-hash',
    children: [{ name: 'Maya', ageMonths: 30, agePrecision: 'years' as const }],
    location: {
      postalCode: 'M4C 1B5',
      areaCoarse: 'M4C',
      country: 'Canada' as const,
      countryCode: 'CA' as const,
      timezone: 'America/Toronto',
    },
    sourceCode,
    firstMessage: 'Maya is 2, we are at M4C 1B5',
    transcript: [
      {
        direction: 'out' as const,
        body: 'greeting',
        providerId: 'SM_out_1',
        at: NOW.toISOString(),
      },
      { direction: 'in' as const, body: 'Maya is 2', providerId: 'SM_in_1', at: NOW.toISOString() },
    ],
    now: NOW,
  };
}

describe('provisionFromIntake — inferred zone stays off the legacy clock', () => {
  beforeEach(() => {
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
    vi.stubEnv('FAMILY_TZ_RESOLVE_ENABLED', 'true');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('records a phone zone on resolved_timezone and leaves users.timezone at the default', async () => {
    const { database, inserts } = fakeDatabase();
    await provisionFromIntake(database, {
      ...input(),
      phoneE164: '+12125550100',
      location: null,
    });
    const user = inserts.find((row) => row.table === 'users')?.values as Record<string, unknown>;
    expect(user).toMatchObject({
      resolvedTimezone: 'America/New_York',
      timezoneSource: 'phone',
    });
    expect(user).not.toHaveProperty('timezone');
  });
});

describe('provisionFromIntake — replayed transcript status', () => {
  beforeEach(() => {
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  });
  afterEach(() => vi.unstubAllEnvs());

  it('records a replayed outbound as queued — submitted to the provider, delivery never confirmed', async () => {
    const { database, inserts } = fakeDatabase();

    await provisionFromIntake(database, input());

    const outbound = channelMessageRows(inserts).filter((row) => row.direction === 'out');
    expect(outbound).toHaveLength(1);
    expect(outbound[0]?.status).toBe('queued');
  });

  /**
   * The consequence, stated as the invariant rather than the value: the funnel
   * scoreboard counts 'sent' and 'delivered' as reaching the parent. A replayed message
   * whose receipt was never applied must not be counted among them.
   */
  it('keeps a replayed outbound out of the statuses that mean the parent received it', async () => {
    const { database, inserts } = fakeDatabase();

    await provisionFromIntake(database, input());

    const outbound = channelMessageRows(inserts).filter((row) => row.direction === 'out');
    expect(['sent', 'delivered']).not.toContain(outbound[0]?.status);
  });

  /** An inbound IS known to have arrived — we are holding it. That claim stays. */
  it('still records a replayed inbound as delivered', async () => {
    const { database, inserts } = fakeDatabase();

    await provisionFromIntake(database, input());

    const inbound = channelMessageRows(inserts).filter((row) => row.direction === 'in');
    expect(inbound).toHaveLength(1);
    expect(inbound[0]?.status).toBe('delivered');
  });
});

describe('provisionFromIntake — both location column pairs', () => {
  beforeEach(() => {
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  });
  afterEach(() => vi.unstubAllEnvs());

  it('writes country and province beside country_code and province_or_state', async () => {
    const { database, inserts } = fakeDatabase();
    await provisionFromIntake(database, {
      ...input(),
      location: {
        postalCode: null,
        areaCoarse: 'Toronto',
        country: 'Canada',
        countryCode: 'CA',
        timezone: 'America/Toronto',
        city: 'Toronto',
        province: 'Ontario',
      },
    });
    const family = inserts.find((row) => row.table === 'families')?.values as Record<
      string,
      unknown
    >;
    expect(family).toMatchObject({
      country: 'Canada',
      countryCode: 'CA',
      province: 'Ontario',
      provinceOrState: 'Ontario',
      city: 'Toronto',
    });
  });
});

describe('provisionFromIntake — lifetime Family comp (EarlyON Georgetown poster)', () => {
  beforeEach(() => {
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  });
  afterEach(() => vi.unstubAllEnvs());

  function familyValues(inserts: Array<{ table: string; values: unknown }>) {
    return inserts.find((row) => row.table === 'families')?.values as Record<string, unknown>;
  }

  function compAuditRows(inserts: Array<{ table: string; values: unknown }>) {
    return inserts
      .filter((row) => row.table === 'audit_log')
      .flatMap((row) => row.values as Array<Record<string, unknown>>)
      .filter((row) => row.actionTaken === 'family_plan_comped');
  }

  it('provisions a family arriving via the comped code at the Family tier, for life', async () => {
    const { database, inserts } = fakeDatabase();

    await provisionFromIntake(database, input('earlyon-georgetown'));

    expect(familyValues(inserts)?.planTier).toBe('family');
    const comped = compAuditRows(inserts);
    expect(comped).toHaveLength(1);
    expect(comped[0]?.before).toEqual({ planTier: 'free' });
    expect(comped[0]?.after).toEqual({
      planTier: 'family',
      source: 'earlyon-georgetown',
      lifetime: true,
    });
  });

  // Positive control through the SAME provision path: an untagged arrival is NOT comped,
  // so the two negatives below can only pass because the grant genuinely did not fire.
  it('does NOT comp an untagged arrival — the tier is left at the table default', async () => {
    const { database, inserts } = fakeDatabase();

    await provisionFromIntake(database, input(null));

    expect(familyValues(inserts)?.planTier).not.toBe('family');
    expect(compAuditRows(inserts)).toHaveLength(0);
  });

  it('does NOT comp a non-comp venue — a library poster is not the promo', async () => {
    const { database, inserts } = fakeDatabase();

    await provisionFromIntake(database, input('LIBRARY'));

    expect(familyValues(inserts)?.planTier).not.toBe('family');
    expect(compAuditRows(inserts)).toHaveLength(0);
  });
});

describe('provisionFromIntake — the contact card share written once the family exists', () => {
  beforeEach(() => {
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  });
  afterEach(() => vi.unstubAllEnvs());

  function shareRows(inserts: Array<{ table: string; values: unknown }>) {
    return inserts
      .filter((row) => row.table === 'audit_log')
      .flatMap((row) => row.values as Array<Record<string, unknown>>)
      .filter((row) => row.actionTaken === 'linq_contact_card_shared');
  }

  it('names the chat by its key on the immutable row, never the raw chat id', async () => {
    const { database, inserts } = fakeDatabase();

    await provisionFromIntake(database, {
      ...input(),
      linqContactCardClaim: { at: NOW.toISOString(), outcome: 'shared', chatId: 'chat-first' },
    });

    const rows = shareRows(inserts);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.after).toMatchObject({
      outcome: 'shared',
      chatKey: linqChatBlindIndex('chat-first'),
    });
    expect(rows[0]?.after).not.toHaveProperty('chatId');
  });

  it('writes no chat at all for a claim that never named one', async () => {
    const { database, inserts } = fakeDatabase();

    await provisionFromIntake(database, {
      ...input(),
      linqContactCardClaim: { at: NOW.toISOString(), outcome: 'shared' },
    });

    const after = shareRows(inserts)[0]?.after;
    expect(after).toMatchObject({ outcome: 'shared' });
    expect(after).not.toHaveProperty('chatKey');
    expect(after).not.toHaveProperty('chatId');
  });
});

describe('childNameForStorage (VIL-763)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('keeps the stand-in unless the flag is exactly true', () => {
    vi.stubEnv('STATED_CHILD_NAME_ENABLED', undefined);
    expect(childNameForStorage(null)).toBe('your child');
    expect(childNameForStorage('  ')).toBe('your child');
    expect(childNameForStorage('Maya')).toBe('Maya');
    vi.stubEnv('STATED_CHILD_NAME_ENABLED', 'true\n');
    expect(childNameForStorage(null)).toBe('your child');
    vi.stubEnv('STATED_CHILD_NAME_ENABLED', 'true');
    expect(childNameForStorage(null)).toBeNull();
    expect(childNameForStorage('  ')).toBeNull();
    expect(childNameForStorage('  Lin  ')).toBe('Lin');
  });
});

describe('provisionFromIntake — named birth date and a retried SMS channel (VIL-531, VIL-532)', () => {
  beforeEach(() => {
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  });
  afterEach(() => vi.unstubAllEnvs());

  it('stores the calendar day the parent named, exact, not a timezone-shifted derived date', async () => {
    const fake = makeFakeDb();
    const incidentNow = new Date('2026-11-02T18:00:00.000Z');

    await provisionFromIntake(fake.db, {
      ...input(),
      now: incidentNow,
      children: [
        {
          name: 'Lin',
          ageMonths: 125,
          agePrecision: 'months',
          dateOfBirth: '2016-05-01',
        },
      ],
    });

    const [child] = fake.rows(schema.children);
    expect(child?.name).toBe('Lin');
    expect(child?.dateOfBirth).toBe('2016-05-01');
    expect(child?.dobPrecision).toBe('exact');
  });

  it('stores no name when the parent gave none and the flag is exactly true', async () => {
    vi.stubEnv('STATED_CHILD_NAME_ENABLED', 'true');
    const fake = makeFakeDb();
    await provisionFromIntake(fake.db, {
      ...input(),
      children: [{ name: null, ageMonths: 48, agePrecision: 'years' }],
    });
    const [child] = fake.rows(schema.children);
    expect(child?.name).toBeNull();
  });

  it('reuses a pending family the ads join already created, and still enrols the channel', async () => {
    const fake = makeFakeDb();
    const [user] = await fake.db
      .insert(schema.users)
      .values({ externalAuthId: 'sms:blind-index-hash', email: null, name: null })
      .returning({ id: schema.users.id });
    const [family] = await fake.db
      .insert(schema.families)
      .values({ displayName: 'Family', onboardingStage: 'pending_invite', planTier: 'plus' })
      .returning({ id: schema.families.id });
    const familyId = family?.id as string;
    const userId = user?.id as string;
    await fake.db.insert(schema.familyMembers).values({
      familyId,
      userId,
      role: 'primary_parent',
    });

    const result = await provisionFromIntake(fake.db, input());

    expect(result.familyId).toBe(familyId);
    expect(result.userId).toBe(userId);
    expect(fake.rows(schema.families)).toHaveLength(1);
    expect(fake.rows(schema.parentChannels)).toHaveLength(1);
    expect(fake.rows(schema.families)[0]?.planTier).toBe('plus');
  });

  it('reuses the active SMS channel on a second provision instead of inserting another (VIL-532)', async () => {
    const fake = makeFakeDb();
    const first = await provisionFromIntake(fake.db, input());
    const second = await provisionFromIntake(fake.db, input());

    expect(second).toEqual(first);
    expect(fake.rows(schema.parentChannels)).toHaveLength(1);
    expect(fake.rows(schema.families)).toHaveLength(1);
  });

  it('the fake raises parent_channels_user_kind_active_idx on a second active SMS row', async () => {
    const fake = makeFakeDb();
    await fake.db.insert(schema.parentChannels).values({
      userId: 'user-1',
      familyId: 'fam-1',
      kind: 'sms',
      phoneE164Encrypted: 'x',
      phoneE164Hash: 'h1',
    });

    await expect(
      fake.db.insert(schema.parentChannels).values({
        userId: 'user-1',
        familyId: 'fam-2',
        kind: 'sms',
        phoneE164Encrypted: 'y',
        phoneE164Hash: 'h2',
      }),
    ).rejects.toThrow('parent_channels_user_kind_active_idx');
  });
});
