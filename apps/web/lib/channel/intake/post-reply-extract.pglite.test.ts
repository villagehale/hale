import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rememberFamilyFactsTurn } from '~/lib/memory/turn-extract';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeRadar,
} from './fakes';
import { type IntakeDeps, handleInboundSms } from './machine';
import { createSession, saveSession } from './session';
import { FakeTransport } from './transport';

/**
 * An intake reply is written here, not by the coach, so the post-reply extract
 * has to be scheduled from this path. The flag stays the extract's own gate.
 */

const NOW = new Date('2026-12-23T16:00:00.000Z');
const PARENT_TEXT = 'Mara naps once a day after lunch.';
const HALE_TEXT = 'Got it.';

let db: TestDb;
let texts = 0;

beforeAll(async () => {
  db = await createTestDb();
}, 120_000);

beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await db.exec('truncate table sms_intake_sessions, families, users cascade');
});

async function provisionedIntakeTurn(
  rememberFamilyFacts: NonNullable<IntakeDeps['rememberFamilyFacts']>,
) {
  texts += 1;
  const phone = `+1416555${String(1000 + texts).padStart(4, '0')}`;
  const { familyId, parentUserId } = await seedFamily(db.database, 'Intake extract');
  const created = await createSession(db.database, {
    phoneE164: phone,
    state: 'awaiting_ladder',
    sourceCode: null,
  });
  await saveSession(
    db.database,
    created,
    {
      state: 'awaiting_ladder',
      familyId,
      userId: parentUserId,
      ladderNext: 'name_reply',
      transcript: [{ direction: 'out', body: 'hello', providerId: 'out-0', at: NOW.toISOString() }],
    },
    NOW,
  );
  const transport = new FakeTransport();
  let scheduled: Promise<void> | undefined;
  const deps: IntakeDeps = {
    transport,
    threadMessage: async () => 'conversation',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([{ children: [], postalCode: null }]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: fakeRadar,
    answerComposer: {
      compose: async () => ({ status: 'answered', body: HALE_TEXT }),
    },
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    optOutReader: { read: async () => ({ intent: 'none', confirmation: '', language: 'en' }) },
    rememberFamilyFacts: (input) => {
      scheduled = rememberFamilyFacts(input);
      return scheduled;
    },
    now: NOW,
  };
  const outcome = await handleInboundSms(
    db.database,
    {
      from: phone,
      body: PARENT_TEXT,
      providerId: `in-${texts}`,
      receivedAt: NOW,
    },
    deps,
  );
  return { familyId, parentUserId, transport, outcome, scheduled: scheduled ?? Promise.resolve() };
}

async function liveFacts(familyId: string) {
  return db.database
    .select()
    .from(schema.familyMemoryFacts)
    .where(eq(schema.familyMemoryFacts.familyId, familyId));
}

describe('intake post-reply extract', () => {
  it('schedules the post-reply extract after a successfully sent intake reply', async () => {
    const seen: Array<{
      familyId: string;
      parentUserId: string;
      parentText: string;
      haleText: string;
    }> = [];
    const { familyId, parentUserId, transport, outcome, scheduled } = await provisionedIntakeTurn(
      async (input) => {
        seen.push(input);
      },
    );

    expect(transport.bodies().length).toBeGreaterThan(0);
    expect(outcome.status).not.toBe('ignored');
    await scheduled;
    expect(seen).toEqual([
      {
        familyId,
        parentUserId,
        parentText: PARENT_TEXT,
        haleText: transport.bodies().join('\n'),
        audience: 'direct',
        now: NOW,
      },
    ]);
  });

  it('saves nothing while the post-reply extract flag is off', async () => {
    vi.stubEnv('POST_REPLY_MEMORY_EXTRACT_ENABLED', 'false');
    let skipped: string | undefined;
    const { familyId, transport, outcome, scheduled } = await provisionedIntakeTurn(
      async (input) => {
        const extracted = await rememberFamilyFactsTurn({
          database: db.database,
          ...input,
          client: null,
        });
        skipped = extracted.skipped;
      },
    );

    expect(transport.bodies().length).toBeGreaterThan(0);
    expect(outcome.status).not.toBe('ignored');
    await scheduled;
    expect(skipped).toBe('flag_off');
    expect(await liveFacts(familyId)).toEqual([]);
  });
});
