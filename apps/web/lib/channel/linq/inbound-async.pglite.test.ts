import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CountedInbound } from '~/lib/channel/inbound-outcome';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeRadar,
  fakeSilentAnswerComposer,
} from '~/lib/channel/intake/fakes';
import type { IntakeDeps } from '~/lib/channel/intake/machine';
import { scriptedFriendVoice } from '~/lib/channel/intake/scripted-friend-voice.fixture';
import { scriptedOptOutReader } from '~/lib/channel/intake/scripted-opt-out-reader.fixture';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { acknowledgeLinqInbound } from './acknowledge';
import type { LinqIntakeEnqueue } from './intake-job';
import { LinqIntakeTurnDeferred, runPersistedLinqIntake } from './intake-turn';
import { signLinqWebhook } from './signature';

/**
 * VIL-945. The production door acks, and the existing drain runs the turn.
 * These four proofs are the ticket: the ack returns before a model call, a
 * retried event id is one turn, a failed turn retries without fixed copy, and
 * a new family's first text is still answered by the model.
 */

const ENC_KEY = Buffer.alloc(32, 7).toString('base64');
const SECRET = `whsec_${Buffer.alloc(32, 9).toString('base64')}`;
const PHONE = '+14375550199';
const CHAT_ID = 'chat-4375550199';
const NOW = new Date('2026-12-04T15:00:00.000Z');
const TS = String(Math.floor(NOW.getTime() / 1000));
const INBOUND_URL = 'https://app.villagehale.com/api/channels/linq/inbound?version=2026-02-03';

const FIXED_COPY = [
  /one moment/i,
  /hold on/i,
  /got it/i,
  /get back to you/i,
  /try again later/i,
  /couldn't/i,
  /sorry/i,
  /placeholder/i,
  /model down/i,
];

type VoiceMode = 'hang' | 'scripted' | 'down';

function assertNoFixedCopy(bodies: readonly string[]): void {
  for (const body of bodies) {
    for (const pattern of FIXED_COPY) expect(body).not.toMatch(pattern);
  }
}

let db: TestDb;

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = ENC_KEY;
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', ENC_KEY);
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_WEBHOOK_SECRET', SECRET);
  vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await db.exec(
    'truncate table linq_inbound_events, sms_intake_sessions, sms_intake_turn_claims, rate_limits, audit_log cascade',
  );
});

function messageBody(eventId: string, messageId: string, text = 'hi'): string {
  return JSON.stringify({
    api_version: 'v3',
    webhook_version: '2026-02-03',
    event_type: 'message.received',
    event_id: eventId,
    created_at: NOW.toISOString(),
    data: {
      chat: { id: CHAT_ID, is_group: false },
      id: messageId,
      direction: 'inbound',
      sender_handle: { handle: PHONE, is_me: false },
      parts: [{ type: 'text', value: text }],
      sent_at: NOW.toISOString(),
      service: 'iMessage',
    },
  });
}

function signed(body: string, webhookId: string): Request {
  return new Request(INBOUND_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'webhook-id': webhookId,
      'webhook-timestamp': TS,
      'webhook-signature': signLinqWebhook({
        secret: SECRET,
        webhookId,
        timestamp: TS,
        rawBody: body,
      }),
    },
    body,
  });
}

function harness() {
  const transport = new FakeTransport();
  const intakeJobs: LinqIntakeEnqueue[] = [];
  const conversationJobs: unknown[] = [];
  const replies: string[] = [];
  const modelCalls = { extract: 0, intent: 0, voice: 0, optOut: 0 };
  let voiceMode: VoiceMode = 'scripted';
  let conversationEnqueue: (job: unknown) => Promise<void> = async (job) => {
    conversationJobs.push(job);
  };
  const extractor = new FakeExtractor([{ children: [], postalCode: null }]);
  const intent = new FakeIntentReader([
    { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
  ]);
  const realExtract = extractor.extract.bind(extractor);
  const realRead = intent.read.bind(intent);
  extractor.extract = async (input) => {
    modelCalls.extract += 1;
    if (voiceMode === 'hang') return new Promise(() => {});
    return realExtract(input);
  };
  intent.read = async (input) => {
    modelCalls.intent += 1;
    if (voiceMode === 'hang') return new Promise(() => {});
    return realRead(input);
  };

  const intake: IntakeDeps = {
    transport,
    threadMessage: async () => 'conv-1',
    extractor,
    intentReader: intent,
    radar: fakeRadar,
    answerComposer: fakeSilentAnswerComposer,
    friendVoice: {
      async compose(input) {
        modelCalls.voice += 1;
        if (voiceMode === 'hang') return new Promise(() => {});
        if (voiceMode === 'down') throw new Error('model down');
        const spoken = await scriptedFriendVoice.compose(input);
        replies.push(spoken.reply);
        return spoken;
      },
    },
    openQuestions: fakeNoOpenQuestions,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    optOutReader: {
      async read(input) {
        modelCalls.optOut += 1;
        if (voiceMode === 'hang') return new Promise(() => {});
        return scriptedOptOutReader.read(input);
      },
    },
    now: NOW,
  };
  const outcomes: string[] = [];
  const deps = {
    database: db.database,
    intake: () => intake,
    enqueue: (job: unknown) => conversationEnqueue(job),
    enqueueIntake: async (job: LinqIntakeEnqueue) => {
      intakeJobs.push(job);
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    countOutcome: async (...counted: CountedInbound) => {
      outcomes.push(counted[0]);
    },
    now: () => NOW,
    markRead: async () => ({ status: 'accepted' as const }),
  };

  return {
    transport,
    intakeJobs,
    conversationJobs,
    replies,
    modelCalls,
    outcomes,
    deps,
    setVoice: (mode: VoiceMode) => {
      voiceMode = mode;
    },
    failConversationEnqueue: () => {
      conversationEnqueue = async () => {
        throw new Error('conversation enqueue refused');
      };
    },
    failIntakeEnqueue: () => {
      deps.enqueueIntake = async () => {
        throw new Error('queue down');
      };
    },
  };
}

async function storedEvent(eventId: string) {
  const [row] = await db.database
    .select()
    .from(schema.linqInboundEvents)
    .where(eq(schema.linqInboundEvents.eventId, eventId));
  return row ?? null;
}

describe('Linq inbound acks, then the drain runs the turn', () => {
  it('the production route does not run the turn inline', () => {
    const source = readFileSync(
      resolve(import.meta.dirname, '../../../app/api/channels/linq/inbound/route.ts'),
      'utf8',
    );
    expect(source).toContain('acknowledgeLinqInbound');
    expect(source).not.toContain('handleLinqInboundRequest');
    expect(source).not.toContain('routeInboundText');
  });

  it('acks before any model call', async () => {
    const h = harness();
    h.setVoice('hang');
    const body = messageBody('evt-ack', 'msg-ack');

    const res = await acknowledgeLinqInbound(signed(body, 'evt-ack'), h.deps);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ outcome: 'queued' });
    await Promise.resolve();
    expect(h.modelCalls).toEqual({ extract: 0, intent: 0, voice: 0, optOut: 0 });
    expect(h.transport.bodies()).toEqual([]);
    expect(h.intakeJobs).toHaveLength(1);
    expect(h.intakeJobs[0]?.singletonKey.startsWith('linq:')).toBe(true);
    expect(h.intakeJobs[0]?.singletonKey).not.toContain('437555');
    expect(h.intakeJobs[0]?.singletonKey).not.toContain(PHONE);
    const row = await storedEvent('evt-ack');
    expect(row?.enqueuedAt).toEqual(NOW);
    expect(row?.bodyEncrypted).toBeTruthy();
    expect(row?.bodyEncrypted).not.toContain(PHONE);
    expect(row?.bodyEncrypted).not.toContain('437555');
    expect(row?.bodyEncrypted?.startsWith('{')).toBe(false);
    expect(row?.senderPhoneHash).not.toContain(PHONE);
  });

  it('tags a prod-gate intake with this deployment and leaves a parent intake untagged', async () => {
    vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_candidate');
    const gate = harness();
    const gateId = 'hale-prod-gate-11111111-1111-4111-8111-111111111111';
    const gated = await acknowledgeLinqInbound(
      signed(messageBody('evt-gate', gateId), 'evt-gate'),
      gate.deps,
    );
    expect(gated.status).toBe(200);
    expect(gate.intakeJobs[0]?.gateDeploymentId).toBe('dpl_candidate');
    expect(JSON.stringify(gate.intakeJobs)).not.toContain(PHONE);

    const parent = harness();
    const plain = await acknowledgeLinqInbound(
      signed(messageBody('evt-parent', 'msg-parent'), 'evt-parent'),
      parent.deps,
    );
    expect(plain.status).toBe(200);
    expect(parent.intakeJobs[0]?.gateDeploymentId).toBeUndefined();
  });

  it('processes a duplicate event id exactly once', async () => {
    const h = harness();
    const body = messageBody('evt-once', 'msg-once');
    const first = await acknowledgeLinqInbound(signed(body, 'evt-once'), h.deps);
    const second = await acknowledgeLinqInbound(signed(body, 'evt-once'), h.deps);

    expect(first.status).toBe(200);
    await expect(second.json()).resolves.toEqual({ outcome: 'duplicate' });
    expect(h.intakeJobs).toHaveLength(1);
    expect(h.outcomes).toContain('duplicate');

    const job = {
      kind: 'linq_intake' as const,
      event_id: 'evt-once',
      received_at: NOW.toISOString(),
    };
    await runPersistedLinqIntake(db.database, job, h.deps);
    await runPersistedLinqIntake(db.database, job, h.deps);

    expect(h.transport.bodies()).toHaveLength(1);
    expect(h.replies).toContain(h.transport.bodies()[0]);
    assertNoFixedCopy(h.transport.bodies());
    expect((await storedEvent('evt-once'))?.finishedAt).toEqual(NOW);
    expect((await storedEvent('evt-once'))?.bodyEncrypted).toBeNull();
  });

  it('retries a failed turn and never sends fixed copy', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok', { status: 200 })),
    );
    const h = harness();
    h.setVoice('down');
    const body = messageBody('evt-retry', 'msg-retry');
    const acked = await acknowledgeLinqInbound(signed(body, 'evt-retry'), h.deps);
    expect(acked.status).toBe(200);
    expect(h.modelCalls.voice).toBe(0);

    const job = {
      kind: 'linq_intake' as const,
      event_id: 'evt-retry',
      received_at: NOW.toISOString(),
    };
    const failure = await runPersistedLinqIntake(db.database, job, h.deps).catch(
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(LinqIntakeTurnDeferred);
    expect((failure as Error).message).toBe('linq intake deferred: intake_unsent');
    expect((failure as Error).message).not.toContain('hi');
    expect((failure as Error).message).not.toContain(PHONE);
    expect(h.transport.bodies()).toEqual([]);
    expect(h.modelCalls.voice).toBeGreaterThan(0);

    h.setVoice('scripted');
    await runPersistedLinqIntake(db.database, job, h.deps);

    expect(h.transport.bodies()).toHaveLength(1);
    expect(h.replies).toContain(h.transport.bodies()[0]);
    assertNoFixedCopy(h.transport.bodies());
    expect(h.transport.bodies().join('\n')).not.toContain('model down');
    expect(h.transport.bodies().join('\n')).not.toContain(PHONE);
  });

  it("sends a new family's first text its model-written reply through the drain", async () => {
    const h = harness();
    h.failConversationEnqueue();
    const body = messageBody('evt-first', 'msg-first');
    const acked = await acknowledgeLinqInbound(signed(body, 'evt-first'), h.deps);
    expect(acked.status).toBe(200);
    expect(h.modelCalls).toEqual({ extract: 0, intent: 0, voice: 0, optOut: 0 });

    await runPersistedLinqIntake(
      db.database,
      { kind: 'linq_intake', event_id: 'evt-first', received_at: NOW.toISOString() },
      h.deps,
    );

    expect(h.conversationJobs).toEqual([]);
    expect(h.transport.bodies()).toHaveLength(1);
    expect(h.replies).toEqual(h.transport.bodies());
    assertNoFixedCopy(h.transport.bodies());
    expect(h.modelCalls.voice).toBeGreaterThan(0);
    expect(h.transport.sent.map((message) => message.to)).toEqual([PHONE]);
  });

  it('returns 500 when the enqueue fails, and the retry queues the same row once', async () => {
    const h = harness();
    h.setVoice('hang');
    h.failIntakeEnqueue();
    const body = messageBody('evt-queue', 'msg-queue');

    const failed = await acknowledgeLinqInbound(signed(body, 'evt-queue'), h.deps);

    expect(failed.status).toBe(500);
    await expect(failed.json()).resolves.toEqual({ outcome: 'enqueue_failed' });
    expect(h.modelCalls.voice).toBe(0);
    expect((await storedEvent('evt-queue'))?.enqueuedAt).toBeNull();

    h.deps.enqueueIntake = async (job) => {
      h.intakeJobs.push(job);
    };
    const retried = await acknowledgeLinqInbound(signed(body, 'evt-queue'), h.deps);
    expect(retried.status).toBe(200);
    await expect(retried.json()).resolves.toEqual({ outcome: 'queued' });
    expect(h.intakeJobs).toHaveLength(1);
    expect((await storedEvent('evt-queue'))?.enqueuedAt).toEqual(NOW);
  });

  it('keeps a delivery receipt on the request and does not enqueue it', async () => {
    const h = harness();
    h.setVoice('hang');
    const body = JSON.stringify({
      api_version: 'v3',
      webhook_version: '2026-02-03',
      event_type: 'message.delivered',
      event_id: 'evt-receipt',
      data: { id: 'out-unknown' },
    });

    const res = await acknowledgeLinqInbound(signed(body, 'evt-receipt'), h.deps);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ outcome: 'receipt' });
    expect(h.intakeJobs).toEqual([]);
    expect(h.modelCalls).toEqual({ extract: 0, intent: 0, voice: 0, optOut: 0 });
    expect(await storedEvent('evt-receipt')).toBeNull();
  });
});
