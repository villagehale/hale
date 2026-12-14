import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { handlePreviewReleaseSynthetic } from './preview-release-synthetic';

/**
 * Old fictional families are deleted. Reserved lines, a recent family, and a
 * household that also holds a real number are not. Dry run counts and leaves
 * the rows.
 */

const SECRET = 'preview-release-pglite-secret';
const ON = {
  VERCEL_ENV: 'preview',
  PREVIEW_CAPTURE_TRANSPORT: 'on',
  PREVIEW_FAKE_INBOUND_SECRET: SECRET,
  DATABASE_URL: 'postgres://postgres.previewprojectrefxx:secret@127.0.0.1:5432/preview',
};
const NOW = new Date('2026-08-01T15:00:00.000Z');
const KEEP_MS = 120 * 60_000;
const OLD = new Date('2026-07-01T15:00:00.000Z');
const EXACT = new Date(NOW.getTime() - KEEP_MS);
const JUST_OLD = new Date(EXACT.getTime() - 1);
const RECENT = new Date(NOW.getTime() - 30 * 60_000);

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
}, 120_000);

afterAll(async () => {
  await t.close();
});

beforeEach(async () => {
  await t.exec('truncate table families, users cascade');
});

function post(body: unknown): Request {
  return new Request('https://preview.example/api/channels/preview/release-synthetic', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${SECRET}`,
    },
    body: JSON.stringify(body),
  });
}

interface SeedExtra {
  phone?: string;
  messageAt?: Date;
  channelAt?: Date;
  runAt?: Date;
}

async function seedFamily(phone: string, updatedAt: Date, extra?: SeedExtra): Promise<string> {
  const [family] = await t.database
    .insert(schema.families)
    .values({
      displayName: 'Synthetic',
      provinceOrState: 'ON',
      onboardingStage: 'sms_active',
      createdAt: OLD,
      updatedAt,
    })
    .returning({ id: schema.families.id });
  const familyId = family?.id;
  if (!familyId) throw new Error('seed family');
  await seedChannel(familyId, phone, updatedAt, 'primary_parent');
  if (extra?.phone) await seedChannel(familyId, extra.phone, updatedAt, 'co_parent');
  if (extra?.messageAt) {
    const [conversation] = await t.database
      .insert(schema.conversations)
      .values({ familyId })
      .returning({ id: schema.conversations.id });
    if (!conversation) throw new Error('seed conversation');
    await t.database.insert(schema.messages).values({
      conversationId: conversation.id,
      role: 'user',
      content: 'still here',
      createdAt: extra.messageAt,
    });
  }
  if (extra?.channelAt) {
    const [member] = await t.database
      .select({ userId: schema.familyMembers.userId })
      .from(schema.familyMembers)
      .where(eq(schema.familyMembers.familyId, familyId))
      .limit(1);
    if (!member) throw new Error('seed member');
    await t.database.insert(schema.channelMessages).values({
      familyId,
      parentUserId: member.userId,
      channel: 'sms',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      createdAt: extra.channelAt,
    });
  }
  if (extra?.runAt) {
    await t.database.insert(schema.agentRuns).values({
      familyId,
      agentName: 'coach',
      modelUsed: 'test-model',
      status: 'completed',
      startedAt: extra.runAt,
      completedAt: extra.runAt,
    });
  }
  await t.database.insert(schema.auditLog).values({
    familyId,
    actor: 'system',
    actionTaken: 'preview_release_test',
  });
  await t.database
    .update(schema.families)
    .set({ updatedAt })
    .where(eq(schema.families.id, familyId));
  return familyId;
}

async function seedChannel(
  familyId: string,
  phone: string,
  at: Date,
  role: 'primary_parent' | 'co_parent',
): Promise<void> {
  const [user] = await t.database
    .insert(schema.users)
    .values({
      externalAuthId: `sms:${phoneBlindIndex(phone)}`,
      name: 'Pat',
      timezone: 'America/Toronto',
    })
    .returning({ id: schema.users.id });
  const userId = user?.id;
  if (!userId) throw new Error('seed user');
  await t.database.insert(schema.familyMembers).values({
    familyId,
    userId,
    role,
  });
  const [consent] = await t.database
    .insert(schema.consentRecords)
    .values({
      familyId,
      userId,
      consentType: 'sms_service_messages',
      granted: true,
      policyVersion: 'test',
    })
    .returning({ id: schema.consentRecords.id });
  if (!consent) throw new Error('seed consent');
  await t.database.insert(schema.parentChannels).values({
    userId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: at,
    consentRecordId: consent.id,
    createdAt: at,
    updatedAt: at,
  });
}

interface SeededIds {
  old: string;
  exact: string;
  justOld: string;
  message: string;
  channel: string;
  run: string;
  canary: string;
  blockEnd: string;
  fixtureA: string;
  fixtureB: string;
  line200: string;
  real: string;
  mixedReserved: string;
}

async function seedWorld(): Promise<SeededIds> {
  return {
    old: await seedFamily('+14375550000', OLD),
    exact: await seedFamily('+14375550001', EXACT),
    justOld: await seedFamily('+14375550002', JUST_OLD),
    message: await seedFamily('+14375550010', OLD, { messageAt: RECENT }),
    channel: await seedFamily('+14375550011', OLD, { channelAt: RECENT }),
    run: await seedFamily('+14375550012', OLD, { runAt: RECENT }),
    canary: await seedFamily('+14375550100', OLD),
    blockEnd: await seedFamily('+14375550199', OLD),
    fixtureA: await seedFamily('+14375550201', OLD),
    fixtureB: await seedFamily('+14375550202', OLD),
    line200: await seedFamily('+14375550200', OLD),
    real: await seedFamily('+14375550300', OLD, { phone: '+14165550123' }),
    mixedReserved: await seedFamily('+14375550301', OLD, { phone: '+14375550150' }),
  };
}

function run(dryRun: boolean) {
  return handlePreviewReleaseSynthetic(post({ dryRun, keepSinceMinutes: 120 }), {
    database: t.database,
    env: ON,
    now: () => NOW,
  });
}

async function familyExists(id: string): Promise<boolean> {
  const rows = await t.database
    .select({ id: schema.families.id })
    .from(schema.families)
    .where(eq(schema.families.id, id));
  return rows.length === 1;
}

async function channelCount(phone: string): Promise<number> {
  const rows = await t.database
    .select({ id: schema.parentChannels.id })
    .from(schema.parentChannels)
    .where(eq(schema.parentChannels.phoneE164Hash, phoneBlindIndex(phone)));
  return rows.length;
}

describe('preview release synthetic', () => {
  it('dry run counts and does not delete', async () => {
    const ids = await seedWorld();
    const res = await run(true);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      matched: number;
      released: number;
      kept_recent: number;
      kept_reserved: number;
      freeNumbers: string[];
    };
    expect(body).toMatchObject({ matched: 13, released: 3, kept_recent: 4, kept_reserved: 6 });
    expect(body.freeNumbers).toHaveLength(2000);
    expect(body.freeNumbers[0]).toBe('+14375550003');
    expect(body.freeNumbers).not.toContain('+14375550000');
    expect(body.freeNumbers).not.toContain('+14375550100');
    expect(body.freeNumbers).not.toContain('+14375550201');
    expect(body.freeNumbers).not.toContain('+14375550202');
    expect(await familyExists(ids.old)).toBe(true);
    expect(await familyExists(ids.canary)).toBe(true);
    expect(await channelCount('+14375550000')).toBe(1);
  }, 60_000);

  it('deletes only old releasable families', async () => {
    const ids = await seedWorld();
    const res = await run(false);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      matched: number;
      released: number;
      kept_recent: number;
      kept_reserved: number;
      freeNumbers: string[];
    };
    expect(body).toMatchObject({ matched: 13, released: 3, kept_recent: 4, kept_reserved: 6 });
    expect(body.freeNumbers).toHaveLength(2000);
    expect(body.freeNumbers[0]).toBe('+14375550000');
    expect(body.freeNumbers).toContain('+14375550002');
    expect(body.freeNumbers).toContain('+14375550200');
    expect(body.freeNumbers).not.toContain('+14375550001');
    expect(body.freeNumbers).not.toContain('+14375550010');
    expect(body.freeNumbers).not.toContain('+14375550011');
    expect(body.freeNumbers).not.toContain('+14375550012');
    expect(body.freeNumbers).not.toContain('+14375550100');
    expect(body.freeNumbers).not.toContain('+14375550199');
    expect(body.freeNumbers).not.toContain('+14375550201');
    expect(body.freeNumbers).not.toContain('+14375550202');
    expect(body.freeNumbers).not.toContain('+14375550300');
    expect(body.freeNumbers).not.toContain('+14375550301');
    for (const phone of body.freeNumbers) {
      expect(phone.startsWith('+143755501')).toBe(false);
      expect(phone === '+14375550201' || phone === '+14375550202').toBe(false);
    }

    expect(await familyExists(ids.old)).toBe(false);
    expect(await familyExists(ids.justOld)).toBe(false);
    expect(await familyExists(ids.line200)).toBe(false);
    expect(await channelCount('+14375550000')).toBe(0);
    expect(await channelCount('+14375550200')).toBe(0);

    for (const id of [
      ids.exact,
      ids.message,
      ids.channel,
      ids.run,
      ids.canary,
      ids.blockEnd,
      ids.fixtureA,
      ids.fixtureB,
      ids.real,
      ids.mixedReserved,
    ]) {
      expect(await familyExists(id)).toBe(true);
    }
    expect(await channelCount('+14375550100')).toBe(1);
    expect(await channelCount('+14375550201')).toBe(1);
    expect(await channelCount('+14375550202')).toBe(1);
    expect(await channelCount('+14165550123')).toBe(1);
    expect(await channelCount('+14375550150')).toBe(1);

    const audits = await t.database
      .select({ id: schema.auditLog.id })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, ids.old));
    expect(audits).toHaveLength(0);
  }, 60_000);
});
