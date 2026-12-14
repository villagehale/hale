import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelMessageReceivedJob } from '~/lib/channel/inbound-route';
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
import { FakeTransport } from '~/lib/channel/intake/transport';
import { loadReconcileView } from '~/lib/channel/reconcile/view';
import { createInboundBurst } from '~/lib/channel/router/burst';
import type {
  BurstReaderInput,
  BurstReading,
  InboundBurstReader,
} from '~/lib/channel/router/burst-reader';
import type { ChannelTurn } from '~/lib/channel/router/coach-runtime';
import { createDisambiguationStore } from '~/lib/channel/router/disambiguation';
import { FakeReplyTransport } from '~/lib/channel/router/reply-route';
import { type ChannelRouterDeps, routeChannelMessage } from '~/lib/channel/router/route';
import { darkSideTurn } from '~/lib/channel/router/side-turn.fixture';
import {
  auditSmokeAlarmClaim,
  auditTurnLedger,
  loadInboundContext,
} from '~/lib/channel/router/wiring';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { calendarOffersIdle } from '~/lib/integrations/calendar-offer-read';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { POST } from '../../../app/api/channels/linq/inbound/route';
import type { LinqIntakeEnqueue } from './intake-job';
import { runPersistedLinqIntake } from './intake-turn';
import { signLinqWebhook } from './signature';

/**
 * The production Linq door, then the router, with the sibling still in intake.
 *
 * CI's burst tests seed channel_messages. Prod did not: the URL's row is written
 * after its opt-out read, and that read took longer than the 8s hold. This drives
 * POST /api/channels/linq/inbound and answers both bubbles from the stored webhook.
 */

const door = vi.hoisted(() => ({
  deps: null as Record<string, unknown> | null,
  intakeJobs: [] as LinqIntakeEnqueue[],
}));

vi.mock('next/server', async (importActual) => ({
  ...(await importActual<typeof import('next/server')>()),
  after: (fn: () => unknown) => {
    void fn();
  },
}));

vi.mock('~/lib/cron/kick-drain', async (importActual) => {
  const actual = await importActual<typeof import('~/lib/cron/kick-drain')>();
  return { ...actual, kickDrain: async () => {} };
});

vi.mock('~/lib/channel/linq/deps', () => ({
  linqInboundDeps: () => {
    if (!door.deps) throw new Error('linq deps unset');
    return door.deps;
  },
}));

vi.mock('~/lib/channel/inbound-deps', () => ({
  enqueueLinqIntakeTurn: async (job: LinqIntakeEnqueue) => {
    door.intakeJobs.push(job);
  },
}));

const ENC_KEY = Buffer.alloc(32, 7).toString('base64');
const SECRET = `whsec_${Buffer.alloc(32, 9).toString('base64')}`;
const PHONE = '+14375550147';
const CHAT_ID = 'chat-burst-webhook';
const ASK = '能帮leo报名这个吗';
const URL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/207168';
const INBOUND_URL = 'https://app.villagehale.com/api/channels/linq/inbound?version=2026-02-03';

let db: TestDb;

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = ENC_KEY;
  db = await createTestDb();
}, 120_000);

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  door.deps = null;
  door.intakeJobs = [];
  vi.stubEnv('APP_ENCRYPTION_KEY', ENC_KEY);
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_WEBHOOK_SECRET', SECRET);
  vi.stubEnv('LINQ_FROM_E164', '+14165550100');
});

function messageBody(eventId: string, messageId: string, text: string, sentAt: Date): string {
  return JSON.stringify({
    api_version: 'v3',
    webhook_version: '2026-02-03',
    event_type: 'message.received',
    event_id: eventId,
    created_at: sentAt.toISOString(),
    data: {
      chat: { id: CHAT_ID, is_group: false },
      id: messageId,
      direction: 'inbound',
      sender_handle: { handle: PHONE, is_me: false },
      parts: [{ type: 'text', value: text }],
      sent_at: sentAt.toISOString(),
      service: 'iMessage',
    },
  });
}

function signed(body: string, webhookId: string, sentAt: Date): Request {
  const timestamp = String(Math.floor(sentAt.getTime() / 1000));
  return new Request(INBOUND_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'webhook-id': webhookId,
      'webhook-timestamp': timestamp,
      'webhook-signature': signLinqWebhook({
        secret: SECRET,
        webhookId,
        timestamp,
        rawBody: body,
      }),
    },
    body,
  });
}

function foldAllReader(): InboundBurstReader {
  return {
    async read(input: BurstReaderInput): Promise<BurstReading> {
      return { status: 'read', groups: [input.messages.map((message) => message.ref)] };
    },
  };
}

function routerDeps(
  coachBodies: string[],
  options: {
    reader?: InboundBurstReader;
    now?: () => Date;
    sleep?: (ms: number) => Promise<void>;
    beforeUnclaimedDelete?: () => Promise<void>;
  } = {},
): ChannelRouterDeps {
  const now = options.now ?? (() => new Date());
  return {
    database: db.database,
    loadContext: loadInboundContext,
    transport: new FakeReplyTransport(),
    handlers: [],
    offDomain: { consider: async () => ({ status: 'in_domain', fallback: null }) },
    coach: {
      async respond(turn: ChannelTurn) {
        coachBodies.push(turn.body);
        return { reply: 'Got it.', planOffer: null, activityPromise: null, spotWatch: null };
      },
    },
    smokeAlarm: auditSmokeAlarmClaim(db.database),
    turns: auditTurnLedger(db.database),
    burst: createInboundBurst(db.database, {
      enabled: () => true,
      reader: options.reader ?? foldAllReader(),
      now,
      sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      beforeUnclaimedDelete: options.beforeUnclaimedDelete,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    }),
    sideTurn: darkSideTurn(),
    apology: { compose: async () => ({ status: 'composed', reply: 'sorry' }) },
    sendParentReaction: async () => ({ status: 'sent' }),
    floodLine: { compose: async () => ({ status: 'composed', line: 'busy' }) },
    recordPlanOffer: async () => ({ status: 'recorded' }),
    recordCapabilityNotes: async () => ({ status: 'recorded', declined: 0, corrected: 0 }),
    recordActivityPromise: async () => ({
      status: 'recorded',
      commitmentId: '77777777-7777-4777-8777-777777777777',
    }),
    questions: { open: async () => [] },
    replyResolver: { read: async () => ({ status: 'unresolved', reason: 'no_target' }) },
    calendarOffers: calendarOffersIdle,
    weekdayCareReader: { read: async () => ({ status: 'nothing_stated' as const }) },
    schoolBreakReplyReader: { read: async () => ({ status: 'nothing_stated' as const }) },
    recordSchoolBreak: async () => {},
    disambiguation: createDisambiguationStore(),
    reconcileView: loadReconcileView,
    claimShadow: { coachTurn: () => 'off', sweep: () => 'off', dispatch: () => 'off' },
    claimEnforcer: {
      enforces: () => false,
      read: async () => {
        throw new Error('the claim reader is not enforced here');
      },
    },
    recordStatedState: async () => ({ status: 'nothing_stated' }),
    weekdayCareAnswerTarget: async () => ({ status: 'no_open_ask' as const }),
    recordWeekdayCare: async (_database, input) => ({
      status: 'recorded' as const,
      care: input.care,
      providerNamed: input.provider !== null,
    }),
    searchWeekdays: async () => ({ status: 'abstain' as const, reason: 'not_configured' }),
    recordRegistrationWatch: async () => ({ status: 'recorded' }),
    armWatchedSpot: async () => ({ status: 'armed', spotId: 'spot-1' }),
    dispatchDeepResearch: async () => ({ status: 'enqueued' }),
    limiter: new FakeRateLimiter(() => Date.now()),
    now,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  };
}

function keepApartReader(): InboundBurstReader {
  return {
    async read(input: BurstReaderInput): Promise<BurstReading> {
      return { status: 'read', groups: input.messages.map((message) => [message.ref]) };
    },
  };
}

function intakeDeps(optOut: IntakeDeps['optOutReader']): IntakeDeps {
  return {
    transport: new FakeTransport(),
    threadMessage: async () => 'conv-1',
    extractor: new FakeExtractor([{ children: [], postalCode: null }]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: fakeRadar,
    answerComposer: fakeSilentAnswerComposer,
    friendVoice: scriptedFriendVoice,
    openQuestions: fakeNoOpenQuestions,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => Date.now()),
    optOutReader: optOut,
    now: new Date(),
  };
}

describe.sequential('a Linq burst on the webhook door', () => {
  it('one reply sees the text and the URL while the URL is still only an event row', async () => {
    const fam = await seedFamily(db.database, 'Webhook Burst');
    await db.database.insert(schema.parentChannels).values({
      userId: fam.parentUserId,
      familyId: fam.familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(PHONE),
      phoneE164Hash: phoneBlindIndex(PHONE),
      verifiedAt: new Date(),
    });
    const optOutCalls: string[] = [];
    const conversationJobs: ChannelMessageReceivedJob[] = [];
    door.deps = {
      database: db.database,
      intake: () =>
        intakeDeps({
          async read(input) {
            optOutCalls.push(input.text);
            if (input.text.trim().startsWith('http')) {
              throw new Error('a URL-only bubble must not be read for opt-out');
            }
            return { intent: 'none', confirmation: '', language: null };
          },
        }),
      enqueue: async (job: ChannelMessageReceivedJob) => {
        conversationJobs.push(job);
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
      countOutcome: async () => {},
      now: () => new Date(),
      markRead: async () => ({ status: 'accepted' as const }),
    };

    const firstAt = new Date();
    const asked = await POST(
      signed(messageBody('evt-ask', 'msg-ask', ASK, firstAt), 'evt-ask', firstAt),
    );
    expect(asked.status).toBe(200);
    const askJob = door.intakeJobs[0];
    if (!askJob) throw new Error('the ask was not queued');
    await runPersistedLinqIntake(
      db.database,
      { kind: 'linq_intake', event_id: askJob.eventId, received_at: askJob.receivedAt },
      door.deps as never,
    );
    expect(conversationJobs).toHaveLength(1);
    expect(conversationJobs[0]?.in_group).toBe(false);
    expect(optOutCalls).toEqual([ASK]);

    const secondAt = new Date(firstAt.getTime() + 2_000);
    const linked = await POST(
      signed(messageBody('evt-url', 'msg-url', URL, secondAt), 'evt-url', secondAt),
    );
    expect(linked.status).toBe(200);
    const urlJob = door.intakeJobs[1];
    if (!urlJob) throw new Error('the link was not queued');

    const coachBodies: string[] = [];
    const firstJob = conversationJobs[0];
    if (!firstJob) throw new Error('no router job');
    const started = Date.now();
    const result = await routeChannelMessage(routerDeps(coachBodies), firstJob);
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(coachBodies).toEqual([`${ASK}\n${URL}`]);
    expect(result).toMatchObject({ status: 'agent_replied' });

    await runPersistedLinqIntake(
      db.database,
      { kind: 'linq_intake', event_id: urlJob.eventId, received_at: urlJob.receivedAt },
      door.deps as never,
    );
    expect(optOutCalls).toEqual([ASK]);
    expect(conversationJobs).toHaveLength(1);
  }, 20_000);

  it('lands the sibling while its opt-out read is still in flight, and replies once', async () => {
    const fam = await seedFamily(db.database, 'Webhook Slow Read');
    const phone = '+14375550148';
    await db.database.insert(schema.parentChannels).values({
      userId: fam.parentUserId,
      familyId: fam.familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(phone),
      phoneE164Hash: phoneBlindIndex(phone),
      verifiedAt: new Date(),
    });
    const sibling = `看这个 ${URL}`;
    let releaseSlowRead: () => void = () => {};
    const slowRead = new Promise<void>((resolve) => {
      releaseSlowRead = resolve;
    });
    let urlReadStarted = false;
    const conversationJobs: ChannelMessageReceivedJob[] = [];
    const bodyFor = (text: string, at: Date, eventId: string, messageId: string) =>
      messageBody(eventId, messageId, text, at).replace(PHONE, phone);
    door.deps = {
      database: db.database,
      intake: () =>
        intakeDeps({
          async read(input) {
            if (input.text.includes('http')) {
              urlReadStarted = true;
              await slowRead;
            }
            return { intent: 'none', confirmation: '', language: null };
          },
        }),
      enqueue: async (job: ChannelMessageReceivedJob) => {
        conversationJobs.push(job);
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
      countOutcome: async () => {},
      now: () => new Date(),
      markRead: async () => ({ status: 'accepted' as const }),
    };

    const firstAt = new Date();
    const asked = await POST(
      signed(bodyFor(ASK, firstAt, 'evt-ask-slow', 'msg-ask-slow'), 'evt-ask-slow', firstAt),
    );
    expect(asked.status).toBe(200);
    const askJob = door.intakeJobs[0];
    if (!askJob) throw new Error('the ask was not queued');
    await runPersistedLinqIntake(
      db.database,
      { kind: 'linq_intake', event_id: askJob.eventId, received_at: askJob.receivedAt },
      door.deps as never,
    );

    const secondAt = new Date(firstAt.getTime() + 2_000);
    const linked = await POST(
      signed(
        bodyFor(sibling, secondAt, 'evt-link-slow', 'msg-link-slow'),
        'evt-link-slow',
        secondAt,
      ),
    );
    expect(linked.status).toBe(200);
    const linkJob = door.intakeJobs[1];
    if (!linkJob) throw new Error('the link was not queued');
    const urlIntake = runPersistedLinqIntake(
      db.database,
      { kind: 'linq_intake', event_id: linkJob.eventId, received_at: linkJob.receivedAt },
      door.deps as never,
    );
    await vi.waitFor(() => expect(urlReadStarted).toBe(true), { timeout: 5_000 });

    const coachBodies: string[] = [];
    const firstJob = conversationJobs[0];
    if (!firstJob) throw new Error('no router job');
    const started = Date.now();
    const routing = routeChannelMessage(routerDeps(coachBodies), firstJob);
    await new Promise((resolve) => setTimeout(resolve, 50));
    releaseSlowRead();
    try {
      const result = await routing;
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(coachBodies).toEqual([`${ASK}\n${sibling}`]);
      expect(result).toMatchObject({ status: 'agent_replied' });
    } finally {
      releaseSlowRead();
    }
    await urlIntake;
    const siblingJob = conversationJobs[1];
    if (siblingJob) {
      const second = await routeChannelMessage(routerDeps(coachBodies), siblingJob);
      expect(second).toMatchObject({ status: 'folded' });
    }
    expect(coachBodies).toEqual([`${ASK}\n${sibling}`]);
  }, 20_000);

  it('does not route a STOP sibling, folded or left for the reconciler', async () => {
    const phone = '+14375550149';
    const fam = await seedFamily(db.database, 'Webhook Stop Sibling');
    await db.database.insert(schema.parentChannels).values({
      userId: fam.parentUserId,
      familyId: fam.familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(phone),
      phoneE164Hash: phoneBlindIndex(phone),
      verifiedAt: new Date(),
    });
    const stop = 'arrête';
    const conversationJobs: ChannelMessageReceivedJob[] = [];
    const bodyFor = (text: string, at: Date, eventId: string, messageId: string) =>
      messageBody(eventId, messageId, text, at).replace(PHONE, phone);
    door.deps = {
      database: db.database,
      intake: () =>
        intakeDeps({
          async read(input) {
            if (input.text === ASK) return { intent: 'none', confirmation: '', language: null };
            return {
              intent: 'stop',
              confirmation: 'Done, you will not hear from me again.',
              language: 'fr',
            };
          },
        }),
      enqueue: async (job: ChannelMessageReceivedJob) => {
        conversationJobs.push(job);
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
      countOutcome: async () => {},
      now: () => new Date(),
      markRead: async () => ({ status: 'accepted' as const }),
    };

    const firstAt = new Date();
    expect(
      (
        await POST(
          signed(bodyFor(ASK, firstAt, 'evt-ask-stop', 'msg-ask-stop'), 'evt-ask-stop', firstAt),
        )
      ).status,
    ).toBe(200);
    const askJob = door.intakeJobs[0];
    if (!askJob) throw new Error('the ask was not queued');
    await runPersistedLinqIntake(
      db.database,
      { kind: 'linq_intake', event_id: askJob.eventId, received_at: askJob.receivedAt },
      door.deps as never,
    );

    const secondAt = new Date(firstAt.getTime() + 2_000);
    expect(
      (await POST(signed(bodyFor(stop, secondAt, 'evt-stop', 'msg-stop'), 'evt-stop', secondAt)))
        .status,
    ).toBe(200);
    const stopJob = door.intakeJobs[1];
    if (!stopJob) throw new Error('the stop was not queued');
    await runPersistedLinqIntake(
      db.database,
      { kind: 'linq_intake', event_id: stopJob.eventId, received_at: stopJob.receivedAt },
      door.deps as never,
    );

    const coachBodies: string[] = [];
    const firstJob = conversationJobs[0];
    if (!firstJob) throw new Error('no router job');
    const started = Date.now();
    const result = await routeChannelMessage(routerDeps(coachBodies), firstJob);
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(result).toMatchObject({ status: 'unreachable' });
    expect(coachBodies).toEqual([]);
    expect(conversationJobs).toHaveLength(1);
    // The stop revoked the channel, so the earlier ask is not texted. The stop
    // itself was never queued and has no channel row to sweep.
    const stopped = await db.database
      .select({ id: schema.channelMessages.id })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.providerMessageId, 'msg-stop'));
    expect(stopped).toEqual([]);
  }, 20_000);

  it('does not answer a STOP sibling whose opt-out read is still in flight', async () => {
    const phone = '+14375550150';
    const fam = await seedFamily(db.database, 'Webhook Stop In Flight');
    await db.database.insert(schema.parentChannels).values({
      userId: fam.parentUserId,
      familyId: fam.familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(phone),
      phoneE164Hash: phoneBlindIndex(phone),
      verifiedAt: new Date(),
    });
    // Not the word the previous test already read: the opt-out cache answers a
    // repeated text without calling this reader.
    const stop = 'arrête tout de suite';
    let releaseStop: () => void = () => {};
    const stopRead = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    let stopReadStarted = false;
    const conversationJobs: ChannelMessageReceivedJob[] = [];
    const bodyFor = (text: string, at: Date, eventId: string, messageId: string) =>
      messageBody(eventId, messageId, text, at).replace(PHONE, phone);
    door.deps = {
      database: db.database,
      intake: () =>
        intakeDeps({
          async read(input) {
            if (input.text === ASK) return { intent: 'none', confirmation: '', language: null };
            stopReadStarted = true;
            await stopRead;
            return {
              intent: 'stop',
              confirmation: 'Done, you will not hear from me again.',
              language: 'fr',
            };
          },
        }),
      enqueue: async (job: ChannelMessageReceivedJob) => {
        conversationJobs.push(job);
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
      countOutcome: async () => {},
      now: () => new Date(),
      markRead: async () => ({ status: 'accepted' as const }),
    };

    const firstAt = new Date();
    expect(
      (
        await POST(
          signed(
            bodyFor(ASK, firstAt, 'evt-ask-stop-hold', 'msg-ask-stop-hold'),
            'evt-ask-stop-hold',
            firstAt,
          ),
        )
      ).status,
    ).toBe(200);
    const askJob = door.intakeJobs[0];
    if (!askJob) throw new Error('the ask was not queued');
    await runPersistedLinqIntake(
      db.database,
      { kind: 'linq_intake', event_id: askJob.eventId, received_at: askJob.receivedAt },
      door.deps as never,
    );
    const secondAt = new Date(firstAt.getTime() + 2_000);
    expect(
      (
        await POST(
          signed(
            bodyFor(stop, secondAt, 'evt-stop-hold', 'msg-stop-hold'),
            'evt-stop-hold',
            secondAt,
          ),
        )
      ).status,
    ).toBe(200);
    const stopJob = door.intakeJobs[1];
    if (!stopJob) throw new Error('the stop was not queued');
    const stopIntake = runPersistedLinqIntake(
      db.database,
      { kind: 'linq_intake', event_id: stopJob.eventId, received_at: stopJob.receivedAt },
      door.deps as never,
    );
    await vi.waitFor(() => expect(stopReadStarted).toBe(true), { timeout: 5_000 });

    let clock = Date.now();
    const coachBodies: string[] = [];
    const firstJob = conversationJobs[0];
    if (!firstJob) throw new Error('no router job');
    try {
      const result = await routeChannelMessage(
        routerDeps(coachBodies, {
          now: () => new Date(clock),
          sleep: async (ms) => {
            clock += ms;
          },
        }),
        firstJob,
      );
      expect(coachBodies).toEqual([ASK]);
      expect(result).toMatchObject({ status: 'agent_replied' });
    } finally {
      releaseStop();
    }
    await stopIntake;
    expect(conversationJobs).toHaveLength(1);
    const stopped = await db.database
      .select({ id: schema.channelMessages.id })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.providerMessageId, 'msg-stop-hold'));
    expect(stopped).toEqual([]);
  }, 20_000);

  it('keeps a sibling it did not fold, and does not drop it when intake finishes in the release window', async () => {
    const phone = '+14375550151';
    const fam = await seedFamily(db.database, 'Webhook Kept Apart');
    await db.database.insert(schema.parentChannels).values({
      userId: fam.parentUserId,
      familyId: fam.familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(phone),
      phoneE164Hash: phoneBlindIndex(phone),
      verifiedAt: new Date(),
    });
    const conversationJobs: ChannelMessageReceivedJob[] = [];
    const bodyFor = (text: string, at: Date, eventId: string, messageId: string) =>
      messageBody(eventId, messageId, text, at).replace(PHONE, phone);
    door.deps = {
      database: db.database,
      intake: () =>
        intakeDeps({
          async read() {
            return { intent: 'none', confirmation: '', language: null };
          },
        }),
      enqueue: async (job: ChannelMessageReceivedJob) => {
        conversationJobs.push(job);
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
      countOutcome: async () => {},
      now: () => new Date(),
      markRead: async () => ({ status: 'accepted' as const }),
    };

    const firstAt = new Date();
    expect(
      (
        await POST(
          signed(bodyFor(ASK, firstAt, 'evt-ask-apart', 'msg-ask-apart'), 'evt-ask-apart', firstAt),
        )
      ).status,
    ).toBe(200);
    const askJob = door.intakeJobs[0];
    if (!askJob) throw new Error('the ask was not queued');
    await runPersistedLinqIntake(
      db.database,
      { kind: 'linq_intake', event_id: askJob.eventId, received_at: askJob.receivedAt },
      door.deps as never,
    );
    const secondAt = new Date(firstAt.getTime() + 2_000);
    expect(
      (
        await POST(
          signed(
            bodyFor(URL, secondAt, 'evt-url-apart', 'msg-url-apart'),
            'evt-url-apart',
            secondAt,
          ),
        )
      ).status,
    ).toBe(200);
    const urlJob = door.intakeJobs[1];
    if (!urlJob) throw new Error('the link was not queued');

    const coachBodies: string[] = [];
    const firstJob = conversationJobs[0];
    if (!firstJob) throw new Error('no router job');
    const result = await routeChannelMessage(
      routerDeps(coachBodies, {
        reader: keepApartReader(),
        beforeUnclaimedDelete: async () => {
          await runPersistedLinqIntake(
            db.database,
            { kind: 'linq_intake', event_id: urlJob.eventId, received_at: urlJob.receivedAt },
            door.deps as never,
          );
        },
      }),
      firstJob,
    );

    expect(coachBodies).toEqual([ASK]);
    expect(result).toMatchObject({ status: 'agent_replied' });
    expect(conversationJobs.map((job) => job.provider_message_id)).toContain('msg-url-apart');
    const kept = await db.database
      .select({
        id: schema.channelMessages.id,
        handedOffAt: schema.channelMessages.handedOffAt,
      })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.providerMessageId, 'msg-url-apart'));
    expect(kept).toHaveLength(1);
    expect(kept[0]?.handedOffAt).not.toBeNull();
  }, 20_000);
});
