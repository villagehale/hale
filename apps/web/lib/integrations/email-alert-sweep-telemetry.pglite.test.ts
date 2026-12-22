import { randomUUID } from 'node:crypto';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { scriptedNoticeWriter } from '~/lib/testing/email-alert-notice';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { type EmailAlertPorts, alertParentForGmailSweep } from './email-alert';

/**
 * Sweep outcomes used to live only in 12-hour logs. The Dec 15 silence was
 * `unclear` and `classifier_failed` with no row a later SELECT could read.
 */

let db: TestDb;
let family: { familyId: string; parentUserId: string };
const NOW = new Date('2026-12-21T13:00:00.000Z');
const CHILD_ID = '00000000-0000-4000-8000-0000000000c1';

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  family = await seedFamily(db.database);
  vi.stubEnv('F14_ENABLED', 'true');
  vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

function ports(
  over: { classifyThrows?: boolean; kind?: 'unclear' | 'new_event' } = {},
): EmailAlertPorts {
  const writer = scriptedNoticeWriter({
    children: [{ id: CHILD_ID, name: 'Sebastian', ageInMonths: 72 }],
    answer: { send: false, why: 'unclear' },
  });
  return {
    familyChildren: writer.familyChildren,
    writeNotice: writer.writeNotice,
    parentLanguage: writer.parentLanguage,
    classify: async () => {
      if (over.classifyThrows) throw new Error('extraction truncated');
      return {
        status: 'classified',
        familyId: family.familyId,
        messageId: 'm-soccer',
        extraction: {
          kind: over.kind ?? 'unclear',
          event: {
            title: 'Saturday soccer',
            childRef: CHILD_ID,
            originalTime: null,
            newTime: over.kind === 'new_event' ? '2026-12-26T16:00:00.000Z' : null,
            location: null,
          },
          sourceConfidence: 0.9,
          quoteEvidence: 'A space is now available',
          teenContent: false,
          teenAttributed: false,
          matchedEventRef: null,
        },
        usage: { triage: { promptTokens: 0, completionTokens: 0 }, extract: null },
      };
    },
    screenFamily: async () => 'kid',
    gate: async () => ({ allowed: true, optOut: 'full' }),
    resolvePhone: async () => '+18085551234',
    transport: new FakeTransport(),
    threadMessage: async () => 'conv-1',
    timeZone: async () => 'Pacific/Honolulu',
    rereadEnvelope: async () => null,
  };
}

describe('email alert sweep telemetry', () => {
  it('records unclear and classifier_failed sweep outcomes without the email text', async () => {
    const integrationId = randomUUID();
    await alertParentForGmailSweep(
      db.database,
      {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        integrationId,
        seeding: false,
        envelopes: [
          {
            messageId: 'm-unclear',
            threadId: 't-unclear',
            labelIds: ['INBOX'],
            subject: 'A space opened in Saturday soccer',
            from: 'Harbour Soccer <hello@harboursoccer.example>',
            snippet: 'A space is now available',
            receivedAt: '2026-12-21T12:00:00.000Z',
          },
        ],
        now: NOW,
      },
      ports({ kind: 'unclear' }),
    );
    await alertParentForGmailSweep(
      db.database,
      {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        integrationId,
        seeding: false,
        envelopes: [
          {
            messageId: 'm-failed',
            threadId: 't-failed',
            labelIds: ['INBOX'],
            subject: 'A space opened in Saturday soccer',
            from: 'Harbour Soccer <hello@harboursoccer.example>',
            snippet: 'A space is now available',
            receivedAt: '2026-12-21T12:05:00.000Z',
          },
        ],
        now: NOW,
      },
      ports({ classifyThrows: true }),
    );

    const rows = await db.database
      .select()
      .from(schema.emailAlertSweepOutcomes)
      .where(eq(schema.emailAlertSweepOutcomes.familyId, family.familyId));

    expect(rows.map((row) => row.alert).sort()).toEqual(['classifier_failed', 'unclear']);
    const unclear = rows.find((row) => row.alert === 'unclear');
    expect(unclear?.unclearStep).toBe('notice_writer');
    expect(rows.find((row) => row.alert === 'classifier_failed')?.unclearStep ?? null).toBeNull();
    for (const row of rows) {
      expect(row.integrationId).toBe(integrationId);
      expect(row.itemKey).toMatch(/^m-/);
      expect(JSON.stringify(row)).not.toMatch(/Saturday soccer|Harbour Soccer|sebastian/i);
    }
  });
});
