import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeSilentAnswerComposer,
} from './fakes';
import { runFirstReplyRecoveryCron } from './first-reply-recovery';
import type { FriendVoiceComposer, FriendVoiceInput } from './friend-voice';
import { type IntakeDeps, handleInboundSms } from './machine';
import { scriptedTurn } from './scripted-friend-voice.fixture';
import { loadOpenSession } from './session';
import { FakeTransport } from './transport';

/**
 * A cold-start text that got no reply is re-run by the first-reply sweep.
 * The reply is the model's, never a canned line. A second tick does not send again.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165551234';
const NOW = new Date('2026-12-15T23:19:16.000Z');
const LATER = new Date(NOW.getTime() + 5 * 60_000);

function voice(): FriendVoiceComposer {
  return {
    async compose(input: FriendVoiceInput) {
      const { capture, ...rest } = await scriptedTurn(input);
      const { parentRole, ...fields } = capture;
      return {
        ...rest,
        capture: {
          ...fields,
          parentRole: parentRole?.role ?? null,
          parentRoleBasis: parentRole?.basis ?? null,
        },
      };
    },
  };
}

function intakeDeps(
  transport: FakeTransport,
  friendVoice: FriendVoiceComposer,
  now: Date,
): IntakeDeps {
  return {
    transport,
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([{ children: [], postalCode: null }]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: {
      async compose() {
        return {
          message: 'RADAR',
          itemCount: 0,
          followUpNeeded: false,
          checkpointTold: null,
          weekendPickOffered: false,
          findWon: true,
          firstFindPromised: false,
          actionMove: null,
          actionHeld: 'no_move',
          voiceFallback: null,
        };
      },
    },
    answerComposer: fakeSilentAnswerComposer,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => now.getTime()),
    friendVoice,
    now,
  };
}

function provisionTurn(input: FriendVoiceInput): boolean {
  return (
    input.checklist?.postal === true &&
    input.checklist?.kids === true &&
    input.checklist?.ages === true
  );
}

describe('cold-start first-reply recovery', () => {
  let db: TestDb;

  beforeEach(async () => {
    process.env.APP_ENCRYPTION_KEY = KEY;
    db = await createTestDb();
    vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'false');
    vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'false');
  });

  afterEach(async () => {
    process.env.APP_ENCRYPTION_KEY = '';
    vi.unstubAllEnvs();
    await db.close();
  });

  async function silentHello(): Promise<{
    transport: FakeTransport;
    deps: IntakeDeps;
  }> {
    const transport = new FakeTransport();
    const deps = intakeDeps(transport, voice(), NOW);
    const scripted = deps.friendVoice;
    if (!scripted) throw new Error('no voice');
    let modelUp = true;
    deps.friendVoice = {
      async compose(input, options) {
        if (!modelUp && provisionTurn(input)) throw new Error('model down');
        return scripted.compose(input, options);
      },
    };
    await handleInboundSms(db.database, transport.inbound(PHONE, 'hi'), deps);
    await handleInboundSms(db.database, transport.inbound(PHONE, 'Maya is 4'), deps);
    modelUp = false;
    await handleInboundSms(
      db.database,
      transport.inbound(PHONE, 'M5V 2T6', { providerId: 'loc-1' }),
      deps,
    );
    await handleInboundSms(
      db.database,
      transport.inbound(PHONE, 'Hello?', { providerId: 'hello-1' }),
      deps,
    );
    const session = await loadOpenSession(db.database, PHONE);
    if (!session?.familyId || session.state !== 'awaiting_cold_start') {
      throw new Error('silent walk did not park a cold-start family');
    }
    await db.database
      .update(schema.smsIntakeSessions)
      .set({ updatedAt: NOW })
      .where(eq(schema.smsIntakeSessions.phoneHash, session.phoneHash));
    modelUp = true;
    deps.now = LATER;
    return { transport, deps };
  }

  function recoveryDeps(transport: FakeTransport, deps: IntakeDeps) {
    return {
      transport,
      friendVoice: deps.friendVoice,
      limiter: deps.limiter,
      intake: deps,
      preflight: async () => ({ proceed: true as const, health: null }),
      linqThread: async () => 'clear' as const,
    };
  }

  it('re-runs the model turn for an unanswered Hello? and does not send twice', async () => {
    const { transport, deps } = await silentHello();
    expect(transport.bodies().some((body) => /call you/i.test(body))).toBe(false);
    const before = transport.bodies().length;

    const first = await runFirstReplyRecoveryCron(
      db.database,
      recoveryDeps(transport, deps),
      LATER,
    );
    expect(first.sent).toBe(1);
    const recovered = transport.bodies().slice(before);
    expect(recovered.length).toBeGreaterThan(0);
    expect(recovered.join('\n')).toMatch(/call you/i);

    const second = await runFirstReplyRecoveryCron(
      db.database,
      recoveryDeps(transport, deps),
      new Date(LATER.getTime() + 60_000),
    );
    expect(second.sent).toBe(0);
    expect(transport.bodies()).toHaveLength(before + recovered.length);
  });

  it('does not text a family that opted out', async () => {
    const { transport, deps } = await silentHello();
    const session = await loadOpenSession(db.database, PHONE);
    if (!session?.familyId) throw new Error('no family');
    await db.database
      .update(schema.parentChannels)
      .set({ revokedAt: LATER })
      .where(eq(schema.parentChannels.familyId, session.familyId));
    const before = transport.bodies().length;
    const result = await runFirstReplyRecoveryCron(
      db.database,
      recoveryDeps(transport, deps),
      LATER,
    );
    expect(result.sent).toBe(0);
    expect(transport.bodies()).toHaveLength(before);
  });

  it('does not send again when the original reply already landed', async () => {
    const { transport, deps } = await silentHello();
    const hello = await handleInboundSms(
      db.database,
      transport.inbound(PHONE, 'Hello?', { providerId: 'hello-1' }),
      deps,
    );
    expect(hello.status).not.toBe('duplicate');
    const before = transport.bodies().length;
    expect(
      transport
        .bodies()
        .slice(before - 1)
        .join('\n'),
    ).toMatch(/call you/i);
    await db.database
      .update(schema.smsIntakeSessions)
      .set({ updatedAt: NOW, firstReplyRecoveredAt: null });
    const result = await runFirstReplyRecoveryCron(
      db.database,
      recoveryDeps(transport, deps),
      LATER,
    );
    expect(result.sent).toBe(0);
    expect(transport.bodies()).toHaveLength(before);
  });
});
