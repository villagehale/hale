import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { recordOnboardingTurnServe } from './turn-serve';

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

describe('recordOnboardingTurnServe', () => {
  it('records the provider that served an onboarding turn', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      await recordOnboardingTurnServe(db.database, 'SM-serve-1', [
        { provider: 'gemini', model: 'gemini-4-hydrogen' },
      ]);
    } finally {
      info.mockRestore();
    }
    const [row] = await db.database
      .select()
      .from(schema.smsIntakeTurnServes)
      .where(eq(schema.smsIntakeTurnServes.providerMessageId, 'SM-serve-1'));
    expect(row).toMatchObject({
      servedProvider: 'gemini',
      servedModel: 'gemini-4-hydrogen',
      servedCalls: [{ provider: 'gemini', model: 'gemini-4-hydrogen' }],
    });
  });

  it('records Bedrock when failover served the turn, and updates the same text', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      await recordOnboardingTurnServe(db.database, 'SM-serve-2', [
        { provider: 'gemini', model: 'gemini-4-hydrogen' },
      ]);
      await recordOnboardingTurnServe(db.database, 'SM-serve-2', [
        { provider: 'gemini', model: 'gemini-4-hydrogen' },
        { provider: 'bedrock', model: 'us.anthropic.claude-opus-4-6-v1' },
      ]);
    } finally {
      info.mockRestore();
    }
    const rows = await db.database
      .select()
      .from(schema.smsIntakeTurnServes)
      .where(eq(schema.smsIntakeTurnServes.providerMessageId, 'SM-serve-2'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      servedProvider: 'bedrock',
      servedModel: 'us.anthropic.claude-opus-4-6-v1',
    });
  });

  it('keeps the failover reason on a Bedrock intake serve row', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      await recordOnboardingTurnServe(db.database, 'SM-serve-failover', [
        {
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          latencyMs: 120,
          outcome: 'failed',
        },
        {
          provider: 'bedrock',
          model: 'us.anthropic.claude-sonnet-4-6',
          latencyMs: 440,
          outcome: 'failover',
          httpStatus: 503,
          errorKind: 'InternalServerError',
          timeoutReason: null,
          geminiRetry: true,
        },
      ]);
    } finally {
      info.mockRestore();
    }
    const [row] = await db.database
      .select()
      .from(schema.smsIntakeTurnServes)
      .where(eq(schema.smsIntakeTurnServes.providerMessageId, 'SM-serve-failover'));
    expect(row).toMatchObject({
      servedProvider: 'bedrock',
      servedModel: 'us.anthropic.claude-sonnet-4-6',
      servedCalls: [
        {
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          latencyMs: 120,
          outcome: 'failed',
        },
        {
          provider: 'bedrock',
          model: 'us.anthropic.claude-sonnet-4-6',
          latencyMs: 440,
          outcome: 'failover',
          httpStatus: 503,
          errorKind: 'InternalServerError',
          timeoutReason: null,
          geminiRetry: true,
        },
      ],
    });
  });

  it('writes nothing when the turn made no model call', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      await recordOnboardingTurnServe(db.database, 'SM-serve-none', []);
    } finally {
      info.mockRestore();
    }
    const rows = await db.database
      .select()
      .from(schema.smsIntakeTurnServes)
      .where(eq(schema.smsIntakeTurnServes.providerMessageId, 'SM-serve-none'));
    expect(rows).toEqual([]);
  });
});
