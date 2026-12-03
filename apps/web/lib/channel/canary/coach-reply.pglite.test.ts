import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { loadReconcileView } from '~/lib/channel/reconcile/view';
import { createDisambiguationStore } from '~/lib/channel/router/disambiguation';
import { createReplyTransport } from '~/lib/channel/router/reply-transport';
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
import { CANARY_BODY, CANARY_CHAT_ID_PREFIX } from './config';
import { inboundCanaryHandler } from './handler';
import { readProdGateTurn } from './prod-gate';
import { seedCanaryHousehold } from './seed';

/**
 * The coach-path probe, through the real router and the real Linq door.
 *
 * The model is a stub that returns a sentence. Everything else — the canary
 * handler, the context load, typing, the send, the receipt — is the production
 * path. A probe chat must come back answered with no request to Linq and no
 * direction=out row. A real chat on the same flag still posts to Linq.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const DEPLOYMENT_ID = 'dpl_candidate';
const NOW = new Date('2026-12-03T12:00:00.000Z');
const REPLY = 'EarlyON is 5 to 7 at Acton.';
const PARENT_PHONE = '+14165551234';

let db: TestDb;
let canary: { familyId: string; parentUserId: string };
let parent: { familyId: string; parentUserId: string };

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  db = await createTestDb();
  await seedCanaryHousehold(db.database);
  const [who] = await db.database
    .select({
      familyId: schema.parentChannels.familyId,
      parentUserId: schema.parentChannels.userId,
    })
    .from(schema.parentChannels)
    .limit(1);
  if (!who) throw new Error('canary household missing');
  canary = who;
  parent = await seedFamily(db.database, 'Sam');
  await db.database.insert(schema.parentChannels).values({
    familyId: parent.familyId,
    userId: parent.parentUserId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(PARENT_PHONE),
    phoneE164Hash: phoneBlindIndex(PARENT_PHONE),
    verifiedAt: NOW,
  });
}, 120_000);

afterAll(async () => {
  process.env.APP_ENCRYPTION_KEY = '';
  await db.close();
});

beforeEach(async () => {
  vi.stubEnv('COACH_PATH_CANARY_ENABLED', 'true');
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_FROM_E164', '+14165550100');
  vi.stubEnv('PREVIEW_CAPTURE_TRANSPORT', '');
  vi.stubEnv('VERCEL_DEPLOYMENT_ID', DEPLOYMENT_ID);
  vi.stubEnv('LINQ_STICKERS_ENABLED', 'false');
  vi.stubEnv('LINQ_EFFECTS_ENABLED', 'false');
  vi.stubEnv('LINQ_VOICE_MEMOS_ENABLED', 'false');
  vi.stubEnv('LINQ_EXPERIENCES_ENABLED', 'false');
  vi.stubEnv('GENERAL_ANSWER_SEARCH_ENABLED', 'false');
  await db.exec(
    'truncate table audit_log, channel_messages, messages, conversations restart identity cascade',
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function linqSpy() {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    if (url.includes('/messages')) {
      return Response.json({ message: { id: `msg-${calls.length}` } }, { status: 201 });
    }
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

function deps(reply: string): ChannelRouterDeps & { coachCalls: () => number } {
  let calls = 0;
  return {
    coachCalls: () => calls,
    database: db.database,
    loadContext: loadInboundContext,
    transport: createReplyTransport({ phone: new FakeTransport() }),
    handlers: [inboundCanaryHandler()],
    questions: { open: async () => [] },
    offDomain: { consider: async () => ({ status: 'in_domain', fallback: null }) },
    coach: {
      async respond() {
        calls += 1;
        return { reply, planOffer: null, activityPromise: null, spotWatch: null };
      },
    },
    smokeAlarm: auditSmokeAlarmClaim(db.database),
    turns: auditTurnLedger(db.database),
    burst: { plan: async () => ({ kind: 'lone', waitedMs: 0, why: 'flag_off' }) },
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
    searchWeekdays: async () => ({ status: 'abstain' as const, reason: 'not_configured' }),
    recordWeekdayCare: async (_database, input) => ({
      status: 'recorded' as const,
      care: input.care,
      providerNamed: input.provider !== null,
    }),
    recordRegistrationWatch: async () => ({ status: 'recorded' }),
    armWatchedSpot: async () => ({ status: 'armed', spotId: 'spot-1' }),
    dispatchDeepResearch: async () => ({ status: 'enqueued' }),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    now: () => NOW,
    bubbleGapMs: 0,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  };
}

async function inbound(input: {
  familyId: string;
  parentUserId: string;
  body: string;
  chatId: string;
  providerMessageId: string;
}) {
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      providerMessageId: input.providerMessageId,
      providerChatId: input.chatId,
      providerService: 'iMessage',
      status: 'delivered',
      body: input.body,
      inGroup: false,
      sentAt: NOW,
      createdAt: NOW,
      handedOffAt: NOW,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('no inbound row');
  return {
    family_id: input.familyId,
    parent_user_id: input.parentUserId,
    channel_message_id: row.id,
    provider_message_id: input.providerMessageId,
    received_at: NOW.toISOString(),
    in_group: false,
  };
}

async function outboundCount(familyId: string): Promise<number> {
  const rows = await db.database
    .select({ id: schema.channelMessages.id })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, familyId),
        eq(schema.channelMessages.direction, 'out'),
      ),
    );
  return rows.length;
}

async function coachReplyBodies(inboundId: string): Promise<string[]> {
  const rows = await db.database
    .select({ after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.actionTaken, 'sms_canary_coach_reply'),
        eq(schema.auditLog.targetId, inboundId),
      ),
    );
  return rows.flatMap((row) => {
    const after = row.after as { body?: unknown } | null;
    return typeof after?.body === 'string' ? [after.body] : [];
  });
}

describe('a coach-path probe turn', () => {
  it('records the model reply and does not call Linq', async () => {
    const providerMessageId = 'hale-prod-gate-turn';
    const job = await inbound({
      familyId: canary.familyId,
      parentUserId: canary.parentUserId,
      body: CANARY_BODY,
      chatId: `${CANARY_CHAT_ID_PREFIX}${providerMessageId}`,
      providerMessageId,
    });
    const { calls } = linqSpy();
    const router = deps(REPLY);

    const result = await routeChannelMessage(router, job);

    expect(result.status).toBe('agent_replied');
    expect(router.coachCalls()).toBe(1);
    expect(calls).toEqual([]);
    expect(await outboundCount(canary.familyId)).toBe(0);
    const recorded = await db.database
      .select({ after: schema.auditLog.after, targetId: schema.auditLog.targetId })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'sms_canary_coach_reply'));
    expect(recorded).toEqual([
      {
        targetId: job.channel_message_id,
        after: { body: REPLY, part: 0, deploymentId: DEPLOYMENT_ID },
      },
    ]);
    expect(await readProdGateTurn(db.database, providerMessageId)).toMatchObject({
      answered: true,
      deploymentId: DEPLOYMENT_ID,
    });
  });

  it('an empty model reply is never answered, and still does not call Linq', async () => {
    const providerMessageId = 'hale-prod-gate-empty';
    const job = await inbound({
      familyId: canary.familyId,
      parentUserId: canary.parentUserId,
      body: CANARY_BODY,
      chatId: `${CANARY_CHAT_ID_PREFIX}${providerMessageId}`,
      providerMessageId,
    });
    const { calls } = linqSpy();

    const result = await routeChannelMessage(deps('   '), job);

    expect(result.status).toBe('agent_silent');
    expect(calls).toEqual([]);
    expect(await outboundCount(canary.familyId)).toBe(0);
    expect(await coachReplyBodies(job.channel_message_id)).toEqual([]);
    expect(await readProdGateTurn(db.database, providerMessageId)).toMatchObject({
      answered: false,
    });
  });

  it('a real parent chat still sends via Linq', async () => {
    const job = await inbound({
      familyId: parent.familyId,
      parentUserId: parent.parentUserId,
      body: 'what is on saturday',
      chatId: 'chat-real',
      providerMessageId: 'in-real-1',
    });
    const { calls } = linqSpy();

    const result = await routeChannelMessage(deps(REPLY), job);

    expect(result.status).toBe('agent_replied');
    expect(calls.some((url) => url.includes('api.linqapp.com'))).toBe(true);
    expect(await outboundCount(parent.familyId)).toBe(1);
    const probeRows = await db.database
      .select({ id: schema.auditLog.id })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'sms_canary_coach_reply'));
    expect(probeRows).toEqual([]);
  });

  it('with the flag off, the probe answers itself and does not call Linq or the coach', async () => {
    vi.stubEnv('COACH_PATH_CANARY_ENABLED', 'false');
    const providerMessageId = 'hale-canary-flag-off';
    const job = await inbound({
      familyId: canary.familyId,
      parentUserId: canary.parentUserId,
      body: CANARY_BODY,
      chatId: `${CANARY_CHAT_ID_PREFIX}${providerMessageId}`,
      providerMessageId,
    });
    const { calls } = linqSpy();
    const router = deps(REPLY);

    const result = await routeChannelMessage(router, job);

    expect(result).toMatchObject({ status: 'handled', handler: 'inbound_canary' });
    expect(router.coachCalls()).toBe(0);
    expect(calls).toEqual([]);
    expect(await outboundCount(canary.familyId)).toBe(0);
    const answered = await db.database
      .select({ after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'sms_canary_answered'));
    expect(answered).toHaveLength(1);
    expect(await readProdGateTurn(db.database, providerMessageId)).toMatchObject({
      answered: true,
      deploymentId: DEPLOYMENT_ID,
    });
  });
});
