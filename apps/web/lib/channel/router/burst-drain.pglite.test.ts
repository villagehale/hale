import { randomUUID } from 'node:crypto';
import { type Database, schema } from '@hale/db';
import { createQueueWithPolicy } from '@hale/tools-contracts';
import { and, asc, eq } from 'drizzle-orm';
import PgBoss from 'pg-boss';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetPosthogClientsForTests } from '~/lib/analytics/posthog-node';
import {
  UNANSWERED_ROUTE,
  pageUnansweredParentTexts,
  sweepUnansweredMessages,
} from '~/lib/analytics/unanswered';
import {
  CANARY_ANSWERED_ACTION,
  CANARY_BODY,
  CANARY_CHAT_ID_PREFIX,
  canaryChannel,
} from '~/lib/channel/canary/config';
import { inboundCanaryHandler } from '~/lib/channel/canary/handler';
import { CANARY_SID_PREFIX } from '~/lib/channel/canary/run';
import { seedCanaryHousehold } from '~/lib/channel/canary/seed';
import type { EveningRequestReader } from '~/lib/channel/checkin/request';
import {
  CHANNEL_MESSAGE_RECEIVED_DLQ,
  CHANNEL_MESSAGE_RECEIVED_EXPIRE_SECONDS,
  CHANNEL_MESSAGE_RECEIVED_POLICY,
  CHANNEL_MESSAGE_RECEIVED_QUEUE,
  CHANNEL_MESSAGE_RECEIVED_RETRY,
} from '~/lib/channel/config';
import type { ChannelMessageReceivedJob } from '~/lib/channel/inbound-route';
import { loadReconcileView } from '~/lib/channel/reconcile/view';
import { resolveNoteConversation } from '~/lib/coach/conversation';
import { channelSmsNoteKey } from '~/lib/coach/note-key';
import {
  type DrainDeps,
  type DrainHandlers,
  drainBossFrom,
  drainHotQueues,
} from '~/lib/cron/drain';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { calendarOffersIdle } from '~/lib/integrations/calendar-offer-read';
import { failurePageOpsPager } from '~/lib/monitoring/failure-page';
import { aggregateOpsDaily } from '~/lib/monitoring/ops-daily';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { TURN_FOLDED_ACTION, createInboundBurst } from './burst';
import type { BurstReaderInput, InboundBurstReader } from './burst-reader';
import type { ChannelTurn } from './coach-runtime';
import { createDisambiguationStore } from './disambiguation';
import { eveningCheckInHandler } from './handlers';
import type { OpenQuestion } from './open-questions';
import { FakeReplyTransport } from './reply-route';
import { type ChannelRouterDeps, type RouterStatus, routeChannelMessage } from './route';
import { darkSideTurn } from './side-turn.fixture';
import { auditSmokeAlarmClaim, auditTurnLedger, loadInboundContext } from './wiring';
import { quietAckEtaPorts } from '~/lib/testing/ack-eta-ports';

/**
 * Back-to-back texts through the PRODUCTION drain (VIL-679): the real pg-boss on pglite,
 * the real per-parent singleton key, the real claim loop, the real context read and turn
 * ledger, and the real burst planner. The coach and the reader are the only stand-ins —
 * what they would say is the evals' job (rule #8); what is pinned here is that one drain
 * run takes both jobs, the first folds the second, the parent gets exactly one reply, and
 * the second job stops at GATE 0 as `folded` rather than answering again.
 */

const PHONE = '+14165550142';
const CHAT = 'chat-burst-direct';
const QUEUE = CHANNEL_MESSAGE_RECEIVED_QUEUE;

let db: TestDb;
let boss: PgBoss;

async function bootPgBoss(): Promise<PgBoss> {
  const started = new PgBoss({
    schema: 'pgboss',
    supervise: false,
    schedule: false,
    db: {
      async executeSql(text: string, values?: unknown[]) {
        if (values && values.length > 0) return await db.client.query(text, values);
        const results = await db.client.exec(text);
        return results.at(-1) ?? { rows: [] };
      },
    },
  } as never);
  await started.start();
  await createQueueWithPolicy(started, QUEUE, {
    expireInSeconds: CHANNEL_MESSAGE_RECEIVED_EXPIRE_SECONDS,
    policy: CHANNEL_MESSAGE_RECEIVED_POLICY,
    retry: CHANNEL_MESSAGE_RECEIVED_RETRY,
    deadLetter: CHANNEL_MESSAGE_RECEIVED_DLQ,
  });
  return started;
}

beforeAll(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  db = await createTestDb();
  boss = await bootPgBoss();
}, 120_000);

afterAll(async () => {
  await boss.stop({ wait: false });
  await db.close();
  vi.unstubAllEnvs();
});

function foldAllReader(): InboundBurstReader & { calls: BurstReaderInput[] } {
  const reader = {
    calls: [] as BurstReaderInput[],
    async read(input: BurstReaderInput) {
      reader.calls.push(input);
      return { status: 'read' as const, groups: [input.messages.map((m) => m.ref)] };
    },
  };
  return reader;
}

function routerDeps(
  transport: FakeReplyTransport,
  reader: InboundBurstReader,
  options: {
    database?: Database;
    enabled?: () => boolean;
    loadContext?: ChannelRouterDeps['loadContext'];
    coached?: ChannelTurn[];
    handlers?: ChannelRouterDeps['handlers'];
    questions?: ChannelRouterDeps['questions'];
  } = {},
): ChannelRouterDeps {
  const now = () => new Date();
  const database = options.database ?? db.database;
  return {
    database,
    loadContext: options.loadContext ?? loadInboundContext,
    transport,
    handlers: options.handlers ?? [],
    offDomain: { consider: async () => ({ status: 'in_domain', fallback: null }) },
    coach: {
      async respond(turn) {
        options.coached?.push(turn);
        return {
          reply: 'Looking within $900 for her.',
          planOffer: null,
          activityPromise: null,
          spotWatch: null,
        };
      },
    },
    smokeAlarm: auditSmokeAlarmClaim(database),
    turns: auditTurnLedger(database),
    burst: createInboundBurst(database, {
      enabled: options.enabled ?? (() => true),
      reader,
      now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    }),
    sideTurn: darkSideTurn(),
    apology: { compose: async () => ({ status: 'composed', reply: 'sorry' }) },
    holdingLine: { compose: async () => ({ status: 'composed', line: 'on it' }) },
    holdingTapback: { compose: async () => ({ status: 'composed', reaction: { type: 'like' } }) },
    ackEta: quietAckEtaPorts(),
    sendParentReaction: async () => ({ status: 'sent' }),
    floodLine: { compose: async () => ({ status: 'composed', line: 'busy' }) },
    recordPlanOffer: async () => ({ status: 'recorded' }),
    recordCapabilityNotes: async () => ({ status: 'recorded', declined: 0, corrected: 0 }),
    recordActivityPromise: async () => ({
      status: 'recorded',
      commitmentId: '77777777-7777-4777-8777-777777777777',
    }),
    questions: options.questions ?? { open: async () => [] },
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
    recordWeekdayCare: async (_db, input) => ({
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

function drainDeps(channelMessage: DrainHandlers['channelMessage']): DrainDeps {
  const inert = async () => undefined;
  return {
    boss: drainBossFrom(boss),
    handlers: {
      runOrchestrator: inert as unknown as DrainHandlers['runOrchestrator'],
      executeApprovedAction: inert as unknown as DrainHandlers['executeApprovedAction'],
      approvedActionDead: inert,
      rerank: inert,
      channelSend: inert,
      channelSendDead: inert,
      channelMessage,
      foldedInto: async () => [],
      deepResearch: inert,
      autonomyNotices: inert,
    },
    log: { info: vi.fn(), error: vi.fn() },
    now: () => Date.now(),
    pageExpiredTurn: vi.fn(async () => undefined),
  };
}

describe('two texts on one parent key, one drain run', () => {
  it('folds the second into the first: one reply, under the second text', async () => {
    const fam = await seedFamily(db.database, 'Burst Drain');
    await db.database.insert(schema.parentChannels).values({
      familyId: fam.familyId,
      userId: fam.parentUserId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(PHONE),
      phoneE164Hash: phoneBlindIndex(PHONE),
      verifiedAt: new Date(),
    });
    // Arrived seconds ago, so the settle finds them quiet and does not wait.
    const arrived = Date.now() - 6_000;
    const jobs: ChannelMessageReceivedJob[] = [];
    for (const [offset, body, providerId] of [
      [0, '$600 budget for a fall program', 'prov-burst-1'],
      [700, '$900', 'prov-burst-2'],
    ] as const) {
      const [row] = await db.database
        .insert(schema.channelMessages)
        .values({
          familyId: fam.familyId,
          parentUserId: fam.parentUserId,
          channel: 'imessage',
          direction: 'in',
          category: 'reply',
          providerMessageId: providerId,
          providerChatId: CHAT,
          status: 'delivered',
          body,
          inGroup: false,
          createdAt: new Date(arrived + offset),
        })
        .returning({ id: schema.channelMessages.id });
      if (!row) throw new Error('no inbound row');
      const job: ChannelMessageReceivedJob = {
        family_id: fam.familyId,
        parent_user_id: fam.parentUserId,
        channel_message_id: row.id,
        provider_message_id: providerId,
        received_at: new Date(arrived + offset).toISOString(),
        in_group: false,
      };
      jobs.push(job);
      const created = await boss.send(QUEUE, job, {
        id: row.id,
        singletonKey: channelSmsNoteKey(fam.parentUserId),
        expireInSeconds: CHANNEL_MESSAGE_RECEIVED_EXPIRE_SECONDS,
      });
      if (!created) throw new Error('pg-boss created no job');
      // pglite's clock ticks in ms: stamp the claim order explicitly.
      await db.client.query(
        "update pgboss.job set created_on = now() + $2::int * interval '1 millisecond', start_after = now() - interval '1 minute' where id = $1",
        [created, offset + 1],
      );
    }

    const transport = new FakeReplyTransport();
    const reader = foldAllReader();
    const deps = routerDeps(transport, reader);
    const outcomes: Array<{ id: string; status: RouterStatus }> = [];
    const summary = await drainHotQueues(
      drainDeps(async (job) => {
        const result = await routeChannelMessage(deps, job as ChannelMessageReceivedJob);
        outcomes.push({
          id: (job as ChannelMessageReceivedJob).channel_message_id,
          status: result.status,
        });
      }),
    );

    const [first, second] = jobs;
    expect(summary.processed).toBe(2);
    expect(outcomes).toEqual([
      { id: first?.channel_message_id, status: 'agent_replied' },
      { id: second?.channel_message_id, status: 'folded' },
    ]);
    expect(reader.calls).toHaveLength(1);
    expect(transport.bodies()).toEqual(['Looking within $900 for her.']);
    expect(transport.sent[0]?.route).toMatchObject({
      channel: 'imessage',
      chatId: CHAT,
      replyToMessageId: 'prov-burst-2',
    });
    const ledger = auditTurnLedger(db.database);
    expect(
      await ledger.stageOf({
        familyId: fam.familyId,
        channelMessageId: first?.channel_message_id ?? '',
      }),
    ).toBe('answered');
    expect(
      await ledger.stageOf({
        familyId: fam.familyId,
        channelMessageId: second?.channel_message_id ?? '',
      }),
    ).toBe('folded');
  });
});

async function seedDirectParent(database: Database, name: string, phone: string) {
  const fam = await seedFamily(database, name);
  await database.insert(schema.parentChannels).values({
    familyId: fam.familyId,
    userId: fam.parentUserId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(),
  });
  return fam;
}

/** Inbound 1:1 rows that arrived seconds ago, so the settle finds them quiet. */
async function directTexts(
  database: Database,
  fam: { familyId: string; parentUserId: string },
  chatId: string,
  bodies: readonly string[],
): Promise<ChannelMessageReceivedJob[]> {
  const arrived = Date.now() - 6_000;
  const jobs: ChannelMessageReceivedJob[] = [];
  for (const [index, body] of bodies.entries()) {
    const at = new Date(arrived + index * 700);
    const providerId = `prov-${randomUUID()}`;
    const [row] = await database
      .insert(schema.channelMessages)
      .values({
        familyId: fam.familyId,
        parentUserId: fam.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        providerMessageId: providerId,
        providerChatId: chatId,
        status: 'delivered',
        body,
        inGroup: false,
        createdAt: at,
      })
      .returning({ id: schema.channelMessages.id });
    if (!row) throw new Error('no inbound row');
    jobs.push({
      family_id: fam.familyId,
      parent_user_id: fam.parentUserId,
      channel_message_id: row.id,
      provider_message_id: providerId,
      received_at: at.toISOString(),
      in_group: false,
    });
  }
  return jobs;
}

async function answeredRows(database: Database, channelMessageId: string) {
  return database
    .select({ id: schema.auditLog.id })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.actionTaken, 'sms_turn_answered'),
        eq(schema.auditLog.targetTable, 'channel_messages'),
        eq(schema.auditLog.targetId, channelMessageId),
      ),
    );
}

describe('a turn that crashed after folding, retried with the flag off', () => {
  it('still answers the folded text inside the anchor’s turn, exactly once', async () => {
    const fam = await seedDirectParent(db.database, 'Crash Then Dark', '+14165550143');
    const [first, second] = await directTexts(db.database, fam, 'chat-burst-crash', [
      'swim thursday at 4',
      'sorry 5',
    ]);
    if (!first || !second) throw new Error('no jobs');
    let lit = true;
    let crashes = 1;
    const coached: ChannelTurn[] = [];
    const transport = new FakeReplyTransport();
    const deps = routerDeps(transport, foldAllReader(), {
      enabled: () => lit,
      coached,
      loadContext: async (database, job) => {
        if (crashes > 0) {
          crashes -= 1;
          throw new Error('the function died after the fold');
        }
        return loadInboundContext(database, job);
      },
    });

    await expect(routeChannelMessage(deps, first)).rejects.toThrow('died after the fold');
    expect(transport.sent).toEqual([]);
    lit = false;
    const retried = await routeChannelMessage(deps, first);
    const own = await routeChannelMessage(deps, second);

    expect(retried.status).toBe('agent_replied');
    expect(own.status).toBe('folded');
    expect(transport.bodies()).toEqual(['Looking within $900 for her.']);
    expect(coached.map((turn) => [turn.body, turn.burstSize])).toEqual([
      ['swim thursday at 4\nsorry 5', 2],
    ]);
    const conversationId = await resolveNoteConversation(
      fam.familyId,
      channelSmsNoteKey(fam.parentUserId),
      db.database,
    );
    if (!conversationId) throw new Error('no thread');
    const userRows = await db.database
      .select({ content: schema.messages.content })
      .from(schema.messages)
      .where(
        and(eq(schema.messages.conversationId, conversationId), eq(schema.messages.role, 'user')),
      );
    expect(userRows.map((row) => row.content)).toEqual(['swim thursday at 4', 'sorry 5']);
    expect(await answeredRows(db.database, first.channel_message_id)).toHaveLength(1);
    expect(await answeredRows(db.database, second.channel_message_id)).toHaveLength(1);
  });
});

describe('a turn whose process died after it put the text in the thread (VIL-821)', () => {
  beforeEach(() => vi.stubEnv('LINQ_MESSAGE_EDIT_ENABLED', 'true'));
  afterEach(() => vi.stubEnv('LINQ_MESSAGE_EDIT_ENABLED', undefined));
  // One for both cases: Linq gives every bubble its own id, and so must the stand-in.
  const transport = new FakeReplyTransport();

  it.each([
    ['one text', ['swim thursday at 4'], '+14165550188'],
    ['two texts read as one', ['swim thursday at 4', 'sorry 5'], '+14165550189'],
  ])(
    'answers %s once on the retry, and the thread holds each once',
    async (name, bodies, phone) => {
      const fam = await seedDirectParent(db.database, `Died ${name}`, phone);
      const [first] = await directTexts(db.database, fam, `chat-died-${bodies.length}`, bodies);
      if (!first) throw new Error('no job');
      const said = transport.sent.length;
      const deps = routerDeps(transport, foldAllReader());

      // The process dies with the model call out: nothing after it ever runs.
      let died = () => {};
      const death = new Promise<void>((resolve) => {
        died = resolve;
      });
      void routeChannelMessage(
        {
          ...deps,
          coach: {
            respond: () => {
              died();
              return new Promise(() => {});
            },
          },
        },
        first,
      );
      await death;
      expect(await threadedTexts(fam)).toEqual(bodies);
      expect(transport.sent).toHaveLength(said);

      const retried = await routeChannelMessage(deps, first);

      expect(retried.status).toBe('agent_replied');
      expect(transport.bodies().slice(said)).toEqual(['Looking within $900 for her.']);
      expect(await threadedTexts(fam)).toEqual(bodies);
      expect(await answeredRows(db.database, first.channel_message_id)).toHaveLength(1);
    },
  );
});

/**
 * Postgres stamps `created_at` to the microsecond in production. pglite's clock ticks in
 * whole milliseconds and every row above is stamped from a JS Date, so none of them has the
 * sub-millisecond digits a production row has — the digits a value read back into a JS Date
 * loses. Restamped to carry them, the way the door's own insert lands in production.
 */
async function stampLikeProduction(channelMessageId: string): Promise<void> {
  await db.client.query(
    "update channel_messages set created_at = date_trunc('milliseconds', created_at) + interval '417 microseconds' where id = $1",
    [channelMessageId],
  );
}

/** With edits on, Hale's reply is threaded under its provider id, and this file shares one
 * database: each transport's ids must be ones no earlier test's sends used. */
class FreshIdTransport extends FakeReplyTransport {
  private readonly prefix = randomUUID();

  override async send(
    input: Parameters<FakeReplyTransport['send']>[0],
  ): ReturnType<FakeReplyTransport['send']> {
    const sent = await super.send(input);
    return { ...sent, providerMessageId: `${this.prefix}-${sent.providerMessageId}` };
  }
}

/** One canary tick's inbound row as the door writes it (inbound-route.ts), queued on the
 * parent's key the way the door enqueues it. */
async function canaryTick(
  household: { familyId: string; parentUserId: string },
  agoMs: number,
): Promise<ChannelMessageReceivedJob> {
  const at = new Date(Date.now() - agoMs);
  const sid = `${CANARY_SID_PREFIX}${at.toISOString()}`;
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: household.familyId,
      parentUserId: household.parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      providerMessageId: sid,
      providerChatId: `${CANARY_CHAT_ID_PREFIX}${sid}`,
      status: 'delivered',
      body: CANARY_BODY,
      inGroup: false,
      sentAt: at,
      handedOffAt: new Date(),
      createdAt: at,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('no canary row');
  await stampLikeProduction(row.id);
  const job: ChannelMessageReceivedJob = {
    family_id: household.familyId,
    parent_user_id: household.parentUserId,
    channel_message_id: row.id,
    provider_message_id: sid,
    received_at: at.toISOString(),
    in_group: false,
  };
  const created = await boss.send(QUEUE, job, {
    id: row.id,
    singletonKey: channelSmsNoteKey(household.parentUserId),
    expireInSeconds: CHANNEL_MESSAGE_RECEIVED_EXPIRE_SECONDS,
  });
  if (!created) throw new Error('pg-boss created no job');
  await db.client.query(
    "update pgboss.job set start_after = now() - interval '1 minute' where id = $1",
    [created],
  );
  return job;
}

/** The parent's 1:1 thread, oldest first: what the coach re-reads on the next turn. */
async function threadedTexts(fam: { familyId: string; parentUserId: string }) {
  const conversationId = await resolveNoteConversation(
    fam.familyId,
    channelSmsNoteKey(fam.parentUserId),
    db.database,
  );
  if (!conversationId) return [];
  const rows = await db.database
    .select({ content: schema.messages.content })
    .from(schema.messages)
    .where(
      and(eq(schema.messages.conversationId, conversationId), eq(schema.messages.role, 'user')),
    )
    .orderBy(asc(schema.messages.createdAt));
  return rows.map((row) => row.content);
}

async function foldRows(familyId: string) {
  return db.database
    .select({ targetId: schema.auditLog.targetId, after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, familyId),
        eq(schema.auditLog.actionTaken, TURN_FOLDED_ACTION),
      ),
    );
}

describe('the inbound canary, as production ran it on 2026-11-12', () => {
  afterEach(() => {
    vi.stubEnv('LINQ_MESSAGE_EDIT_ENABLED', '');
  });

  it('answers the tick after the burst lit: a lone text is never a member of its own burst', async () => {
    // As production runs: the parent's Linq id rides on their thread row.
    vi.stubEnv('LINQ_MESSAGE_EDIT_ENABLED', 'true');
    await seedCanaryHousehold(db.database);
    const household = await canaryChannel(db.database);
    if (!household) throw new Error('no canary household');
    let lit = false;
    const reader = foldAllReader();
    const transport = new FreshIdTransport();
    const deps = routerDeps(transport, reader, {
      enabled: () => lit,
      handlers: [inboundCanaryHandler()],
    });
    const routed: Array<{ id: string; status: RouterStatus; handler: string | null }> = [];
    const drain = () =>
      drainHotQueues(
        drainDeps(async (job) => {
          const result = await routeChannelMessage(deps, job as ChannelMessageReceivedJob);
          routed.push({
            id: (job as ChannelMessageReceivedJob).channel_message_id,
            status: result.status,
            handler: result.handler,
          });
        }),
      );

    // 13:09, before INBOUND_BURST_ENABLED was lit.
    const earlier = await canaryTick(household, 10 * 60_000 + 6_000);
    expect(await drain()).toMatchObject({ processed: 1, failed: 0 });
    // 13:19, the next tick, with it lit.
    lit = true;
    const next = await canaryTick(household, 6_000);
    expect(await drain()).toMatchObject({ processed: 1, failed: 0 });

    expect(routed).toEqual([
      { id: earlier.channel_message_id, status: 'handled', handler: 'inbound_canary' },
      { id: next.channel_message_id, status: 'handled', handler: 'inbound_canary' },
    ]);
    expect(reader.calls).toEqual([]);
    expect(await foldRows(household.familyId)).toEqual([]);
    expect(await threadedTexts(household)).toEqual([CANARY_BODY, CANARY_BODY]);
    // The far-side artifact the cron's next tick reads (canary/run.ts).
    const answered = await db.database
      .select({ targetId: schema.auditLog.targetId })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.familyId, household.familyId),
          eq(schema.auditLog.actionTaken, CANARY_ANSWERED_ACTION),
        ),
      );
    expect(answered.map((row) => row.targetId).sort()).toEqual(
      [earlier.channel_message_id, next.channel_message_id].sort(),
    );
    expect(transport.sent).toEqual([]);
  });
});

describe('a lone 1:1 text with the burst lit', () => {
  afterEach(() => {
    vi.stubEnv('LINQ_MESSAGE_EDIT_ENABLED', '');
  });

  it.each([
    ['threaded by its Linq id (iMessage, as production runs)', 'true', '+14165550146'],
    ['threaded without an id', 'false', '+14165550147'],
  ])('%s: answered once, its words read once', async (_label, edit, phone) => {
    vi.stubEnv('LINQ_MESSAGE_EDIT_ENABLED', edit);
    const fam = await seedDirectParent(db.database, `Lone ${phone}`, phone);
    const [job] = await directTexts(db.database, fam, `chat-lone-${phone}`, [
      'is swim on tomorrow?',
    ]);
    if (!job) throw new Error('no job');
    await stampLikeProduction(job.channel_message_id);
    const reader = foldAllReader();
    const coached: ChannelTurn[] = [];
    const transport = new FreshIdTransport();

    const result = await routeChannelMessage(routerDeps(transport, reader, { coached }), job);

    expect(result.status).toBe('agent_replied');
    expect(reader.calls).toEqual([]);
    expect(coached.map((turn) => turn.body)).toEqual(['is swim on tomorrow?']);
    expect(transport.bodies()).toHaveLength(1);
    expect(await threadedTexts(fam)).toEqual(['is swim on tomorrow?']);
    expect(await foldRows(fam.familyId)).toEqual([]);
    expect(
      await auditTurnLedger(db.database).stageOf({
        familyId: fam.familyId,
        channelMessageId: job.channel_message_id,
      }),
    ).toBe('answered');
  });
});

describe('a text a turn already routed is never folded into an older text’s retry', () => {
  afterEach(() => {
    vi.stubEnv('LINQ_MESSAGE_EDIT_ENABLED', '');
  });

  const DAY = 'she napped well today';

  it.each([
    ['a handler that answers for itself (the evening check-in)', 'evening', '+14165550148'],
    ['the coach, which claims its answer (the control)', 'coach', '+14165550149'],
  ])('routed by %s', async (_label, by, phone) => {
    vi.stubEnv('LINQ_MESSAGE_EDIT_ENABLED', 'true');
    const fam = await seedDirectParent(db.database, `Routed ${by}`, phone);
    const chat = `chat-routed-${by}`;
    const [ask] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: fam.familyId,
        parentUserId: fam.parentUserId,
        channel: 'imessage',
        direction: 'out',
        category: 'nudge',
        status: 'sent',
        providerChatId: chat,
      })
      .returning({ id: schema.channelMessages.id });
    if (!ask) throw new Error('no ask');
    const evening: OpenQuestion = {
      id: ask.id,
      kind: 'evening_check_in',
      description: 'How the day went at home',
      subject: 'how today went',
      answerable: { yes: false, no: false },
      askedAt: new Date(Date.now() - 60 * 60_000),
      solicited: false,
    };
    // The evening reader is a model call; what it reads is the evals' job. Here: the day
    // note is about the day, the swim question is a request.
    const eveningReader: EveningRequestReader = {
      read: async ({ text }) => ({ asks: text !== DAY }),
    };
    let crashes = 1;
    const coached: ChannelTurn[] = [];
    const transport = new FreshIdTransport();
    const deps = routerDeps(transport, foldAllReader(), {
      coached,
      handlers: [eveningCheckInHandler(eveningReader)],
      questions: { open: async () => (by === 'evening' ? [evening] : []) },
      loadContext: async (database, job) => {
        if (crashes > 0) {
          crashes -= 1;
          throw new Error('the function died before the thread');
        }
        return loadInboundContext(database, job);
      },
    });

    const [older] = await directTexts(db.database, fam, chat, ['is swim on tomorrow?']);
    if (!older) throw new Error('no older text');
    await expect(routeChannelMessage(deps, older)).rejects.toThrow('died before the thread');
    // The older job now waits out its retry backoff, which frees the parent's key: the
    // newer text's own job takes it (singleton-fetch.ts holds a key only while ACTIVE).
    const [newer] = await directTexts(db.database, fam, chat, [DAY]);
    if (!newer) throw new Error('no newer text');
    const own = await routeChannelMessage(deps, newer);
    const retried = await routeChannelMessage(deps, older);

    expect(own).toMatchObject(
      by === 'evening'
        ? { status: 'handled', handler: 'evening_check_in' }
        : { status: 'agent_replied' },
    );
    expect(retried.status).toBe('agent_replied');
    expect(coached.at(-1)?.body).toBe('is swim on tomorrow?');
    expect(transport.bodies()).toHaveLength(by === 'evening' ? 1 : 2);
    expect(await foldRows(fam.familyId)).toEqual([]);
    expect(await threadedTexts(fam)).toEqual([DAY, 'is swim on tomorrow?']);
    expect(
      await auditTurnLedger(db.database).stageOf({
        familyId: fam.familyId,
        channelMessageId: newer.channel_message_id,
      }),
    ).toBe(by === 'evening' ? 'fresh' : 'answered');
  });
});

describe('a folded text reads as answered to the unanswered sweep, the ops-daily post and the #ops page', () => {
  let own: TestDb;

  beforeAll(async () => {
    own = await createTestDb();
  }, 120_000);

  afterAll(async () => {
    await own.close();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    resetPosthogClientsForTests();
  });

  it('counts both texts of a burst answered, and still flags a text nobody answered', async () => {
    const fam = await seedDirectParent(own.database, 'Burst Answered', '+14165550144');
    const [first, second] = await directTexts(own.database, fam, 'chat-burst-sweep', [
      '$600 budget for a fall program',
      '$900',
    ]);
    if (!first || !second) throw new Error('no jobs');
    // Positive control: a text in another family that nothing answered.
    const quiet = await seedDirectParent(own.database, 'Never Answered', '+14165550145');
    const [unanswered] = await directTexts(own.database, quiet, 'chat-quiet', ['is swim on?']);
    if (!unanswered) throw new Error('no control');
    const transport = new FakeReplyTransport();
    const deps = routerDeps(transport, foldAllReader(), { database: own.database });

    expect((await routeChannelMessage(deps, first)).status).toBe('agent_replied');
    expect((await routeChannelMessage(deps, second)).status).toBe('folded');
    expect(transport.bodies()).toHaveLength(1);

    vi.stubEnv('POSTHOG_ERROR_TRACKING_ENABLED', 'true');
    vi.stubEnv('POSTHOG_ID_SALT', 'test-salt');
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_product_test');
    vi.stubEnv('POSTHOG_HOST', 'https://ph.example.com');
    resetPosthogClientsForTests();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
    const sweep = await sweepUnansweredMessages(own.database, new Date(Date.now() + 60 * 60_000));
    const flagged = await own.database
      .select({ identifier: schema.rateLimits.identifier })
      .from(schema.rateLimits)
      .where(eq(schema.rateLimits.route, UNANSWERED_ROUTE));
    expect(sweep.emitted).toBe(1);
    expect(flagged.map((row) => row.identifier)).toEqual([unanswered.channel_message_id]);

    const report = await aggregateOpsDaily(own.database, new Date(Date.now() + 2 * 60 * 60_000));
    expect(report.replies.inbound).toBe(3);
    expect(report.replies.answered).toBe(2);
    expect(report.replies.gaps).toBe(1);

    // The page reads what the real router wrote: the burst is finished, the quiet text is not.
    const posted: string[] = [];
    const later = new Date(Date.now() + 60 * 60_000);
    const post = async (text: string) => {
      posted.push(text);
      return 'sent' as const;
    };
    const page = await pageUnansweredParentTexts(
      own.database,
      failurePageOpsPager(() => own.database, { post, now: later }),
      later,
    );
    expect(page).toEqual({ unanswered: 1, page: 'paged' });
    expect(posted).toEqual(['Hale: ops page. site parent_text_unanswered. count 1.']);
  });
});
