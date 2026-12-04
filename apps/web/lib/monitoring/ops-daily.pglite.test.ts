import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CANARY_PHONE_E164 } from '~/lib/channel/canary/config';
import { SYNTHETIC_PROBE_PREFIX } from '~/lib/channels/phone';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { METRICS_EXCLUDED_FAMILIES_ENV } from '~/lib/loop/metrics-scope';
import { DEAD_LETTER_PAGE_ROUTE, FIRST_HELLO_PAGE_ROUTE } from '~/lib/monitoring/failure-page';
import type { OpsPageOutcome } from '~/lib/monitoring/ops-slack';
import { PROVIDER_INCIDENT_ROUTE } from '~/lib/monitoring/provider-health';
import { REGISTRATION_VERIFY_ROUTE } from '~/lib/registration/verify-sweep';
import { REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV } from '~/lib/signup/browser-use/flag';
import { type SeededFamily, type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import {
  OPS_DAILY_ROUTE,
  type OpsDailyReport,
  aggregateOpsDaily,
  composeOpsDailyPost,
  runOpsDaily,
} from './ops-daily';
import { setOpsErrorReaderForTests } from './ops-errors';

/**
 * The daily #ops post over the real tables (VIL-409). Every family is invented, its
 * parent lives on an explicit non-default timezone, and no founder channel is seeded,
 * so the excluded count is exact.
 */

const KEY = Buffer.alloc(32, 9).toString('base64');
// The run fires at 13:14 UTC. The window is the 24h ending on the floored hour.
const NOW = new Date('2026-03-03T13:14:00Z');
const WINDOW_START = new Date('2026-03-02T13:00:00Z');
const mins = (m: number) => new Date(WINDOW_START.getTime() + m * 60_000);
const secsAfter = (d: Date, s: number) => new Date(d.getTime() + s * 1000);

let db: TestDb;
let real: SeededFamily;
let probe: SeededFamily;
let listed: SeededFamily;
let report: OpsDailyReport;

async function seedFamilyWithPhone(name: string, phone: string): Promise<SeededFamily> {
  const family = await seedFamily(db.database, name);
  await db.database
    .update(schema.users)
    .set({ timezone: 'Pacific/Auckland' })
    .where(eq(schema.users.id, family.parentUserId));
  await db.database.insert(schema.parentChannels).values({
    userId: family.parentUserId,
    familyId: family.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date('2026-01-01T00:00:00Z'),
  });
  return family;
}

async function inbound(
  family: SeededFamily,
  at: Date,
  providerChatId: string | null = null,
): Promise<string> {
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      channel: 'sms',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      body: 'hello',
      providerChatId,
      sentAt: at,
      createdAt: at,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('inbound insert returned no row');
  return row.id;
}

async function outbound(
  family: SeededFamily,
  at: Date,
  fields: {
    status: 'sent' | 'failed' | 'suppressed_quiet_hours';
    templateKey?: string;
    errorCode?: string;
  },
): Promise<void> {
  await db.database.insert(schema.channelMessages).values({
    familyId: family.familyId,
    parentUserId: family.parentUserId,
    channel: 'sms',
    direction: 'out',
    category: 'reply',
    status: fields.status,
    templateKey: fields.templateKey ?? null,
    errorCode: fields.errorCode ?? null,
    sentAt: at,
    createdAt: at,
  });
}

async function ledger(
  family: SeededFamily,
  action: string,
  messageId: string,
  at: Date,
  after: Record<string, string> | null = null,
): Promise<void> {
  await db.database.insert(schema.auditLog).values({
    familyId: family.familyId,
    actor: family.parentUserId,
    actionTaken: action,
    targetTable: 'channel_messages',
    targetId: messageId,
    after,
    occurredAt: at,
  });
}

async function run(
  family: SeededFamily,
  at: Date,
  fields: {
    promptCacheHit: boolean | null;
    cacheReadTokens?: number;
    promptTokens?: number;
    costUsd: string;
    latencyMs?: number;
    agentName?: 'coach-channel-sms' | 'reply-copy';
  },
): Promise<void> {
  await db.database.insert(schema.agentRuns).values({
    familyId: family.familyId,
    agentName: fields.agentName ?? 'coach-channel-sms',
    modelUsed: 'test-model',
    promptTokens: fields.promptTokens ?? 100,
    completionTokens: 10,
    costUsd: fields.costUsd,
    latencyMs: fields.latencyMs ?? 1000,
    promptCacheHit: fields.promptCacheHit,
    cacheReadTokens: fields.cacheReadTokens ?? null,
    startedAt: at,
    completedAt: at,
    status: 'completed',
  });
}

beforeAll(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv('LINQ_API_KEY', '');
  vi.stubEnv('PREVIEW_CAPTURE_TRANSPORT', '');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubEnv('FOUNDER_ALERT_EMAIL', '');
  vi.stubEnv('WELCOME_BCC', '');
  db = await createTestDb();

  real = await seedFamilyWithPhone('Larkspur Household', '+15555550111');
  probe = await seedFamilyWithPhone('Probe Household', `${SYNTHETIC_PROBE_PREFIX}0177`);
  listed = await seedFamilyWithPhone('QA Household', '+15555550122');
  vi.stubEnv(METRICS_EXCLUDED_FAMILIES_ENV, listed.familyId);

  // Twenty 1:1 inbounds, each answered by the turn ledger 1..20 seconds later.
  for (let i = 0; i < 20; i += 1) {
    const at = mins(60 + i);
    const id = await inbound(real, at);
    await ledger(real, 'sms_turn_answered', id, secsAfter(at, i + 1));
  }

  // The wrong-pairing guard: an inbound followed only by category-`reply` out-rows that
  // are not answers, and no ledger row. It is a gap, not a fast answer.
  const unanswered = await inbound(real, mins(200));
  for (const templateKey of [
    'followup:activity',
    'linq:upgrade_ask',
    'linq:poll',
    'connector:connected',
  ]) {
    await outbound(real, mins(201), { status: 'sent', templateKey });
  }
  await ledger(real, 'sms_turn_unanswered', unanswered, mins(202), { reason: 'turn_timeout' });
  await ledger(real, 'sms_turn_unanswered', unanswered, mins(203), { reason: 'gate_timeout' });
  await ledger(real, 'sms_turn_unanswered', unanswered, mins(204), { reason: 'gate_timeout' });

  // A dead-lettered in-window inbound for the real family, and one for an excluded one.
  await db.database.insert(schema.rateLimits).values({
    identifier: `${real.familyId}:${unanswered}`,
    route: DEAD_LETTER_PAGE_ROUTE,
    windowStart: new Date(0),
    count: 0,
  });
  const listedInbound = await inbound(listed, mins(300));
  await db.database.insert(schema.rateLimits).values({
    identifier: `${listed.familyId}:${listedInbound}`,
    route: DEAD_LETTER_PAGE_ROUTE,
    windowStart: new Date(0),
    count: 1,
  });

  // A group inbound Hale stayed quiet on.
  await db.database.insert(schema.linqGroupMembers).values({
    familyId: real.familyId,
    chatId: 'group-chat-fixture',
    userId: real.parentUserId,
    phoneE164Encrypted: encryptString('+15555550111'),
    phoneE164Hash: phoneBlindIndex('+15555550111'),
    role: 'parent',
  });
  await inbound(real, mins(400), 'group-chat-fixture');

  // The probe answers slowly; counting it would wreck p95.
  for (let i = 0; i < 2; i += 1) {
    const at = mins(500 + i);
    const id = await inbound(probe, at);
    await ledger(probe, 'sms_turn_answered', id, secsAfter(at, 999));
  }

  // Sends: one real failure, one held; an excluded family's failure is not counted.
  await outbound(real, mins(600), { status: 'failed', errorCode: 'carrier_rejected' });
  await outbound(real, mins(601), { status: 'suppressed_quiet_hours' });
  await outbound(listed, mins(602), { status: 'failed', errorCode: 'listed_only_code' });
  await outbound(probe, mins(603), { status: 'failed', errorCode: 'probe_only_code' });

  // Turn failures and deferrals.
  await ledger(real, 'sms_turn_failed', unanswered, mins(700), {
    lane: 'coach',
    reason: 'apology_sent',
  });
  await ledger(listed, 'sms_turn_failed', listedInbound, mins(701), {
    lane: 'coach',
    reason: 'notice_unsent',
  });
  await ledger(real, 'sms_turn_deferred', unanswered, mins(702), { providerFailure: 'billing' });
  await ledger(real, 'sms_turn_deferred', unanswered, mins(703));

  // A first hello that failed for an intake session opened in the window.
  const [session] = await db.database
    .insert(schema.smsIntakeSessions)
    .values({
      phoneHash: phoneBlindIndex('+15555550133'),
      phoneEncrypted: encryptString('+15555550133'),
      state: 'awaiting_place',
      dataEncrypted: encryptString('{}'),
      createdAt: mins(800),
    })
    .returning({ id: schema.smsIntakeSessions.id });
  if (!session) throw new Error('intake session insert returned no row');
  await db.database.insert(schema.rateLimits).values({
    identifier: `${session.id}:send_failed`,
    route: FIRST_HELLO_PAGE_ROUTE,
    windowStart: new Date(0),
    count: 1,
  });

  // agent_runs for the texted coach: 3 hits, 1 miss, 2 unmeasured. Two rows carry
  // cache tokens (read 300 / prompt 100 each); the rest are NULL.
  const hits: Array<boolean | null> = [true, true, true, false, null, null];
  for (const [i, hit] of hits.entries()) {
    await run(real, mins(900 + i), {
      promptCacheHit: hit,
      ...(i < 2 ? { cacheReadTokens: 300, promptTokens: 100 } : {}),
      costUsd: '0.100000',
      latencyMs: (i + 1) * 1000,
    });
  }
  await run(probe, mins(910), { promptCacheHit: true, costUsd: '9.000000' });

  // Outside the window: neither counted nor an active family.
  const stale = await inbound(real, new Date(WINDOW_START.getTime() - 60 * 60_000));
  await ledger(real, 'sms_turn_answered', stale, new Date(WINDOW_START.getTime() - 59 * 60_000));

  report = await aggregateOpsDaily(db.database, NOW);
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await db.close();
});

describe('aggregateOpsDaily', () => {
  it('reports the 24h ending on the floored hour', () => {
    expect(report.window).toEqual({ start: WINDOW_START, end: new Date('2026-03-03T13:00:00Z') });
  });

  it('counts the real family and excludes the probe and the env-listed household', () => {
    expect(report.families).toEqual({ real: 1, excluded: 2 });
  });

  it('pairs inbounds with the turn ledger, never with category-reply out-rows', () => {
    expect(report.replies).toEqual({
      inbound: 21,
      answered: 20,
      p50Seconds: 10,
      p95Seconds: 19,
      maxSeconds: 20,
      gaps: 1,
      pending: 0,
      groupInbound: 1,
      groupAnswered: 0,
    });
  });

  it('tallies the unanswered steps by reason', () => {
    expect(report.unanswered).toEqual([
      { reason: 'gate_timeout', count: 2 },
      { reason: 'turn_timeout', count: 1 },
    ]);
  });

  it('counts only real families’ sends, holds and failure codes', () => {
    expect(report.sends).toEqual({
      attempted: 5,
      failed: 1,
      codes: [{ code: 'carrier_rejected', count: 1 }],
    });
    expect(report.held).toEqual([{ reason: 'suppressed_quiet_hours', count: 1 }]);
  });

  it('counts failed, deferred and dead-lettered turns for real families only', () => {
    expect(report.turns).toEqual({
      failed: [{ reason: 'apology_sent', count: 1 }],
      deferred: 2,
      providerDeferred: { billing: 1, auth: 0 },
      deadLettered: 1,
      firstHelloFailures: 1,
    });
  });

  it('reads cache hits and the token rate over measured rows only', () => {
    expect(report.cache).toEqual([
      {
        agentName: 'coach-channel-sms',
        runs: 4,
        hitRuns: 3,
        tokenRate: 0.75,
        tokenRuns: 2,
        latencyP95Ms: 6000,
      },
    ]);
  });

  it('sums the real family’s recorded spend and leaves the probe’s out', () => {
    expect(report.spend.families).toBe(1);
    expect(report.spend.totalUsd).toBeCloseTo(0.6, 6);
  });

  it('reads an empty founder ledger as empty, and the database chat-id count', () => {
    expect(report.w4).toEqual({ retained: 0, families: 0 });
    expect(report.promises).toEqual({ open: 0, overdue: 0, overdueFamilies: 0 });
    expect(report.medical).toEqual({ answered: 0, fallbacks: 0 });
    expect(report.reverify).toEqual({ ran: false, outcomes: null });
    // The first-hello session opened inside the trailing 7 days and belongs to no family.
    expect(report.intake).toEqual({
      started: 1,
      provisioned: 0,
      medianSeconds: null,
      derivedFamilies: 0,
      notDerivableFamilies: 0,
    });
    expect(report.linqChatIds).toEqual({ total: 1, source: 'db' });
    expect(report.googleUsers).toBe(0);
    const text = composeOpsDailyPost(report);
    expect(text).toContain('W4: no cohort has finished week 4');
    expect(text).toContain('Promises: ledger empty');
    expect(text).toContain('Medical (7d): no medical answers');
    expect(text).toContain('Re-verify (7d): did not run');
    expect(text).toContain('Linq chat IDs (DB fallback): 1 of 200');
    expect(text).toContain('Google connections: 0 active users');
    expect(text).toContain('Inbound queue: unreadable');
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
  });

  it('uses the Linq count, and labels the database count when Linq does not answer', async () => {
    const countDb = vi.fn(async () => 21);
    const linq = await aggregateOpsDaily(db.database, NOW, {
      countApi: async () => ({
        status: 'ok',
        count: {
          total: 28,
          direct: 22,
          groups: 6,
          byService: { iMessage: 28, SMS: 0, RCS: 0, other: 0 },
          pages: 1,
        },
      }),
      countDb,
    });
    expect(linq.linqChatIds).toEqual({ total: 28, source: 'linq' });
    expect(countDb).not.toHaveBeenCalled();
    expect(composeOpsDailyPost(linq)).toContain('Linq chat IDs (Linq count): 28 of 200');

    const fallback = await aggregateOpsDaily(db.database, NOW, {
      countApi: async () => ({ status: 'unreachable', reason: 'timeout' }),
    });
    expect(fallback.linqChatIds).toEqual({ total: 1, source: 'db' });
    expect(composeOpsDailyPost(fallback)).toContain('Linq chat IDs (DB fallback): 1 of 200');
  });
});

describe('aggregateOpsDaily — spend across families', () => {
  it('reports median, p95 and max over per-family totals', async () => {
    const day = new Date('2026-04-10T13:14:00Z');
    const inWindow = new Date('2026-04-10T05:00:00Z');
    const costs = ['0.100000', '0.500000', '1.400000'];
    for (const [i, cost] of costs.entries()) {
      const family = await seedFamilyWithPhone(`Spend Household ${i}`, `+1555555014${i}`);
      await run(family, inWindow, { promptCacheHit: null, costUsd: cost, agentName: 'reply-copy' });
    }
    const spend = (await aggregateOpsDaily(db.database, day)).spend;
    expect(spend.families).toBe(3);
    expect(spend.totalUsd).toBeCloseTo(2.0, 6);
    expect(spend.medianUsd).toBeCloseTo(0.5, 6);
    expect(spend.p95Usd).toBeCloseTo(1.4, 6);
    expect(spend.maxUsd).toBeCloseTo(1.4, 6);
  });
});

describe('aggregateOpsDaily — the loop week (retired weekly emails)', () => {
  it('counts plans, incidents, unmet intents and papercuts over the trailing 7 days', async () => {
    const day = new Date('2026-06-20T13:14:00Z');
    const inWeek = new Date('2026-06-17T10:00:00Z');
    const beforeWeek = new Date('2026-06-10T10:00:00Z');
    const family = await seedFamilyWithPhone('Loop Week Household', '+15555550177');

    await db.database.insert(schema.weekPlans).values([
      { familyId: family.familyId, weekStart: '2026-06-15', composedAt: inWeek },
      { familyId: family.familyId, weekStart: '2026-06-08', composedAt: beforeWeek },
    ]);
    await db.database.insert(schema.rateLimits).values({
      identifier: 'provider_health:billing',
      route: PROVIDER_INCIDENT_ROUTE,
      windowStart: inWeek,
      count: 1,
    });
    const base = {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      channel: 'sms' as const,
      sentAt: inWeek,
      createdAt: inWeek,
    };
    const [unmet] = await db.database
      .insert(schema.channelMessages)
      .values([
        {
          ...base,
          direction: 'in' as const,
          category: 'reply' as const,
          status: 'delivered' as const,
          unmetLane: 'off_domain_general' as const,
          unmetCategory: 'weather' as const,
        },
        {
          ...base,
          direction: 'in' as const,
          category: 'reply' as const,
          status: 'delivered' as const,
          unmetLane: 'off_domain_general' as const,
          unmetCategory: 'weather' as const,
        },
        {
          ...base,
          direction: 'out' as const,
          category: 'reply' as const,
          status: 'sent' as const,
          medicalReplySource: 'fixed' as const,
        },
        {
          ...base,
          direction: 'out' as const,
          category: 'reply' as const,
          status: 'sent' as const,
          replySource: 'model_failed' as const,
        },
      ])
      .returning({ id: schema.channelMessages.id });
    await db.database.insert(schema.agentRuns).values({
      familyId: family.familyId,
      agentName: 'reminder-voice',
      modelUsed: 'test-model',
      promptTokens: 1,
      completionTokens: 1,
      costUsd: '0.000000',
      latencyMs: 1,
      startedAt: inWeek,
      completedAt: inWeek,
      status: 'failed',
    });
    await ledger(family, 'sms_turn_failed', unmet?.id ?? 'missing', inWeek, {
      reason: 'apology_sent',
    });

    const report = await aggregateOpsDaily(db.database, day);

    expect(report.week).toEqual({
      plansComposed: 1,
      providerIncidents: [{ reason: 'billing', count: 1 }],
      unmetIntents: [{ reason: 'off_domain_general_weather', count: 2 }],
      papercuts: {
        unmet_intent: 2,
        medical_fallback: 1,
        reply_fallback: 1,
        voice_failure: 1,
        turn_failure: 1,
      },
    });
    const text = composeOpsDailyPost(report);
    expect(text).toContain('Loop (7d): week plans composed 1 | provider incidents: billing 1');
    expect(text).toContain('Unmet intents (7d): off_domain_general_weather 2');
    expect(text).toContain(
      'Papercuts (7d): unmet 2 | medical fallback 1 | reply fallback 1 | voice fallback 1 | turn failures 1',
    );
  });
});

describe('runOpsDaily', () => {
  const claimRows = async (identifier: string) =>
    db.database
      .select({ count: schema.rateLimits.count })
      .from(schema.rateLimits)
      .where(
        and(
          eq(schema.rateLimits.route, OPS_DAILY_ROUTE),
          eq(schema.rateLimits.identifier, identifier),
        ),
      );

  beforeEach(async () => {
    await db.database.delete(schema.rateLimits).where(eq(schema.rateLimits.route, OPS_DAILY_ROUTE));
  });

  it('posts once a day; a second run the same day is already_posted', async () => {
    const post = vi.fn(async (_text: string): Promise<OpsPageOutcome> => 'sent');
    expect(await runOpsDaily(db.database, { post, now: NOW })).toBe('posted');
    expect(await runOpsDaily(db.database, { post, now: new Date('2026-03-03T15:00:00Z') })).toBe(
      'already_posted',
    );
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[0]).toContain('real families 1 | excluded 2');
    expect(await claimRows('2026-03-03')).toEqual([{ count: 1 }]);
  });

  for (const outcome of ['failed', 'skipped_not_configured'] as const) {
    it(`releases the claim when the post is ${outcome}, so the next run posts`, async () => {
      const refused = vi.fn(async (_text: string): Promise<OpsPageOutcome> => outcome);
      expect(await runOpsDaily(db.database, { post: refused, now: NOW })).toBe(outcome);
      expect(await claimRows('2026-03-03')).toEqual([]);

      const accepted = vi.fn(async (_text: string): Promise<OpsPageOutcome> => 'sent');
      expect(await runOpsDaily(db.database, { post: accepted, now: NOW })).toBe('posted');
      expect(accepted).toHaveBeenCalledTimes(1);
    });
  }

  it('re-claims an in-progress claim older than two minutes and posts', async () => {
    const crashedAt = Math.floor((NOW.getTime() - 3 * 60_000) / 1000);
    await db.database.insert(schema.rateLimits).values({
      identifier: '2026-03-03',
      route: OPS_DAILY_ROUTE,
      windowStart: new Date(0),
      count: crashedAt,
    });
    const post = vi.fn(async (_text: string): Promise<OpsPageOutcome> => 'sent');
    expect(await runOpsDaily(db.database, { post, now: NOW })).toBe('posted');
    expect(post).toHaveBeenCalledTimes(1);
    expect(await claimRows('2026-03-03')).toEqual([{ count: 1 }]);
  });

  it('leaves an in-progress claim younger than two minutes alone', async () => {
    const startedAt = Math.floor((NOW.getTime() - 30_000) / 1000);
    await db.database.insert(schema.rateLimits).values({
      identifier: '2026-03-03',
      route: OPS_DAILY_ROUTE,
      windowStart: new Date(0),
      count: startedAt,
    });
    const post = vi.fn(async (_text: string): Promise<OpsPageOutcome> => 'sent');
    expect(await runOpsDaily(db.database, { post, now: NOW })).toBe('already_posted');
    expect(post).not.toHaveBeenCalled();
  });

  it('still posts on a day with no families', async () => {
    const post = vi.fn(async (_text: string): Promise<OpsPageOutcome> => 'sent');
    expect(await runOpsDaily(db.database, { post, now: new Date('2025-01-01T13:14:00Z') })).toBe(
      'posted',
    );
    expect(post.mock.calls[0]?.[0]).toContain('real families 0 | excluded 0');
  });
});

describe('aggregateOpsDaily — the founder counts', () => {
  // Trailing 7 days ending 2026-06-15 13:00 UTC. Provisioning six weeks earlier puts
  // week 4 fully inside the past, and a reply on 2026-06-03 sits in that week.
  const AS_OF = new Date('2026-06-15T13:14:00Z');
  const PROVISIONED = new Date('2026-05-04T13:00:00Z');
  const IN_WEEK_4 = new Date('2026-06-03T12:00:00Z');
  const IN_TRAILING_WEEK = new Date('2026-06-10T15:00:00Z');
  const FAMILY_CREATED = new Date('2026-06-10T12:00:00Z');

  async function backdate(family: SeededFamily, createdAt: Date): Promise<void> {
    await db.database
      .update(schema.families)
      .set({ createdAt })
      .where(eq(schema.families.id, family.familyId));
  }

  async function medical(
    family: SeededFamily,
    source: 'fixed' | 'web_grounded',
    at: Date,
  ): Promise<void> {
    await db.database.insert(schema.channelMessages).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'reply',
      status: 'sent',
      medicalReplySource: source,
      createdAt: at,
    });
  }

  async function promise(
    family: SeededFamily,
    kind: 'first_find' | 'registration_plan',
    dueAt: Date,
  ): Promise<void> {
    await db.database.insert(schema.agentCommitments).values({
      familyId: family.familyId,
      commitmentKind: kind,
      createdFrom: 'ops-daily-fixture',
      summary: 'a short promise',
      dueAt,
    });
  }

  async function intakeSession(phone: string, at: Date, familyId: string | null): Promise<void> {
    await db.database.insert(schema.smsIntakeSessions).values({
      phoneHash: phoneBlindIndex(phone),
      phoneEncrypted: encryptString(phone),
      state: 'complete',
      dataEncrypted: encryptString('{}'),
      createdAt: at,
      familyId,
    });
  }

  async function intakeLeg(
    family: SeededFamily,
    direction: 'in' | 'out',
    sentAt: Date,
  ): Promise<void> {
    await db.database.insert(schema.channelMessages).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      channel: 'sms',
      direction,
      category: 'intake',
      status: direction === 'in' ? 'delivered' : 'sent',
      sentAt,
      createdAt: sentAt,
    });
  }

  /** First text at provisioning, radar reply `latencySeconds` later. */
  async function derivableIntake(
    family: SeededFamily,
    phone: string,
    latencySeconds: number,
  ): Promise<void> {
    await intakeLeg(family, 'in', FAMILY_CREATED);
    await intakeLeg(family, 'out', new Date(FAMILY_CREATED.getTime() + latencySeconds * 1000));
    await intakeSession(phone, FAMILY_CREATED, family.familyId);
  }

  it('counts the real family and drops the env-listed household, on both sides', async () => {
    const kept = await seedFamilyWithPhone('Kept Household', '+15555550188');
    await backdate(kept, PROVISIONED);
    await backdate(listed, PROVISIONED);
    await inbound(kept, IN_WEEK_4, 'ops-daily-real-chat');
    await inbound(listed, IN_WEEK_4, 'canary-ops-daily');
    await medical(kept, 'web_grounded', IN_TRAILING_WEEK);
    await medical(kept, 'fixed', IN_TRAILING_WEEK);
    await medical(listed, 'fixed', IN_TRAILING_WEEK);
    await promise(kept, 'first_find', new Date('2026-06-01T00:00:00Z'));
    await promise(kept, 'registration_plan', new Date('2026-06-20T00:00:00Z'));
    await promise(listed, 'first_find', new Date('2026-06-01T00:00:00Z'));

    const fast = await seedFamilyWithPhone('Fast Household', '+15555550189');
    const slowA = await seedFamilyWithPhone('Slow Household A', '+15555550190');
    const slowB = await seedFamilyWithPhone('Slow Household B', '+15555550191');
    await backdate(fast, FAMILY_CREATED);
    await backdate(slowA, FAMILY_CREATED);
    await backdate(slowB, FAMILY_CREATED);
    await derivableIntake(fast, '+15555550201', 40);
    await derivableIntake(slowA, '+15555550202', 10);
    await derivableIntake(slowB, '+15555550203', 10);
    await intakeSession('+15555550192', IN_TRAILING_WEEK, null);

    await db.database.insert(schema.rateLimits).values({
      identifier: 'weekly-sweep',
      route: REGISTRATION_VERIFY_ROUTE,
      windowStart: new Date('2026-06-08T00:00:00Z'),
      count: 1,
    });
    await db.database.insert(schema.registrationVerifyRuns).values({
      weekStart: new Date('2026-06-08T00:00:00Z'),
      checked: 4,
      confirmed: 3,
      discrepancies: 1,
      unverified: 0,
    });

    vi.stubEnv(
      METRICS_EXCLUDED_FAMILIES_ENV,
      [listed.familyId, slowA.familyId, slowB.familyId].join(','),
    );
    const excluded = await aggregateOpsDaily(db.database, AS_OF);
    expect(excluded.w4).toEqual({ retained: 1, families: 1 });
    expect(excluded.intake).toEqual({
      started: 2,
      provisioned: 1,
      medianSeconds: 40,
      derivedFamilies: 1,
      notDerivableFamilies: 0,
    });
    expect(excluded.promises).toEqual({ open: 2, overdue: 1, overdueFamilies: 1 });
    expect(excluded.medical).toEqual({ answered: 2, fallbacks: 1 });
    expect(excluded.reverify).toEqual({
      ran: true,
      outcomes: { checked: 4, confirmed: 3, discrepancies: 1, unverified: 0 },
    });
    expect(excluded.linqChatIds).toEqual({ total: 2, source: 'db' });

    const text = composeOpsDailyPost(excluded);
    expect(text).toContain('W4: 1 of 1 texted back in week 4 (pooled)');
    expect(text).toContain(
      'Intake (7d): 2 started | 1 provisioned | median first answer 40s (1 families)',
    );
    expect(text).toContain('Promises: 2 open | 1 overdue (1 family)');
    expect(text).toContain('Medical (7d): 1 of 2 answers used the fixed 811/911 line');
    expect(text).toContain(
      'Re-verify (7d): ran | checked 4 | confirmed 3 | discrepancies 1 | unverified 0',
    );
    expect(text).toContain('Linq chat IDs (DB fallback): 2 of 200');

    // The poisoned control: the same rows, with the env empty, count the QA households.
    vi.stubEnv(METRICS_EXCLUDED_FAMILIES_ENV, '');
    const counted = await aggregateOpsDaily(db.database, AS_OF);
    expect(counted.w4).toEqual({ retained: 2, families: 2 });
    expect(counted.intake.started).toBe(4);
    expect(counted.intake.provisioned).toBe(3);
    expect(counted.intake.medianSeconds).toBe(10);
    expect(counted.intake.derivedFamilies).toBe(3);
    expect(counted.promises).toEqual({ open: 3, overdue: 2, overdueFamilies: 2 });
    expect(counted.medical).toEqual({ answered: 3, fallbacks: 2 });

    vi.stubEnv(METRICS_EXCLUDED_FAMILIES_ENV, listed.familyId);
  });

  it('leaves the canary household out of the counts and still counts a parent whose text is the word CANARY', async () => {
    const asOf = new Date('2026-04-20T13:14:00Z');
    const provisioned = new Date('2026-03-02T13:00:00Z');
    const inWeek4 = new Date('2026-04-01T12:00:00Z');
    const in24h = new Date('2026-04-19T18:00:00Z');
    const inTrailing = new Date('2026-04-16T15:00:00Z');
    vi.stubEnv(METRICS_EXCLUDED_FAMILIES_ENV, '');
    const before = await aggregateOpsDaily(db.database, asOf);

    const canary = await seedFamilyWithPhone('Service Check Household', CANARY_PHONE_E164);
    const parent = await seedFamilyWithPhone('Says The Word Household', '+15555550193');
    await backdate(canary, provisioned);
    await backdate(parent, provisioned);
    // The probe's row does not say the word. The parent's does. Identity is the number.
    await inbound(canary, inWeek4, 'probe-chat');
    const parentWeek = await inbound(parent, inWeek4, 'parent-chat');
    await inbound(canary, in24h);
    const parentDay = await inbound(parent, in24h);
    await db.database
      .update(schema.channelMessages)
      .set({ body: 'CANARY' })
      .where(eq(schema.channelMessages.id, parentWeek));
    await db.database
      .update(schema.channelMessages)
      .set({ body: 'CANARY' })
      .where(eq(schema.channelMessages.id, parentDay));
    await medical(canary, 'fixed', inTrailing);
    await medical(parent, 'web_grounded', inTrailing);
    await promise(canary, 'first_find', new Date('2026-04-01T00:00:00Z'));
    await promise(parent, 'first_find', new Date('2026-04-19T00:00:00Z'));

    const after = await aggregateOpsDaily(db.database, asOf);
    vi.stubEnv(METRICS_EXCLUDED_FAMILIES_ENV, listed.familyId);

    expect(after.families.real - before.families.real).toBe(1);
    expect(after.families.excluded - before.families.excluded).toBe(1);
    expect(after.replies.inbound - before.replies.inbound).toBe(1);
    expect(after.w4.retained - before.w4.retained).toBe(1);
    expect(after.w4.families - before.w4.families).toBe(1);
    expect(after.medical.answered - before.medical.answered).toBe(1);
    expect(after.medical.fallbacks - before.medical.fallbacks).toBe(0);
    expect(after.promises.open - before.promises.open).toBe(1);
    expect(after.week.papercuts.medical_fallback - before.week.papercuts.medical_fallback).toBe(0);
  });

  it('reports a claimed sweep that left no tally as ran, not as a clean week', async () => {
    await db.database.insert(schema.rateLimits).values({
      identifier: 'weekly-sweep',
      route: REGISTRATION_VERIFY_ROUTE,
      windowStart: new Date('2026-01-05T00:00:00Z'),
      count: 1,
    });
    const day = await aggregateOpsDaily(db.database, new Date('2026-01-12T13:14:00Z'));
    expect(day.reverify).toEqual({ ran: true, outcomes: null });
    expect(composeOpsDailyPost(day)).toContain('Re-verify (7d): ran | no tally');
  });
});

describe('aggregateOpsDaily — what Browser Use spent against each cap (VIL-870)', () => {
  it('reads the month of registrations and 30 days of the watch, only while the cap is lit', async () => {
    const [target] = await db.database
      .insert(schema.providerWatchTargets)
      .values({
        providerHost: 'pool.example-rec.test',
        sourceUrl: 'https://pool.example-rec.test/schedule',
        kind: 'schedule',
      })
      .returning({ id: schema.providerWatchTargets.id });
    const reading = (costUsd: string, readAt: Date) => ({
      targetId: target?.id as string,
      providerHost: 'pool.example-rec.test',
      outcome: 'read' as const,
      costUsd,
      readAt,
    });
    await db.database
      .insert(schema.providerWatchReadings)
      .values([
        reading('3.2000', new Date('2026-03-01T12:00:00Z')),
        reading('9.0000', new Date('2026-01-20T12:00:00Z')),
      ]);
    // March 2 and February 27, Toronto time.
    await db.exec(
      `insert into browser_use_spend (kind, cost_usd, reserved_at) values ('probe', 42.1, '2026-03-02T15:00:00Z'), ('probe', 7, '2026-02-27T15:00:00Z')`,
    );
    vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, '');
    expect((await aggregateOpsDaily(db.database, NOW)).browserUse).toBeUndefined();
    vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, 'true');
    try {
      const report = await aggregateOpsDaily(db.database, NOW);
      expect(report.browserUse).toEqual({ registrationUsd: 42.1, watchUsd: 3.2 });
      expect(composeOpsDailyPost(report)).toContain(
        'Browser Use: registrations $42.10 of $100.00 this month | watch $3.20 of $15.00 in 30 days',
      );
      // A cost that is not a number never enters the ledger: one such row would leave the
      // month's total unreadable and refuse every registration until a person deleted it.
      await expect(
        db.exec(
          `insert into browser_use_spend (kind, cost_usd, reserved_at) values ('probe', 'NaN', '2026-03-02T15:00:00Z')`,
        ),
      ).rejects.toThrow(/browser_use_spend_cost_chk/);
      expect((await aggregateOpsDaily(db.database, NOW)).browserUse).toEqual({
        registrationUsd: 42.1,
        watchUsd: 3.2,
      });
    } finally {
      vi.stubEnv(REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV, '');
    }
  });
});

describe('aggregateOpsDaily — the Errors section', () => {
  afterAll(() => {
    setOpsErrorReaderForTests(null);
  });

  it('renders the stubbed PostHog issues on the daily post', async () => {
    setOpsErrorReaderForTests(async () => ({
      status: 'ok',
      issues: [
        {
          kind: 'new',
          name: 'AgentError_coach_apology_sent',
          count: 4,
          baseline: 0,
          lane: 'coach',
          parents: 'hit',
          href: 'https://us.posthog.com/project/486181/error_tracking',
        },
      ],
    }));
    try {
      const day = await aggregateOpsDaily(db.database, NOW);
      expect(composeOpsDailyPost(day)).toContain(
        'Errors (24h): 1 new, 0 spiked\nnew AgentError_coach_apology_sent x4 lane coach parents hit https://us.posthog.com/project/486181/error_tracking',
      );
    } finally {
      setOpsErrorReaderForTests(null);
    }
  });
});
