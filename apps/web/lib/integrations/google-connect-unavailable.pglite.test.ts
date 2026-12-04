import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeTransport } from '~/lib/channel/intake/transport';
import type { SpokenLineRequest } from '~/lib/channel/spoken-line';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { textGoogleConnectUnavailable } from './google-connect-unavailable';

/**
 * VIL-556. The words are the writer's. This test scripts that writer so it can
 * see the request and that those words are what gets sent. It does not grade
 * a model, and the sentence below is not a template the product sends.
 */

const NOW = new Date('2026-12-04T15:00:00.000Z');
const PHONE = '+14375550100';
const APP_KEY = Buffer.alloc(32, 7).toString('base64');
const LINE = 'Connecting Google is not available right now, and I can keep going without it.';

describe('textGoogleConnectUnavailable', () => {
  let db: TestDb;
  let familyId: string;
  let parentUserId: string;
  let transport: FakeTransport;
  let requests: SpokenLineRequest[];
  let threaded: string[];

  beforeEach(async () => {
    vi.stubEnv('APP_ENCRYPTION_KEY', APP_KEY);
    db = await createTestDb();
    const seeded = await seedFamily(db.database);
    familyId = seeded.familyId;
    parentUserId = seeded.parentUserId;
    transport = new FakeTransport();
    requests = [];
    threaded = [];
    await db.database.insert(schema.parentChannels).values({
      userId: parentUserId,
      familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(PHONE),
      phoneE164Hash: phoneBlindIndex(PHONE),
      verifiedAt: new Date('2026-09-01T00:00:00.000Z'),
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.close();
  });

  function ports(write: (request: SpokenLineRequest) => Promise<string | null>) {
    return {
      write,
      transport,
      threadMessage: async (_database: unknown, input: { body: string }) => {
        threaded.push(input.body);
        return 'conversation-id';
      },
      now: () => NOW,
    };
  }

  it('sends the writer’s words and records that this was not a decline', async () => {
    const outcome = await textGoogleConnectUnavailable(
      db.database,
      { familyId, userId: parentUserId },
      { error: 'server_error' },
      ports(async (request) => {
        requests.push(request);
        return LINE;
      }),
    );

    expect(outcome).toBe('sent');
    expect(requests).toEqual([
      {
        purpose: 'google_connect_unavailable',
        language: 'en',
        facts: { services: 'Gmail, Google Calendar' },
        addendum: 'google-connect-unavailable',
      },
    ]);
    expect(transport.bodies()).toEqual([LINE]);
    expect(threaded).toEqual([LINE]);
    const rows = await db.database
      .select({
        actionTaken: schema.auditLog.actionTaken,
        after: schema.auditLog.after,
        audience: schema.auditLog.audience,
      })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, familyId));
    expect(rows.map((row) => row.actionTaken)).toContain('google_connect_unavailable');
    expect(rows.map((row) => row.actionTaken)).not.toContain('google_connect_declined');
    expect(rows.find((row) => row.actionTaken === 'google_connect_unavailable')).toMatchObject({
      audience: parentUserId,
      after: { error: 'server_error', told: 'written' },
    });
  });

  it('sends nothing and records the line as unwritten when the writer has no words', async () => {
    const outcome = await textGoogleConnectUnavailable(
      db.database,
      { familyId, userId: parentUserId },
      { error: 'not a code' },
      ports(async () => null),
    );

    expect(outcome).toBe('unwritten');
    expect(transport.bodies()).toEqual([]);
    const [row] = await db.database
      .select({ after: schema.auditLog.after, actionTaken: schema.auditLog.actionTaken })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'google_connect_unavailable'));
    expect(row).toMatchObject({
      actionTaken: 'google_connect_unavailable',
      after: { error: 'unknown', told: 'unwritten' },
    });
  });
});
