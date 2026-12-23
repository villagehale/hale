import { schema } from '@hale/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { postgresTurnCheckpoints } from './turn-resume';

let db: TestDb;

beforeEach(async () => {
  db = await createTestDb();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await db.close();
});

describe('postgres turn checkpoints', () => {
  it('stores an encrypted result and reads it back for the same inbound', async () => {
    const [family] = await db.database
      .insert(schema.families)
      .values({ displayName: 'Resume family', provinceOrState: 'ON' })
      .returning({ id: schema.families.id });
    const familyId = family?.id as string;
    const channelMessageId = '33333333-3333-4333-8333-333333333333';
    const store = postgresTurnCheckpoints(db.database);

    await store.put({
      familyId,
      channelMessageId,
      stepKey: 'tool:find_activities:abcd',
      value: { found: true, picks: [{ name: 'Saturday swim' }] },
    });
    await store.put({
      familyId,
      channelMessageId,
      stepKey: 'tool:find_activities:abcd',
      value: { found: false },
    });

    expect(
      await store.get({
        familyId,
        channelMessageId,
        stepKey: 'tool:find_activities:abcd',
      }),
    ).toEqual({ found: true, picks: [{ name: 'Saturday swim' }] });

    const rows = await db.database.select().from(schema.channelTurnCheckpoints);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payloadCiphertext).not.toContain('Saturday swim');
    expect(await store.list({ familyId, channelMessageId })).toEqual([
      {
        stepKey: 'tool:find_activities:abcd',
        value: { found: true, picks: [{ name: 'Saturday swim' }] },
      },
    ]);
  });

  it('saves and restores a transcript whose JSON is over the checkpoint cap', async () => {
    const [family] = await db.database
      .insert(schema.families)
      .values({ displayName: 'Resume family', provinceOrState: 'ON' })
      .returning({ id: schema.families.id });
    const familyId = family?.id as string;
    const channelMessageId = '33333333-3333-4333-8333-333333333333';
    const store = postgresTurnCheckpoints(db.database);
    const transcript = Array.from({ length: 8_000 }, (_, index) => ({
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `turn ${index} ${'n'.repeat(24)}`,
    }));
    expect(JSON.stringify(transcript).length).toBeGreaterThan(256_000);

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await store.put({
      familyId,
      channelMessageId,
      stepKey: 'context:loadTranscript',
      value: transcript,
    });

    expect(error.mock.calls.map((call) => call.at(-1))).not.toContain(
      'turn resume: checkpoint too large to save',
    );
    expect(
      await store.get({
        familyId,
        channelMessageId,
        stepKey: 'context:loadTranscript',
      }),
    ).toEqual(transcript);

    const rows = await db.database.select().from(schema.channelTurnCheckpoints);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payloadCiphertext).not.toContain('turn 0');
    expect(rows[0]?.stepKey).toBe('context:loadTranscript');
  });
});
