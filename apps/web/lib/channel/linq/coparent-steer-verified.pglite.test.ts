import { schema } from '@hale/db';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type OptOutReader, setSharedOptOutReader } from '~/lib/channel/intake/opt-out-reader';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { steerNotedCoparentOneToOne } from './group-coparent';
import type { LinqInboundText } from './payload';

const KEY = Buffer.alloc(32, 7).toString('base64');
const PARENT_PHONE = '+14165550111';
const FROM = '+16462352164';
const NOW = new Date('2026-09-24T18:00:00.000Z');

let db: TestDb;

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  db = await createTestDb();
});
afterAll(async () => {
  setSharedOptOutReader(null);
  await db.close();
});
beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_FROM_E164', FROM);
  vi.stubEnv('LINQ_GROUP_COPARENT', 'on');
});
afterEach(async () => {
  setSharedOptOutReader(null);
  vi.unstubAllEnvs();
  process.env.APP_ENCRYPTION_KEY = KEY;
  await db.exec('truncate table families, users cascade');
});

function inbound(senderHandle: string, text: string): LinqInboundText {
  return {
    chatId: 'chat-1to1',
    mediaCount: 0,
    receivedAt: NOW,
    sentAt: NOW,
    otherHandles: [],
    mentions: [],
    messageId: 'm-verified',
    senderHandle,
    text,
  };
}

describe('co-parent steer on a 1:1 from a verified parent', () => {
  it('does not spend an opt-out model read before it knows the sender is a verified parent', async () => {
    const [family] = await db.database
      .insert(schema.families)
      .values({ displayName: 'Canary', provinceOrState: 'ON', postalCode: 'M5V2T6' })
      .returning({ id: schema.families.id });
    const [user] = await db.database
      .insert(schema.users)
      .values({ externalAuthId: 'imessage:canary', name: 'Canary' })
      .returning({ id: schema.users.id });
    const familyId = family?.id as string;
    const userId = user?.id as string;
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId, userId, role: 'primary_parent' });
    await db.database.insert(schema.parentChannels).values({
      userId,
      familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(PARENT_PHONE),
      phoneE164Hash: phoneBlindIndex(PARENT_PHONE),
      verifiedAt: NOW,
    });

    const reads = vi.fn(async () => ({ intent: 'none' as const, confirmation: '', language: null }));
    const reader: OptOutReader = { read: reads };
    setSharedOptOutReader(reader);

    const ports = {
      now: NOW,
      fetch: vi.fn() as unknown as typeof fetch,
      recordInbound: vi.fn(async () => undefined),
    };
    const steered = await steerNotedCoparentOneToOne(
      db.database,
      inbound(PARENT_PHONE, 'what is on this week?'),
      ports as never,
    );
    expect(steered).toEqual({ type: 'none' });
    expect(reads).not.toHaveBeenCalled();
  });
});
