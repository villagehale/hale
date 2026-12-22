import Anthropic from '@anthropic-ai/sdk';
import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCHOOL_BREAK_ENABLED_ENV } from '~/lib/care/school-break/flag';
import {
  WEEKDAY_AFTER_SCHOOL_TEMPLATE_KEY,
  WEEKDAY_BREAK_TEMPLATE_KEY,
  WEEKDAY_CARE_ASK_TEMPLATE_KEY,
} from '~/lib/care/weekday';
import { departCoParent } from '~/lib/channel/coparent/depart';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { familyOutboundTarget } from '~/lib/channel/linq/family-outbound';
import { LinqSendError } from '~/lib/channel/linq/transport';
import {
  NEXT_DAY_CHECKBACK_TEMPLATE_KEY,
  nextDayCheckbackDedupeKey,
} from '~/lib/channel/next-day-checkback/claim';
import { NEXT_DAY_CHECKBACK_ENABLED_ENV } from '~/lib/channel/next-day-checkback/flag';
import { defaultRecheckOpenAsk } from '~/lib/channel/next-day-checkback/recheck';
import { type OutboundGatePorts, buildOutboundGatePorts } from '~/lib/channel/outbound-gate';
import { threadProactiveMessage } from '~/lib/channel/thread';
import {
  SCHOOL_BREAK_ASK_TEMPLATE_KEY,
  schoolBreakAskDedupeKey,
  weekdayFinderDedupeKey,
} from '~/lib/channel/weekday-care/key';
import { weekdayCareQuestion } from '~/lib/channel/weekday-care/question';
import { fulfillCommitment } from '~/lib/commitments/ledger';
import { dayKeyOf } from '~/lib/format/datetime';
import { assembleMemoryBrief } from '~/lib/memory/brief';
import { listDueWorkstreams } from '~/lib/memory/workstreams';
import {
  type ProviderHealthDeps,
  claimProviderIncident,
  probeProviderHealth,
} from '~/lib/monitoring/provider-health';
import { zonedLocalInstant } from '~/lib/plan/spine';
import { LIVE_VIEW_LINK_WITHHELD } from '~/lib/signup/browser-use/live-view';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { travelBriefDedupeKey } from '~/lib/travel/sweep';
import type { WriterResult } from './compose';
import type { DecideResult, DeciderDecision } from './decide';
import { type CandidateDraft, handOffProactive } from './queue';
import {
  FAMILY_ROWS,
  PROACTIVE_DAILY_DECISION_CAP,
  PROACTIVE_DECISION_CAP_ROUTE,
  type ProactiveReviewDeps,
  WAITING_ROWS,
  mark,
  readLineHold,
  runProactiveReview,
} from './review';
import {
  CALENDAR_ROWS,
  type FamilySnapshot,
  RECENT_PARENT_TEXTS,
  SNAPSHOT_DAYS,
  WITHHELD_LABEL,
} from './snapshot';
import { LINE_CHARS, type ToolCandidate, boundedLine } from './tools';

/**
 * `live` arms only once every proactive class is routed (flag.ts PROACTIVE_ROUTING).
 * `routing.complete = false` is a table that still has an unrouted class, where a
 * requested live runs as shadow.
 */
const routing = vi.hoisted(() => ({ complete: true }));
vi.mock('~/lib/channel/proactive/flag', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/lib/channel/proactive/flag')>();
  return {
    ...actual,
    proactiveCadence: () => {
      const requested = actual.requestedCadence();
      if (!routing.complete && requested === 'live') return 'shadow';
      return requested;
    },
  };
});

/**
 * The hourly review over real Postgres. The decider and the writer are ports here: their
 * judgment is graded against real cached Claude in apps/worker/evals
 * (run-proactive-decider-eval.mjs, run-proactive-writer-eval.mjs). What this file owns is
 * what the review DOES with a decision: which rows move, what is audited, what is sent,
 * and what the red lines still refuse at send time.
 */

const TZ = 'America/New_York';
/** Thursday 18:00 in the family's zone. */
const THURSDAY_EVENING = new Date('2026-10-08T22:00:00.000Z');
const PHONE = '+15555550100';
const MESSAGE = 'Saturday afternoon is open: indoor climbing by the river.';

let db: TestDb;
let familyId: string;
let parentUserId: string;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec('truncate table families, users cascade');
  vi.unstubAllEnvs();
  const family = await seedFamily(db.database);
  familyId = family.familyId;
  parentUserId = family.parentUserId;
  await db.database
    .update(schema.users)
    .set({ timezone: TZ })
    .where(eq(schema.users.id, parentUserId));
});

afterEach(() => {
  routing.complete = true;
  vi.unstubAllEnvs();
});

async function enqueue(
  dedupeKey = 'nudge:weather:w41',
  over: Partial<CandidateDraft> = {},
): Promise<string> {
  const mode = process.env.PROACTIVE_CADENCE;
  vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
  await handOffProactive(
    db.database,
    [
      {
        familyId,
        parentUserId,
        kind: 'nudge',
        category: 'nudge',
        templateKey: 'proactive_nudge:weather_swap',
        what: 'Indoor climbing by the river',
        why: 'weather_swap',
        sourceUrl: 'https://example.test/climb',
        worthlessAfter: null,
        parentRequested: false,
        dedupeKey,
        ...over,
      },
    ],
    'candidate',
  );
  vi.stubEnv('PROACTIVE_CADENCE', mode);
  const [row] = await db.database
    .select({ id: schema.proactiveCandidates.id })
    .from(schema.proactiveCandidates)
    .where(eq(schema.proactiveCandidates.dedupeKey, dedupeKey));
  return row?.id as string;
}

const openGate = (): OutboundGatePorts => ({
  channelEnrolled: async () => true,
  watchConsentGranted: async () => true,
  countProactiveSends: async () => 0,
  proactiveSentSince: async () => true,
  parentTimeZone: async () => TZ,
});

interface Harness {
  deps: ProactiveReviewDeps;
  transport: FakeTransport;
  snapshots: FamilySnapshot[];
  composed: number;
  written: ToolCandidate[][];
  rechecked: string[];
  pages: Array<{ site: string; facts: { reason: string }; count?: number }>;
}

function harness(
  decision: (snapshot: FamilySnapshot) => DeciderDecision | null,
  over: Partial<ProactiveReviewDeps> = {},
): Harness {
  const transport = new FakeTransport();
  const state: Harness = {
    deps: {} as ProactiveReviewDeps,
    transport,
    snapshots: [],
    composed: 0,
    written: [],
    rechecked: [],
    pages: [],
  };
  state.deps = {
    client: null,
    transport,
    decide: async ({ snapshot }): Promise<DecideResult> => {
      state.snapshots.push(snapshot);
      const made = decision(snapshot);
      return made ? { decision: made, skipped: null } : { decision: null, skipped: 'unparsed' };
    },
    compose: async ({ items }): Promise<WriterResult> => {
      state.composed += 1;
      state.written.push([...items]);
      return { message: MESSAGE };
    },
    buildGate: openGate,
    resolveSendablePhone: async () => PHONE,
    lineHold: async () => null,
    loadRecipients: async () => [{ parentUserId, timeZone: TZ, role: 'primary_parent' }],
    outboundTarget: async () => ({ channel: 'legacy' }),
    threadMessage: threadProactiveMessage,
    fulfillCommitment,
    recheckOpenAsk: async (_db, item) => {
      state.rechecked.push(item.dedupeKey);
      return { verdict: 'owed', timeZone: TZ };
    },
    page: async (opsPage) => {
      state.pages.push({
        site: opsPage.site,
        facts: opsPage.facts as { reason: string },
        ...(opsPage.count === undefined ? {} : { count: opsPage.count }),
      });
      return 'paged';
    },
    ...over,
  };
  return state;
}

const sendAll = (snapshot: FamilySnapshot): DeciderDecision => ({
  reason: 'Saturday fits and it is Thursday evening',
  action: 'send_now',
  itemIds: snapshot.candidates.map((candidate) => candidate.id),
  holdUntil: null,
  frequencyPreference: null,
});

async function candidate(id: string) {
  const [row] = await db.database
    .select()
    .from(schema.proactiveCandidates)
    .where(eq(schema.proactiveCandidates.id, id));
  return row;
}

async function audits(action: string) {
  return db.database
    .select()
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.familyId, familyId), eq(schema.auditLog.actionTaken, action)));
}

describe('runProactiveReview', () => {
  it('does nothing at all while the flag is unset', async () => {
    await enqueue();
    const h = harness(sendAll);
    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(summary).toMatchObject({ mode: 'off', families: 0, decided: 0, sent: 0 });
    expect(h.snapshots).toEqual([]);
  });

  it('sends nothing while the flag is unset, including an evening check-in', async () => {
    const id = await enqueue('evening_check_in:fam:2026-10-08', {
      kind: 'evening_check_in',
      category: 'evening_check_in',
      templateKey: 'checkin:ask',
      what: 'swim, Mia',
      why: 'evening check-in',
      sourceUrl: null,
    });
    const h = harness(sendAll);
    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(summary).toMatchObject({ mode: 'off', families: 0, decided: 0, sent: 0 });
    expect(h.snapshots).toEqual([]);
    expect(h.transport.bodies()).toEqual([]);
    expect(await candidate(id)).toMatchObject({ status: 'queued' });
  });

  it('leaves a waiting registration tell untouched while its own lane is switched off', async () => {
    const opening = {
      kind: 'registration_opening' as const,
      category: 'nudge' as const,
      templateKey: 'registration-opening',
      what: 'Elm Falls Winter 2027 registration opens Dec 1, 6:30 a.m.',
      why: 'registration_opening',
      worthlessAfter: new Date('2026-12-01T11:30:00.000Z'),
    };
    for (const cadence of ['', 'live']) {
      vi.stubEnv('PROACTIVE_CADENCE', cadence);
      vi.stubEnv('OWN_CITY_REGISTRATION_ENABLED', 'false');
      const id = await enqueue(`registration-opening:${cadence || 'off'}`, opening);
      const off = harness(sendAll);
      await runProactiveReview(db.database, off.deps, THURSDAY_EVENING);
      expect({
        cadence,
        snapshots: off.snapshots.length,
        row: (await candidate(id))?.status,
      }).toEqual({ cadence, snapshots: 0, row: 'queued' });

      vi.stubEnv('OWN_CITY_REGISTRATION_ENABLED', 'true');
      const on = harness(sendAll);
      await runProactiveReview(db.database, on.deps, THURSDAY_EVENING);
      expect({ cadence, row: (await candidate(id))?.status }).toEqual({
        cadence,
        row: cadence === 'live' ? 'sent' : 'queued',
      });
    }
  });

  it('VIL-685 · leaves a winter-break ask and a break question untouched while SCHOOL_BREAK_ENABLED=false', async () => {
    const ask = {
      kind: 'school_break_ask' as const,
      category: 'nudge' as const,
      templateKey: SCHOOL_BREAK_ASK_TEMPLATE_KEY,
      what: 'Ask when winter break starts and ends.',
      why: 'school_break_ask year=2026-27',
      sourceUrl: null,
      worthlessAfter: new Date('2026-12-15T17:00:00.000Z'),
    };
    const question = {
      templateKey: WEEKDAY_BREAK_TEMPLATE_KEY,
      what: 'Winter break starts Dec 21. Want me to look for camps?',
      why: 'weekday_break',
      worthlessAfter: new Date('2026-12-21T17:00:00.000Z'),
    };
    for (const cadence of ['', 'live']) {
      vi.stubEnv('PROACTIVE_CADENCE', cadence);
      vi.stubEnv(SCHOOL_BREAK_ENABLED_ENV, 'false');
      const ids = [await enqueue(`school-break-ask:${cadence || 'off'}`, ask)];
      if (cadence === 'live') ids.push(await enqueue('weekday-break:live', question));
      const off = harness(sendAll);
      await runProactiveReview(db.database, off.deps, THURSDAY_EVENING);
      expect({
        cadence,
        snapshots: off.snapshots.length,
        rows: await Promise.all(ids.map(async (id) => (await candidate(id))?.status)),
      }).toEqual({ cadence, snapshots: 0, rows: ids.map(() => 'queued') });

      vi.stubEnv(SCHOOL_BREAK_ENABLED_ENV, 'true');
      const on = harness(sendAll);
      await runProactiveReview(db.database, on.deps, THURSDAY_EVENING);
      const offered = on.snapshots
        .flatMap((snapshot) => snapshot.candidates)
        .filter((item) => ids.includes(item.id)).length;
      expect({ cadence, offered }).toEqual({
        cadence,
        offered: cadence === 'live' ? ids.length : 0,
      });
    }
  });

  it('VIL-685 · records the winter-break question as sent, so the reply is read against it; other rows keep no body', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    vi.stubEnv(SCHOOL_BREAK_ENABLED_ENV, 'true');
    await enqueue(schoolBreakAskDedupeKey(familyId, '2026-27', parentUserId), {
      kind: 'school_break_ask',
      category: 'nudge',
      templateKey: SCHOOL_BREAK_ASK_TEMPLATE_KEY,
      what: 'winter break 2026-27',
      why: 'school_break_ask year=2026-27',
      sourceUrl: null,
      worthlessAfter: new Date('2026-12-15T17:00:00.000Z'),
    });
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    const open = await weekdayCareQuestion(db.database, {
      familyId,
      parentUserId,
      now: new Date(THURSDAY_EVENING.getTime() + 60_000),
    });
    expect(open).toMatchObject({ scope: 'break_dates', schoolYear: '2026-27', question: MESSAGE });

    await enqueue('nudge:weather:w41');
    await runProactiveReview(db.database, harness(sendAll).deps, THURSDAY_EVENING);
    const rows = await db.database
      .select({
        templateKey: schema.channelMessages.templateKey,
        body: schema.channelMessages.body,
      })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, familyId));
    expect(rows.map((row) => [row.templateKey, row.body]).sort()).toEqual(
      [
        [SCHOOL_BREAK_ASK_TEMPLATE_KEY, MESSAGE],
        ['proactive_nudge:weather_swap', null],
      ].sort(),
    );
  });

  it.each([
    [
      'an after-school ask',
      'after_school_household' as const,
      WEEKDAY_AFTER_SCHOOL_TEMPLATE_KEY,
      'weekday_after_school',
    ],
    [
      'a weekend-fallback ask',
      'weekend_fallback' as const,
      WEEKDAY_CARE_ASK_TEMPLATE_KEY,
      'weekday_care',
    ],
  ])(
    'VIL-685 · a text carries one weekday question: the winter-break ask chosen beside %s waits for its own text and is answered there',
    async (_case, prompt, templateKey, why) => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      vi.stubEnv(SCHOOL_BREAK_ENABLED_ENV, 'true');
      const finder = await enqueue(weekdayFinderDedupeKey(familyId, { prompt }, parentUserId), {
        templateKey,
        why,
        sourceUrl: null,
      });
      const breakAsk = await enqueue(schoolBreakAskDedupeKey(familyId, '2026-27', parentUserId), {
        kind: 'school_break_ask',
        category: 'nudge',
        templateKey: SCHOOL_BREAK_ASK_TEMPLATE_KEY,
        what: 'winter break 2026-27',
        why: 'school_break_ask year=2026-27',
        sourceUrl: null,
        worthlessAfter: new Date('2026-12-15T17:00:00.000Z'),
      });
      const first = harness(sendAll);

      await runProactiveReview(db.database, first.deps, THURSDAY_EVENING);

      expect(first.snapshots.flatMap((s) => s.candidates.map((c) => c.id)).sort()).toEqual(
        [finder, breakAsk].sort(),
      );
      expect(first.transport.sent).toHaveLength(1);
      expect(await candidate(finder)).toMatchObject({ status: 'sent' });
      expect(await candidate(breakAsk)).toMatchObject({
        status: 'held',
        reason: 'one_question_per_text',
      });

      const friday = new Date(THURSDAY_EVENING.getTime() + 24 * 3_600_000);
      const second = harness(sendAll);
      await runProactiveReview(db.database, second.deps, friday);

      expect(second.transport.sent).toHaveLength(1);
      expect(await candidate(breakAsk)).toMatchObject({ status: 'sent' });
      expect(
        await weekdayCareQuestion(db.database, {
          familyId,
          parentUserId,
          now: new Date(friday.getTime() + 60_000),
        }),
      ).toMatchObject({ scope: 'break_dates', schoolYear: '2026-27', question: MESSAGE });
    },
  );

  it('sends an evening check-in in shadow, and still shadows a nudge', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const id = await enqueue('evening_check_in:fam:2026-10-08', {
      kind: 'evening_check_in',
      category: 'evening_check_in',
      templateKey: 'checkin:ask',
      what: 'swim',
      why: 'evening check-in',
      sourceUrl: null,
    });
    const h = harness(sendAll);
    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(summary).toMatchObject({ mode: 'shadow', sent: 1, shadowed: 0 });
    expect(await candidate(id)).toMatchObject({ status: 'sent' });
    expect(h.transport.bodies()).toEqual([MESSAGE]);
  });

  it('in shadow, records the decision and marks the item shadowed without sending', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const id = await enqueue();
    const h = harness(sendAll);

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({
      mode: 'shadow',
      families: 1,
      decided: 1,
      shadowed: 1,
      sent: 0,
    });
    expect(h.transport.sent).toEqual([]);
    expect(h.composed).toBe(0);
    expect(await candidate(id)).toMatchObject({ status: 'shadowed', decision: 'send_now' });
    const [decision] = await audits('proactive_cadence_decision');
    expect(decision?.after).toMatchObject({ action: 'send_now', itemIds: [id], mode: 'shadow' });
    expect(decision).toMatchObject({ targetTable: 'families', targetId: familyId });
  });

  it('runs a requested live as shadow while any class is unrouted, and says so', async () => {
    routing.complete = false;
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue();
    const h = harness(sendAll);

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ requested: 'live', mode: 'shadow', shadowed: 1, sent: 0 });
    expect(h.transport.sent).toEqual([]);
    expect(await candidate(id)).toMatchObject({ status: 'shadowed' });
  });

  it('hands the decider the wall clock and the family zone, never a default', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    await enqueue();
    const h = harness(sendAll);
    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(h.snapshots[0]?.timeZone).toBe(TZ);
    expect(h.snapshots[0]?.localNow).toBe('Thursday 6:00 PM America/New_York');
    expect(JSON.stringify(h.snapshots[0])).not.toContain('nudge:weather');
  });

  it('when live, sends the batch, writes the ledger row the sweep would have, and audits it', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue();
    const h = harness(sendAll);

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ mode: 'live', sent: 1 });
    expect(h.transport.bodies()).toEqual([MESSAGE]);
    expect(h.transport.sent[0]?.to).toBe(PHONE);
    expect(await candidate(id)).toMatchObject({ status: 'sent' });
    const ledger = await db.database
      .select()
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, familyId));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      parentUserId,
      direction: 'out',
      category: 'nudge',
      templateKey: 'proactive_nudge:weather_swap',
      dedupeKey: 'nudge:weather:w41',
      providerMessageId: 'fake-out-1',
    });
    const [sent] = await audits('proactive_nudge_sent');
    expect(sent).toMatchObject({ targetTable: 'channel_messages', targetId: ledger[0]?.id });
    expect(sent?.after).toMatchObject({ kind: 'weather_swap', itemIds: [id], mode: 'live' });
  });

  it('drops a repeat and sends nothing when the flag is exactly true', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    vi.stubEnv('PROACTIVE_NO_REPEAT_ENABLED', 'true');
    const prior = 'Hey, just checking in tonight. How is everything going?';
    await threadProactiveMessage(db.database, { familyId, parentUserId, body: prior });
    await db.database
      .update(schema.messages)
      .set({ createdAt: new Date(THURSDAY_EVENING.getTime() - 24 * 3_600_000) });
    const id = await enqueue('evening_check_in:fam:2026-10-08', {
      kind: 'evening_check_in',
      category: 'evening_check_in',
      templateKey: 'checkin:ask',
      what: 'how the day went',
      why: 'evening check-in',
      sourceUrl: null,
    });
    const seen: string[][] = [];
    const h = harness(sendAll, {
      compose: async (input) => {
        seen.push([...(input.recentTexts ?? [])]);
        return { skipped: 'repeat' };
      },
    });
    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(seen).toEqual([[prior]]);
    expect(h.transport.sent).toEqual([]);
    expect(summary.sent).toBe(0);
    expect(summary.dropped).toBe(1);
    expect(await candidate(id)).toMatchObject({
      status: 'dropped',
      reason: 'repeat',
      decision: 'send_now',
    });
  });

  it('does not hand the writer a prior text when the repeat flag is off', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    vi.stubEnv('PROACTIVE_NO_REPEAT_ENABLED', 'false');
    await threadProactiveMessage(db.database, {
      familyId,
      parentUserId,
      body: 'Hey, just checking in tonight. How is everything going?',
    });
    await enqueue('evening_check_in:fam:2026-10-08', {
      kind: 'evening_check_in',
      category: 'evening_check_in',
      templateKey: 'checkin:ask',
      what: 'how the day went',
      why: 'evening check-in',
      sourceUrl: null,
    });
    const seen: Array<readonly string[] | undefined> = [];
    const h = harness(sendAll, {
      compose: async (input) => {
        seen.push(input.recentTexts);
        return { message: MESSAGE };
      },
    });
    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(seen).toEqual([undefined]);
    expect(h.transport.bodies()).toEqual([MESSAGE]);
  });

  it('does not give a group writer one parent’s private thread', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    vi.stubEnv('PROACTIVE_NO_REPEAT_ENABLED', 'true');
    await threadProactiveMessage(db.database, {
      familyId,
      parentUserId,
      body: 'private check-in from the 1:1 thread',
    });
    await db.database
      .update(schema.messages)
      .set({ createdAt: new Date(THURSDAY_EVENING.getTime() - 24 * 3_600_000) });
    await enqueue('evening_check_in:fam:2026-10-08', {
      kind: 'evening_check_in',
      category: 'evening_check_in',
      templateKey: 'checkin:ask',
      what: 'how the day went',
      why: 'evening check-in',
      sourceUrl: null,
    });
    const seen: Array<readonly string[] | undefined> = [];
    const h = harness(sendAll, {
      outboundTarget: async () => ({ channel: 'group', chatId: 'chat-household', familyId }),
      compose: async (input) => {
        seen.push(input.recentTexts);
        return { message: MESSAGE };
      },
    });
    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((texts) => texts === undefined)).toBe(true);
  });

  it('writes each parent their own text when their items differ and there is no group', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const [coParent] = await db.database
      .insert(schema.users)
      .values({ name: 'Second Parent', timezone: TZ })
      .returning({ id: schema.users.id });
    const coParentId = coParent?.id as string;
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId, userId: coParentId, role: 'co_parent' });
    await enqueue();
    await handOffProactive(
      db.database,
      [
        {
          familyId,
          parentUserId: coParentId,
          kind: 'nudge',
          category: 'nudge',
          templateKey: 'proactive_nudge:weekday_dropin',
          what: 'Story hour at the east branch',
          why: 'weekday_dropin',
          sourceUrl: null,
          worthlessAfter: null,
          parentRequested: false,
          dedupeKey: 'nudge:dropin:w41',
        },
      ],
      'candidate',
    );
    const phones: Record<string, string> = {
      [parentUserId]: PHONE,
      [coParentId]: '+15555550101',
    };
    const asked: string[][] = [];
    const h = harness(sendAll, {
      resolveSendablePhone: async (_db, id) => phones[id] ?? null,
      compose: async ({ items }) => {
        asked.push(items.map((item) => item.what));
        return { message: items.map((item) => item.what).join(' / ') };
      },
    });

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(asked.sort()).toEqual([
      ['Indoor climbing by the river'],
      ['Story hour at the east branch'],
    ]);
    const byPhone = Object.fromEntries(h.transport.sent.map((sent) => [sent.to, sent.body]));
    expect(byPhone[PHONE]).toBe('Indoor climbing by the river');
    expect(byPhone['+15555550101']).toBe('Story hour at the east branch');
  });

  it('holds with the decider’s clock and does not ask again before it', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue();
    const h = harness((snapshot) => ({
      reason: 'Too early for a weekend find',
      action: 'hold',
      itemIds: snapshot.candidates.map((c) => c.id),
      holdUntil: '2026-10-09T21:00:00.000Z',
      frequencyPreference: null,
    }));

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(await candidate(id)).toMatchObject({
      status: 'held',
      decision: 'hold',
      reason: 'Too early for a weekend find',
    });
    expect((await candidate(id))?.holdUntil?.toISOString()).toBe('2026-10-09T21:00:00.000Z');

    const later = await runProactiveReview(
      db.database,
      h.deps,
      new Date(THURSDAY_EVENING.getTime() + 60 * 60_000),
    );
    expect(later).toMatchObject({ decided: 0, skipped: 1 });
    expect(h.snapshots).toHaveLength(1);
    expect(h.transport.sent).toEqual([]);
  });

  it('drops on the decider’s word, with an audit row', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue();
    const h = harness((snapshot) => ({
      reason: 'No free window fits it',
      action: 'drop',
      itemIds: snapshot.candidates.map((c) => c.id),
      holdUntil: null,
      frequencyPreference: null,
    }));
    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(summary.dropped).toBe(1);
    expect(await candidate(id)).toMatchObject({ status: 'dropped', decision: 'drop' });
    const decisions = await audits('proactive_cadence_decision');
    expect(decisions.map((row) => row.after)).toEqual([
      { action: 'drop', itemIds: [id], unchosen: [], holdUntil: null, mode: 'live' },
    ]);
  });

  it('refuses, by name, a drop of something the parent asked for, and still drops the rest', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const asked = await enqueue('nudge:asked:w41', { parentRequested: true });
    const other = await enqueue('nudge:weather:w41');
    const h = harness((snapshot) => ({
      reason: 'No free window fits it',
      action: 'drop',
      itemIds: snapshot.candidates.map((c) => c.id),
      holdUntil: null,
      frequencyPreference: null,
    }));

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ dropped: 1, dropRefused: 1, held: 0 });
    expect(await candidate(asked)).toMatchObject({
      status: 'held',
      reason: 'drop_refused_parent_requested',
      decision: 'drop',
    });
    expect(await candidate(other)).toMatchObject({ status: 'dropped', decision: 'drop' });
    const held = await audits('proactive_cadence_held');
    expect(held.map((row) => row.after)).toEqual([
      { reason: 'drop_refused_parent_requested', itemIds: [asked], mode: 'live' },
    ]);
  });

  it('drops a batch the parent asked for none of, with no refusal', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue();
    const h = harness((snapshot) => ({
      reason: 'No free window fits it',
      action: 'drop',
      itemIds: snapshot.candidates.map((c) => c.id),
      holdUntil: null,
      frequencyPreference: null,
    }));
    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(summary).toMatchObject({ dropped: 1, dropRefused: 0 });
    expect(await candidate(id)).toMatchObject({ status: 'dropped' });
    expect(await audits('proactive_cadence_held')).toEqual([]);
  });

  describe('a drop of something the parent asked for', () => {
    const REQUESTED_DROP = 'requested_drop_after_parent_text';
    const dropAll = (snapshot: FamilySnapshot): DeciderDecision => ({
      reason: 'They said it is handled',
      action: 'drop',
      itemIds: snapshot.candidates.map((c) => c.id),
      holdUntil: null,
      frequencyPreference: null,
    });
    const REFUSED = {
      status: 'held',
      reason: 'drop_refused_parent_requested',
      decision: 'drop',
      what: 'Indoor climbing by the river',
    };

    it('stands, under its own name, when this review read a new text from the parent who asked', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      const asked = await enqueue('nudge:asked:w41', { parentRequested: true });
      const other = await enqueue('nudge:weather:w41');
      await parentText('all sorted, we booked it ourselves', HOUR_BEFORE);
      const h = harness(dropAll);

      const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      expect(h.snapshots[0]?.recentParentTexts).toEqual(['all sorted, we booked it ourselves']);
      expect(summary).toMatchObject({ dropped: 1, requestedDropped: 1, dropRefused: 0, held: 0 });
      expect(await candidate(asked)).toMatchObject({
        status: 'dropped',
        reason: REQUESTED_DROP,
        decision: 'drop',
        what: '',
      });
      expect(await candidate(other)).toMatchObject({
        status: 'dropped',
        reason: null,
        decision: 'drop',
      });
      const skipped = await audits('proactive_cadence_skipped');
      expect(skipped.map((row) => row.after)).toEqual([
        { reason: REQUESTED_DROP, itemIds: [asked], mode: 'live' },
      ]);
      expect(await audits('proactive_cadence_held')).toEqual([]);
    });

    it('is still refused by name when the only new text is the other parent’s', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      const coParentId = await addCoParent();
      const asked = await enqueue('nudge:asked:w41', { parentRequested: true });
      await parentText('all sorted, we booked it ourselves', HOUR_BEFORE, coParentId);
      const h = harness(dropAll);

      const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      expect(h.snapshots[0]?.recentParentTexts).toEqual([]);
      expect(summary).toMatchObject({ dropped: 0, requestedDropped: 0, dropRefused: 1 });
      expect(await candidate(asked)).toMatchObject(REFUSED);
      expect(await audits('proactive_cadence_skipped')).toEqual([]);
    });

    it('is still refused by name when the parent’s text was read by an earlier review', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      const asked = await enqueue('nudge:asked:w41', { parentRequested: true });
      await parentText('all sorted, we booked it ourselves', HOUR_BEFORE);
      const holds = harness((snapshot) => ({ ...dropAll(snapshot), action: 'hold' }));
      await runProactiveReview(db.database, holds.deps, THURSDAY_EVENING);
      expect(holds.snapshots[0]?.recentParentTexts).toHaveLength(1);
      const h = harness(dropAll);

      const summary = await runProactiveReview(
        db.database,
        h.deps,
        new Date(THURSDAY_EVENING.getTime() + 24 * 60 * 60_000),
      );

      expect(h.snapshots[0]?.recentParentTexts).toEqual([]);
      expect(summary).toMatchObject({ dropped: 0, requestedDropped: 0, dropRefused: 1 });
      expect(await candidate(asked)).toMatchObject(REFUSED);
      const held = await audits('proactive_cadence_held');
      expect(held.map((row) => row.after)).toEqual([
        { reason: 'drop_refused_parent_requested', itemIds: [asked], mode: 'live' },
      ]);
    });
  });

  it('never holds past the last review that can still send an item, and names the clamp', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    // Saturday noon in the family's zone; the last review that can still send it is at 11.
    const worthless = new Date('2026-10-10T16:00:00.000Z');
    const lastSend = new Date('2026-10-10T15:00:00.000Z');
    const id = await enqueue('nudge:weather:w41', { worthlessAfter: worthless });
    const asked = '2027-06-01T12:00:00.000Z';
    const h = harness((snapshot) => ({
      reason: 'Too early for a weekend find',
      action: 'hold',
      itemIds: snapshot.candidates.map((c) => c.id),
      holdUntil: asked,
      frequencyPreference: null,
    }));

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect((await candidate(id))?.holdUntil?.toISOString()).toBe(lastSend.toISOString());
    const [decision] = await audits('proactive_cadence_decision');
    expect(decision?.after).toMatchObject({
      holdUntil: lastSend.toISOString(),
      holdClamped: 'worthless_after',
      askedHoldUntil: asked,
    });
  });

  describe('a registration tell held past its opening', () => {
    // Dec 1, 6:30 a.m. in the family's zone: inside the quiet hours.
    const OPENS = new Date('2026-12-01T11:30:00.000Z');
    const opening = {
      kind: 'registration_opening' as const,
      category: 'nudge' as const,
      templateKey: 'registration-opening',
      what: 'Elm Falls Winter 2027 registration opens Dec 1, 6:30 a.m.',
      why: 'registration_opening',
      worthlessAfter: OPENS,
    };
    const holdPast = (snapshot: FamilySnapshot): DeciderDecision => ({
      reason: 'Closer to the day',
      action: 'hold',
      itemIds: snapshot.candidates.map((c) => c.id),
      holdUntil: '2026-12-02T15:00:00.000Z',
      frequencyPreference: null,
    });

    it('wakes while it can still be sent before the doors open, and is sent', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      vi.stubEnv('OWN_CITY_REGISTRATION_ENABLED', 'true');
      const asked = new Date('2026-11-28T15:00:00.000Z');
      const id = await enqueue('registration-opening:held', opening);

      await runProactiveReview(db.database, harness(holdPast).deps, asked);

      // The last evening hour before the doors open for any number: Nov 30, 19:00 in the
      // family's zone, so the review it wakes at is still inside the day of a Florida or
      // Oklahoma number, whose quiet hours start at 20:00.
      const wake = new Date('2026-12-01T10:30:00.000Z');
      expect((await candidate(id))?.holdUntil?.toISOString()).toBe(wake.toISOString());
      const [decision] = await audits('proactive_cadence_decision');
      expect(decision?.after).toMatchObject({ holdClamped: 'worthless_after' });

      const later = harness(sendAll);
      await runProactiveReview(db.database, later.deps, new Date(wake.getTime() + 23 * 60_000));
      expect((await candidate(id))?.status).toBe('sent');
      expect(later.transport.sent).toHaveLength(1);
    });

    it('is dropped by name when no moment is left to send it before the doors open', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      vi.stubEnv('OWN_CITY_REGISTRATION_ENABLED', 'true');
      // 06:00 in the family's zone: past the last hourly review that can still send before 06:30.
      const tooLate = new Date('2026-12-01T11:00:00.000Z');
      const id = await enqueue('registration-opening:late', opening);

      const summary = await runProactiveReview(db.database, harness(holdPast).deps, tooLate);

      expect(await candidate(id)).toMatchObject({
        status: 'dropped',
        reason: 'hold_past_last_send',
        holdUntil: null,
      });
      expect(summary.held).toBe(0);
      const skipped = await audits('proactive_cadence_skipped');
      expect(skipped.map((row) => row.after)).toContainEqual({
        reason: 'hold_past_last_send',
        itemIds: [id],
        mode: 'live',
      });
    });
  });

  it('keeps a hold inside the item’s window as the decider set it', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue('nudge:weather:w41', {
      worthlessAfter: new Date('2026-10-10T16:00:00.000Z'),
    });
    const asked = '2026-10-09T21:00:00.000Z';
    const h = harness((snapshot) => ({
      reason: 'Too early for a weekend find',
      action: 'hold',
      itemIds: snapshot.candidates.map((c) => c.id),
      holdUntil: asked,
      frequencyPreference: null,
    }));

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect((await candidate(id))?.holdUntil?.toISOString()).toBe(asked);
    const [decision] = await audits('proactive_cadence_decision');
    expect(decision?.after).toMatchObject({ holdUntil: asked });
    expect(decision?.after).not.toHaveProperty('holdClamped');
  });

  it('never parks an item with no window past the days the decider can see, and names the clamp', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue();
    const asked = '2027-06-01T12:00:00.000Z';
    const h = harness((snapshot) => ({
      reason: 'Too early for a weekend find',
      action: 'hold',
      itemIds: snapshot.candidates.map((c) => c.id),
      holdUntil: asked,
      frequencyPreference: null,
    }));

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    const edge = new Date(THURSDAY_EVENING.getTime() + SNAPSHOT_DAYS * 24 * 60 * 60_000);
    expect((await candidate(id))?.holdUntil?.toISOString()).toBe(edge.toISOString());
    const [decision] = await audits('proactive_cadence_decision');
    expect(decision?.after).toMatchObject({
      holdUntil: edge.toISOString(),
      holdClamped: 'snapshot_window',
      askedHoldUntil: asked,
    });
  });

  it('never parks an item with a far window past the days the decider can see, either', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue('nudge:weather:w41', {
      worthlessAfter: new Date('2027-06-01T12:00:00.000Z'),
    });
    const asked = '2027-05-01T12:00:00.000Z';
    const h = harness((snapshot) => ({
      reason: 'Too early',
      action: 'hold',
      itemIds: snapshot.candidates.map((c) => c.id),
      holdUntil: asked,
      frequencyPreference: null,
    }));

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    const edge = new Date(THURSDAY_EVENING.getTime() + SNAPSHOT_DAYS * 24 * 60 * 60_000);
    expect((await candidate(id))?.holdUntil?.toISOString()).toBe(edge.toISOString());
    const [decision] = await audits('proactive_cadence_decision');
    expect(decision?.after).toMatchObject({
      holdClamped: 'snapshot_window',
      askedHoldUntil: asked,
    });
  });

  it('keeps a hold inside the days the decider can see on an item with no window', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue();
    const asked = '2026-10-10T16:00:00.000Z';
    const h = harness((snapshot) => ({
      reason: 'Saturday morning is the moment',
      action: 'hold',
      itemIds: snapshot.candidates.map((c) => c.id),
      holdUntil: asked,
      frequencyPreference: null,
    }));

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect((await candidate(id))?.holdUntil?.toISOString()).toBe(asked);
    const [decision] = await audits('proactive_cadence_decision');
    expect(decision?.after).toMatchObject({ holdUntil: asked });
    expect(decision?.after).not.toHaveProperty('holdClamped');
  });

  it('refuses, by name, a hold with no bound over something the parent asked for', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const asked = await enqueue('nudge:asked:w41', { parentRequested: true });
    const other = await enqueue('nudge:weather:w41');
    const far = '2027-06-01T12:00:00.000Z';
    const h = harness((snapshot) => ({
      reason: 'Too early for a weekend find',
      action: 'hold',
      itemIds: snapshot.candidates.map((c) => c.id),
      holdUntil: far,
      frequencyPreference: null,
    }));

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ held: 1, holdRefused: 1 });
    expect(await candidate(asked)).toMatchObject({
      status: 'held',
      reason: 'hold_refused_parent_requested_unbounded',
      decision: 'hold',
      holdUntil: null,
    });
    expect(await candidate(other)).toMatchObject({
      status: 'held',
      reason: 'Too early for a weekend find',
    });
    expect((await candidate(other))?.holdUntil?.toISOString()).toBe(
      new Date(THURSDAY_EVENING.getTime() + SNAPSHOT_DAYS * 24 * 60 * 60_000).toISOString(),
    );
    const held = await audits('proactive_cadence_held');
    expect(held.map((row) => row.after)).toEqual([
      { reason: 'hold_refused_parent_requested_unbounded', itemIds: [asked], mode: 'live' },
    ]);

    await runProactiveReview(
      db.database,
      h.deps,
      new Date(THURSDAY_EVENING.getTime() + 60 * 60_000),
    );
    expect(h.snapshots[1]?.candidates.map((c) => c.id)).toEqual([asked]);
  });

  it('keeps a hold over something the parent asked for when its window bounds the hold', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const asked = await enqueue('nudge:asked:w41', {
      parentRequested: true,
      worthlessAfter: new Date('2026-10-10T16:00:00.000Z'),
    });
    const until = '2026-10-09T21:00:00.000Z';
    const h = harness((snapshot) => ({
      reason: 'Friday evening is the moment',
      action: 'hold',
      itemIds: snapshot.candidates.map((c) => c.id),
      holdUntil: until,
      frequencyPreference: null,
    }));

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ held: 1, holdRefused: 0 });
    expect(await candidate(asked)).toMatchObject({
      status: 'held',
      reason: 'Friday evening is the moment',
    });
    expect((await candidate(asked))?.holdUntil?.toISOString()).toBe(until);
    expect(await audits('proactive_cadence_held')).toEqual([]);
  });

  it('skips, by name, a row whose kind the gate does not know, and reviews the rest', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const known = await enqueue();
    const [stray] = await db.database
      .insert(schema.proactiveCandidates)
      .values({
        familyId,
        parentUserId,
        kind: 'carrier_pigeon',
        category: 'nudge',
        templateKey: 'proactive_nudge:weather_swap',
        what: 'Indoor climbing by the river',
        why: 'weather_swap',
        dedupeKey: 'nudge:pigeon:w41',
      })
      .returning({ id: schema.proactiveCandidates.id });
    const strayId = stray?.id as string;
    const h = harness(sendAll);

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ failed: 0, unknownKind: 1, sent: 1 });
    expect(h.snapshots[0]?.candidates.map((c) => c.id)).toEqual([known]);
    expect(await candidate(known)).toMatchObject({ status: 'sent' });
    expect(await candidate(strayId)).toMatchObject({ status: 'dropped', reason: 'unknown_kind' });
    const skipped = await audits('proactive_cadence_skipped');
    expect(skipped.map((row) => row.after)).toEqual([
      { reason: 'unknown_kind', itemId: strayId, kind: 'carrier_pigeon', mode: 'live' },
    ]);
  });

  describe('a candidate whose parent no longer holds a seat in its family', () => {
    const GONE = 'parent_not_in_family';
    const CO_PHONE = '+15555550101';

    /** A co-parent with their own open row, and a number the gate and the door would take. */
    async function coParentWithARow() {
      const coParentId = await addCoParent();
      const theirs = await enqueue('nudge:dropin:w41', {
        parentUserId: coParentId,
        templateKey: 'proactive_nudge:weekday_dropin',
        what: 'Story hour for Pip at the east branch',
        why: 'weekday_dropin',
      });
      const resolveSendablePhone: ProactiveReviewDeps['resolveSendablePhone'] = async (_db, id) =>
        id === coParentId ? CO_PHONE : PHONE;
      return { coParentId, theirs, resolveSendablePhone };
    }

    it('is dropped by name before the review, never offered or sent, and a current member’s row still goes', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      const mine = await enqueue();
      const { coParentId, theirs, resolveSendablePhone } = await coParentWithARow();
      const departure = await departCoParent(db.database, {
        familyId,
        actorUserId: coParentId,
        now: HOUR_BEFORE,
      });
      expect(departure.outcome).toBe('departed');
      const h = harness(sendAll, { resolveSendablePhone });

      const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      expect(summary).toMatchObject({ parentNotInFamily: 1, sent: 1, dropped: 0 });
      expect(h.snapshots[0]?.candidates.map((c) => c.id)).toEqual([mine]);
      expect(h.transport.sent.map((sent) => sent.to)).toEqual([PHONE]);
      expect(h.written.flat().map((item) => item.id)).toEqual([mine]);
      expect(await candidate(theirs)).toMatchObject({
        status: 'dropped',
        reason: GONE,
        decision: null,
        what: '',
      });
      expect(await candidate(mine)).toMatchObject({ status: 'sent' });
      const skipped = await audits('proactive_cadence_skipped');
      expect(skipped.map((row) => row.after)).toEqual([
        { reason: GONE, itemId: theirs, mode: 'live' },
      ]);
    });

    it('is refused by name at send time when the seat goes after the decision', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      const mine = await enqueue();
      const { coParentId, theirs, resolveSendablePhone } = await coParentWithARow();
      const h = harness(sendAll, {
        resolveSendablePhone,
        decide: async ({ snapshot }) => {
          await departCoParent(db.database, {
            familyId,
            actorUserId: coParentId,
            now: THURSDAY_EVENING,
          });
          return { decision: sendAll(snapshot), skipped: null };
        },
      });

      const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      expect(summary).toMatchObject({ parentNotInFamily: 1, sent: 1 });
      expect(h.transport.sent.map((sent) => sent.to)).toEqual([PHONE]);
      expect(h.written.flat().map((item) => item.id)).toEqual([mine]);
      expect(await candidate(theirs)).toMatchObject({
        status: 'dropped',
        reason: GONE,
        decision: 'send_now',
        what: '',
      });
      expect(await candidate(mine)).toMatchObject({ status: 'sent' });
      const skipped = await audits('proactive_cadence_skipped');
      expect(skipped.map((row) => row.after)).toEqual([
        { reason: GONE, itemIds: [theirs], mode: 'live' },
      ]);
    });
  });

  it('logs a family that failed by its error name and code, never the message', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    await enqueue();
    const failure = Object.assign(
      new Error('duplicate key value violates unique constraint: Key (dedupe_key)=(leaked-key)'),
      { name: 'PostgresError', code: '23505' },
    );
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness(sendAll, {
      decide: async () => {
        throw failure;
      },
    });

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary.failed).toBe(1);
    const logged = errors.mock.calls.find(([, line]) => line === 'proactive review: family failed');
    expect(logged?.[0]).toEqual({ err: 'PostgresError:23505', familyId });
    expect(JSON.stringify(errors.mock.calls)).not.toContain('leaked-key');
    errors.mockRestore();
  });

  it('still refuses a send the gate refuses at send time, by name', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue();
    const h = harness(sendAll, {
      buildGate: () => ({ ...openGate(), watchConsentGranted: async () => false }),
    });
    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(summary).toMatchObject({ sent: 0, held: 1 });
    expect(h.transport.sent).toEqual([]);
    expect(await candidate(id)).toMatchObject({ status: 'held', reason: 'no_watch_consent' });
    const [held] = await audits('proactive_cadence_held');
    expect(held?.after).toMatchObject({ reason: 'no_watch_consent', itemIds: [id], mode: 'live' });
  });

  it('holds unrequested items while the sending line is flagged', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue();
    const h = harness(sendAll, { lineHold: async () => 'line_health' });
    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(h.transport.sent).toEqual([]);
    expect(await candidate(id)).toMatchObject({ status: 'held', reason: 'line_health' });
    expect(await audits('proactive_cadence_held')).toHaveLength(1);
  });

  it('sends nothing when the writer has nothing, and says so', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue();
    const h = harness(sendAll, { compose: async () => ({ skipped: 'no_client' }) });
    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(h.transport.sent).toEqual([]);
    expect(await candidate(id)).toMatchObject({ status: 'held', reason: 'unvoiced:no_client' });
  });

  it('holds an undelivered text by the provider’s code, and by `other` when that is not a short code', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const refusedWith = (code: string) =>
      harness(sendAll, {
        transport: {
          send: async () => {
            throw new LinqSendError(code, 400, true);
          },
        },
      });

    const coded = await enqueue('nudge:weather:w41');
    await runProactiveReview(db.database, refusedWith('3001').deps, THURSDAY_EVENING);
    expect(await candidate(coded)).toMatchObject({ status: 'held', reason: 'delivery_3001' });

    const worded = await enqueue('nudge:weather:w42');
    const echoed = `rejected: "${MESSAGE}" ${'x'.repeat(400)}`;
    await runProactiveReview(db.database, refusedWith(echoed).deps, HOUR_AFTER);
    expect(await candidate(worded)).toMatchObject({ status: 'held', reason: 'delivery_other' });

    // Each bound on its own: a code-shaped string that is too long, and a short one that
    // is not code-shaped. Both reviews still fall before quiet hours.
    const minutesAfter = (minutes: number) =>
      new Date(THURSDAY_EVENING.getTime() + minutes * 60_000);
    const overlong = await enqueue('nudge:weather:w43');
    await runProactiveReview(db.database, refusedWith('a'.repeat(33)).deps, minutesAfter(80));
    expect(await candidate(overlong)).toMatchObject({ status: 'held', reason: 'delivery_other' });

    const spaced = await enqueue('nudge:weather:w44');
    await runProactiveReview(db.database, refusedWith('rate limited').deps, minutesAfter(100));
    expect(await candidate(spaced)).toMatchObject({ status: 'held', reason: 'delivery_other' });

    const held = await audits('proactive_cadence_held');
    expect(held.map((row) => row.after)).toEqual([
      { reason: 'delivery_3001', itemIds: [coded], mode: 'live' },
      { reason: 'delivery_other', itemIds: [coded, worded], mode: 'live' },
      // Earlier holds are still on their reopen clock, so a new miss does not pull them back in.
      { reason: 'delivery_other', itemIds: [overlong], mode: 'live' },
      { reason: 'delivery_other', itemIds: [spaced], mode: 'live' },
    ]);
  });

  it('names a family with no primary parent instead of guessing its zone', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    await enqueue();
    // The row's own parent still holds a seat, so the row is reviewed; nobody is primary.
    await db.database
      .update(schema.familyMembers)
      .set({ role: 'co_parent' })
      .where(eq(schema.familyMembers.familyId, familyId));
    const h = harness(sendAll);
    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(summary).toMatchObject({ decided: 0, skipped: 1, parentNotInFamily: 0 });
    expect(h.snapshots).toEqual([]);
    const [skipped] = await audits('proactive_cadence_skipped');
    expect(skipped?.after).toMatchObject({ reason: 'no_primary_parent', mode: 'shadow' });
  });

  it('holds, by name, a queued item the decision did not choose', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const id = await enqueue();
    const h = harness(() => ({
      reason: 'Nothing here',
      action: 'send_now',
      itemIds: ['not-a-candidate'],
      holdUntil: null,
      frequencyPreference: null,
    }));
    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(await candidate(id)).toMatchObject({ status: 'held', reason: 'not_chosen' });
    const [decision] = await audits('proactive_cadence_decision');
    expect(decision?.after).toMatchObject({ itemIds: [], unchosen: [id] });
  });

  it('drops, by name, a candidate the old path already sent, and still sends a fresh one', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const already = await enqueue('nudge:weather:w41');
    await db.database.insert(schema.channelMessages).values({
      familyId,
      parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'nudge',
      templateKey: 'proactive_nudge:weather_swap',
      dedupeKey: 'nudge:weather:w41',
      status: 'delivered',
      sentAt: THURSDAY_EVENING,
    });
    const fresh = await enqueue('nudge:weather:w42');
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(h.transport.sent).toHaveLength(1);
    expect(await candidate(already)).toMatchObject({ status: 'dropped', reason: 'already_sent' });
    expect(await candidate(fresh)).toMatchObject({ status: 'sent' });
    const [skipped] = await audits('proactive_cadence_skipped');
    expect(skipped?.after).toMatchObject({
      reason: 'already_sent',
      itemIds: [already],
      mode: 'live',
    });
  });

  it('drops a weekday-care ask the household was already asked, and sends nothing', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    // A legacy care ask to this household: same template, a different key.
    await db.database.insert(schema.channelMessages).values({
      familyId,
      parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'nudge',
      templateKey: WEEKDAY_CARE_ASK_TEMPLATE_KEY,
      dedupeKey: `nudge:${familyId}:weekday_care:legacy-child:${parentUserId}`,
      status: 'delivered',
      sentAt: THURSDAY_EVENING,
    });
    const ask = await enqueue(
      weekdayFinderDedupeKey(familyId, { prompt: 'weekend_fallback' }, parentUserId),
      { templateKey: WEEKDAY_CARE_ASK_TEMPLATE_KEY, why: 'weekday_care', sourceUrl: null },
    );
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(h.transport.sent).toEqual([]);
    expect(h.composed).toBe(0);
    expect(await candidate(ask)).toMatchObject({ status: 'dropped', reason: 'already_asked' });
    const [skipped] = await audits('proactive_cadence_skipped');
    expect(skipped?.after).toMatchObject({ reason: 'already_asked', itemIds: [ask] });
  });

  describe('a claimed group', () => {
    const CHAT = 'chat-household';
    let coParentId: string;
    let linqCalls: number;
    const linqFetch = (async () => {
      linqCalls += 1;
      return Response.json({ message: { id: 'msg-group-1' } }, { status: 201 });
    }) as unknown as typeof fetch;

    beforeEach(async () => {
      linqCalls = 0;
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
      const [coParent] = await db.database
        .insert(schema.users)
        .values({ name: 'Second Parent', timezone: TZ })
        .returning({ id: schema.users.id });
      coParentId = coParent?.id as string;
      await db.database
        .insert(schema.familyMembers)
        .values({ familyId, userId: coParentId, role: 'co_parent' });
    });

    function groupHarness(gate: () => OutboundGatePorts) {
      return harness(sendAll, {
        outboundTarget: async () => ({ channel: 'group', chatId: CHAT, familyId }),
        loadRecipients: async () => [
          { parentUserId, timeZone: TZ, role: 'primary_parent' },
          { parentUserId: coParentId, timeZone: TZ, role: 'co_parent' },
        ],
        buildGate: gate,
        fetch: linqFetch,
      });
    }

    it('holds the whole copy, by that member’s reason, when one member may not be texted', async () => {
      const id = await enqueue();
      const h = groupHarness(() => ({
        ...openGate(),
        channelEnrolled: async (userId) => userId !== coParentId,
      }));

      const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      expect(summary).toMatchObject({ sent: 0, held: 1 });
      expect(linqCalls).toBe(0);
      expect(h.composed).toBe(0);
      expect(await candidate(id)).toMatchObject({ status: 'held', reason: 'not_enrolled' });
      const [held] = await audits('proactive_cadence_held');
      expect(held?.after).toMatchObject({
        reason: 'not_enrolled',
        parentUserId: coParentId,
        itemIds: [id],
      });
    });

    it('sends the one copy when every member may be texted', async () => {
      const id = await enqueue();
      const gated: string[] = [];
      const h = groupHarness(() => ({
        ...openGate(),
        channelEnrolled: async (userId) => {
          gated.push(userId);
          return true;
        },
      }));

      const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      expect(summary).toMatchObject({ sent: 1, held: 0 });
      expect(linqCalls).toBe(1);
      expect(new Set(gated)).toEqual(new Set([parentUserId, coParentId]));
      expect(await candidate(id)).toMatchObject({ status: 'sent' });
    });

    it('holds the bubble, by name, while no sending line is configured to read a pause for', async () => {
      vi.stubEnv('LINQ_FROM_E164', '');
      const id = await enqueue();
      const h = harness(sendAll, {
        outboundTarget: async () => ({ channel: 'group', chatId: CHAT, familyId }),
        lineHold: readLineHold,
        fetch: linqFetch,
      });

      const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      expect(summary).toMatchObject({ sent: 0, held: 1 });
      expect(linqCalls).toBe(0);
      expect(await candidate(id)).toMatchObject({
        status: 'held',
        reason: 'no_sending_line',
        decision: 'send_now',
      });
      const [held] = await audits('proactive_cadence_held');
      expect(held?.after).toMatchObject({ reason: 'no_sending_line', itemIds: [id], mode: 'live' });

      // Positive control: the same bubble leaves once the line is configured and clear.
      vi.stubEnv('LINQ_FROM_E164', '+15555550199');
      await parentText('any news?', new Date(THURSDAY_EVENING.getTime() + 30 * 60_000));
      const after = await runProactiveReview(db.database, h.deps, HOUR_AFTER);
      expect(after).toMatchObject({ sent: 1, held: 0 });
      expect(linqCalls).toBe(1);
    });

    it('gates a parent still in the chat whose own 1:1 line was stopped', async () => {
      const id = await enqueue();
      const [roster] = await db.database
        .insert(schema.linqGroupRosters)
        .values({ chatId: CHAT, familyId, source: 'new_group', status: 'confirmed' })
        .returning({ id: schema.linqGroupRosters.id });
      const rosterId = roster?.id as string;
      await db.database.insert(schema.linqGroupRosterMembers).values([
        {
          rosterId,
          chatId: CHAT,
          phoneE164Hash: 'hash-primary',
          knownUserId: parentUserId,
          status: 'known_parent',
        },
        {
          rosterId,
          chatId: CHAT,
          phoneE164Hash: 'hash-co-parent',
          userId: coParentId,
          status: 'confirmed',
          confirmedRole: 'co_parent',
        },
      ]);
      // A 1:1 STOP revokes the co-parent's channel, so the recipient list no longer
      // carries them; the chat still does.
      const h = harness(sendAll, {
        outboundTarget: async () => ({ channel: 'group', chatId: CHAT, familyId }),
        loadRecipients: async () => [{ parentUserId, timeZone: TZ, role: 'primary_parent' }],
        buildGate: () => ({
          ...openGate(),
          channelEnrolled: async (userId) => userId !== coParentId,
        }),
        fetch: linqFetch,
      });

      const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      expect(summary).toMatchObject({ sent: 0, held: 1 });
      expect(linqCalls).toBe(0);
      expect(await candidate(id)).toMatchObject({ status: 'held', reason: 'not_enrolled' });
      const [held] = await audits('proactive_cadence_held');
      expect(held?.after).toMatchObject({ reason: 'not_enrolled', parentUserId: coParentId });
    });
  });

  it('shows the decider a candidate by kind and label, and only the writer its text', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue('nudge:weather:w41', {
      what: 'Pip and Juno would love indoor climbing at Riverside Rocks',
    });
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    const seen = JSON.stringify(h.snapshots[0]);
    expect(seen).not.toContain('Pip');
    expect(seen).not.toContain('Riverside Rocks');
    expect(h.snapshots[0]?.candidates).toEqual([
      {
        id,
        kind: 'nudge',
        why: 'weather_swap',
        sourceUrl: 'https://example.test/climb',
        worthlessAfter: null,
        parentRequested: false,
      },
    ]);
    // The writer is the one reader of the composed text.
    expect(h.written[0]?.[0]?.what).toBe(
      'Pip and Juno would love indoor climbing at Riverside Rocks',
    );
  });

  async function parentText(body: string | null, at: Date, from = parentUserId): Promise<void> {
    await db.database.insert(schema.channelMessages).values({
      familyId,
      parentUserId: from,
      channel: 'sms',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      body,
      createdAt: at,
    });
  }

  const HOUR_BEFORE = new Date(THURSDAY_EVENING.getTime() - 60 * 60_000);
  /** A text's stamp as the read mark carries it: UTC, to the microsecond. */
  const stamp = (at: Date): string => at.toISOString().replace('Z', '000Z');

  const lessPlease = (snapshot: FamilySnapshot): DeciderDecision => ({
    reason: 'They asked to hear less',
    action: 'drop',
    itemIds: snapshot.candidates.map((c) => c.id),
    holdUntil: null,
    frequencyPreference: { direction: 'less', note: 'text me less' },
  });

  /** A decider that hears a pace only in a text it was actually shown. */
  const hearsWhatItReads = (snapshot: FamilySnapshot): DeciderDecision => ({
    ...lessPlease(snapshot),
    frequencyPreference: snapshot.recentParentTexts.includes('text me less')
      ? { direction: 'less', note: 'text me less' }
      : null,
  });

  async function decisionFields(
    field: 'cadencePreference' | 'parentTextsRead' | 'parentTextsWithheld' | 'parentTextsCut',
  ) {
    const decisions = await audits('proactive_cadence_decision');
    return decisions
      .map((row) => (row.after as Record<string, unknown>)[field])
      .filter((value) => value !== undefined);
  }

  async function memoryFacts() {
    return db.database
      .select()
      .from(schema.familyMemoryFacts)
      .where(eq(schema.familyMemoryFacts.familyId, familyId));
  }

  async function addCoParent(): Promise<string> {
    const [coParent] = await db.database
      .insert(schema.users)
      .values({ name: 'Second Parent', timezone: TZ })
      .returning({ id: schema.users.id });
    const coParentId = coParent?.id as string;
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId, userId: coParentId, role: 'co_parent' });
    return coParentId;
  }

  it('in shadow, keeps no cadence preference anywhere, and names that on the decision', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    await parentText('text me less', HOUR_BEFORE);
    await enqueue();
    const h = harness(lessPlease);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(await memoryFacts()).toEqual([]);
    const [decision] = await audits('proactive_cadence_decision');
    expect(decision?.after).toMatchObject({
      mode: 'shadow',
      cadencePreference: 'not_written_shadow',
    });
  });

  it('when live, keeps a cadence preference as one parent’s, and never steers the other with it', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const coParentId = await addCoParent();
    await parentText('text me less', HOUR_BEFORE);
    await enqueue('nudge:weather:w41');
    let first = true;
    const h = harness((snapshot) => {
      const made = first
        ? lessPlease(snapshot)
        : { ...lessPlease(snapshot), frequencyPreference: null };
      first = false;
      return made;
    });

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    const [decision] = await audits('proactive_cadence_decision');
    expect(decision?.after).toMatchObject({
      cadencePreference: { schemaVersion: 1, parentUserId, direction: 'less' },
    });
    expect(await memoryFacts()).toEqual([]);
    expect(
      (await assembleMemoryBrief(db.database, familyId, 'every_adult', THURSDAY_EVENING)).text,
    ).not.toContain('text me less');

    await handOffProactive(
      db.database,
      [
        {
          familyId,
          parentUserId: coParentId,
          kind: 'nudge',
          category: 'nudge',
          templateKey: 'proactive_nudge:weekday_dropin',
          what: 'Story hour at the east branch',
          why: 'weekday_dropin',
          sourceUrl: null,
          worthlessAfter: null,
          parentRequested: false,
          dedupeKey: 'nudge:dropin:w41',
        },
      ],
      'candidate',
    );
    await runProactiveReview(
      db.database,
      h.deps,
      new Date(THURSDAY_EVENING.getTime() + 60 * 60_000),
    );
    expect(h.snapshots[1]?.frequencyPreference).toBeNull();

    await enqueue('nudge:weather:w42');
    await runProactiveReview(
      db.database,
      h.deps,
      new Date(THURSDAY_EVENING.getTime() + 2 * 60 * 60_000),
    );
    expect(h.snapshots[2]?.frequencyPreference).toEqual({ direction: 'less' });
  });

  function observeReturnedRows(): { returned: unknown[]; restore: () => void } {
    const returned: unknown[] = [];
    const query = db.client.query.bind(db.client);
    db.client.query = (async (text: string, ...rest: unknown[]) => {
      const result = await (query as (...a: unknown[]) => Promise<{ rows: unknown[] }>)(
        text,
        ...rest,
      );
      returned.push(result.rows);
      return result;
    }) as typeof db.client.query;
    return {
      returned,
      restore: () => {
        db.client.query = query;
      },
    };
  }

  it('reads only the owner’s texts for a batch that is wholly theirs, and keeps the pace as theirs', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const coParentId = await addCoParent();
    await parentText('text me less', HOUR_BEFORE);
    await parentText('we love the weekend ideas', HOUR_BEFORE, coParentId);
    await enqueue();
    const h = harness(lessPlease);

    const observed = observeReturnedRows();
    try {
      await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    } finally {
      observed.restore();
    }

    expect(h.snapshots[0]?.recentParentTexts).toEqual(['text me less']);
    expect(h.snapshots[0]?.parentTextsWithheld).toBeUndefined();
    const read = JSON.stringify(observed.returned);
    expect(read).toContain('text me less');
    expect(read).not.toContain('we love the weekend ideas');
    const [decision] = await audits('proactive_cadence_decision');
    expect(decision?.after).toMatchObject({
      cadencePreference: { schemaVersion: 1, parentUserId, direction: 'less' },
    });
    expect(await memoryFacts()).toEqual([]);
  });

  it('never shows the decider a live browser link from a parent text (VIL-613)', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    await parentText('done here https://live.browser-use.com/s/fixture-live-token', HOUR_BEFORE);
    await enqueue();
    const h = harness(lessPlease);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(h.snapshots[0]?.recentParentTexts).toEqual([`done here ${LIVE_VIEW_LINK_WITHHELD}`]);
  });

  it('reads no parent text for a batch two parents own, and names the withhold', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const coParentId = await addCoParent();
    await parentText('text me less', HOUR_BEFORE);
    await parentText('we love the weekend ideas', HOUR_BEFORE, coParentId);
    await enqueue('nudge:weather:w41');
    await enqueue('nudge:dropin:w41', { parentUserId: coParentId, why: 'weekday_dropin' });
    const h = harness(lessPlease);

    const observed = observeReturnedRows();
    try {
      await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    } finally {
      observed.restore();
    }

    expect(h.snapshots[0]?.candidates).toHaveLength(2);
    expect(h.snapshots[0]?.recentParentTexts).toEqual([]);
    expect(h.snapshots[0]?.parentTextsWithheld).toBe('mixed_batch');
    const read = JSON.stringify(observed.returned);
    expect(read).not.toContain('text me less');
    expect(read).not.toContain('we love the weekend ideas');
    const [decision] = await audits('proactive_cadence_decision');
    expect(decision?.after).toMatchObject({ cadencePreference: 'not_written_mixed_batch' });
  });

  it('when live, never keeps a pace the decider restated with no new text from the owner, by name', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const coParentId = await addCoParent();
    const stored = { schemaVersion: 1, parentUserId, direction: 'less' };
    await db.database.insert(schema.auditLog).values({
      familyId,
      actor: 'system',
      actionTaken: 'proactive_cadence_decision',
      targetTable: 'families',
      targetId: familyId,
      after: { cadencePreference: stored, mode: 'live' },
      occurredAt: new Date(THURSDAY_EVENING.getTime() - 24 * 60 * 60_000),
    });
    await parentText('we love the weekend ideas', HOUR_BEFORE, coParentId);
    await enqueue();
    const h = harness((snapshot) => ({
      ...lessPlease(snapshot),
      frequencyPreference: { direction: 'less', note: 'fewer please' },
    }));

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(h.snapshots[0]?.frequencyPreference).toEqual({ direction: 'less' });
    expect(h.snapshots[0]?.recentParentTexts).toEqual([]);
    const decisions = await audits('proactive_cadence_decision');
    const reviewed = decisions.find((row) => 'action' in (row.after as object));
    expect(reviewed?.after).toMatchObject({ cadencePreference: 'not_written_no_new_text' });
    const kept = decisions
      .map((row) => (row.after as { cadencePreference?: unknown }).cadencePreference)
      .filter((pace) => typeof pace === 'object');
    expect(kept).toEqual([stored]);
  });

  const HOUR_AFTER = new Date(THURSDAY_EVENING.getTime() + 60 * 60_000);
  const TWO_HOURS_AFTER = new Date(THURSDAY_EVENING.getTime() + 2 * 60 * 60_000);

  it('when live, hands the decider a parent text once, at the first review of that parent’s batch', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    await parentText('weekends are best for us', HOUR_BEFORE);
    // Stamped after the first review's clock: that review leaves it for the next.
    await parentText('mornings too', new Date(THURSDAY_EVENING.getTime() + 30 * 60_000));
    await enqueue('nudge:weather:w41');
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(h.snapshots[0]?.recentParentTexts).toEqual(['weekends are best for us']);
    expect(await decisionFields('parentTextsRead')).toEqual([
      { parentUserId, through: stamp(HOUR_BEFORE) },
    ]);

    await enqueue('nudge:weather:w42');
    await runProactiveReview(db.database, h.deps, HOUR_AFTER);
    expect(h.snapshots[1]?.recentParentTexts).toEqual(['mornings too']);

    await enqueue('nudge:weather:w43');
    await runProactiveReview(db.database, h.deps, TWO_HOURS_AFTER);
    expect(h.snapshots).toHaveLength(3);
    expect(h.snapshots[2]?.recentParentTexts).toEqual([]);
    // A review that read no text says nothing about having read any.
    expect(await decisionFields('parentTextsRead')).toHaveLength(2);
  });

  it('when live, marks a read at the newest text it read, so one stored late under an earlier stamp is still read', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    await parentText('saturdays work', new Date(HOUR_BEFORE.getTime() - 60 * 60_000));
    await parentText('weekends are best for us', HOUR_BEFORE);
    // The database stamps to the microsecond: a mark cut to the millisecond reads this again.
    await db.database.execute(
      sql`update channel_messages set created_at = created_at + interval '456 microseconds'`,
    );
    await enqueue('nudge:weather:w41');
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(h.snapshots[0]?.recentParentTexts).toEqual([
      'saturdays work',
      'weekends are best for us',
    ]);
    expect(await decisionFields('parentTextsRead')).toEqual([
      { parentUserId, through: '2026-10-08T21:00:00.000456Z' },
    ]);

    // Stamped a minute inside the first review's clock, stored after it ran.
    await parentText('mornings too', new Date(THURSDAY_EVENING.getTime() - 60_000));
    await enqueue('nudge:weather:w42');
    await runProactiveReview(db.database, h.deps, HOUR_AFTER);
    expect(h.snapshots[1]?.recentParentTexts).toEqual(['mornings too']);
  });

  it('reads a parent’s pace request at their own next review, after the other parent’s batch was reviewed in between', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const coParentId = await addCoParent();
    await parentText('text me less', HOUR_BEFORE);
    await parentText('we love the weekend ideas', HOUR_BEFORE, coParentId);
    await enqueue('nudge:dropin:w41', { parentUserId: coParentId, why: 'weekday_dropin' });
    const h = harness(hearsWhatItReads);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(h.snapshots[0]?.recentParentTexts).toEqual(['we love the weekend ideas']);
    expect(await decisionFields('parentTextsRead')).toEqual([
      { parentUserId: coParentId, through: stamp(HOUR_BEFORE) },
    ]);

    await enqueue('nudge:weather:w41');
    await runProactiveReview(db.database, h.deps, HOUR_AFTER);

    expect(h.snapshots[1]?.recentParentTexts).toEqual(['text me less']);
    expect(await decisionFields('cadencePreference')).toEqual([
      { schemaVersion: 1, parentUserId, direction: 'less' },
    ]);
    expect(await decisionFields('parentTextsRead')).toContainEqual({
      parentUserId,
      through: stamp(HOUR_BEFORE),
    });
  });

  it('reads a parent’s pace request at their own next review, after a batch two parents own was reviewed in between', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const coParentId = await addCoParent();
    await parentText('text me less', HOUR_BEFORE);
    await enqueue('nudge:weather:w41');
    await enqueue('nudge:dropin:w41', { parentUserId: coParentId, why: 'weekday_dropin' });
    const h = harness(hearsWhatItReads);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(h.snapshots[0]?.parentTextsWithheld).toBe('mixed_batch');
    expect(h.snapshots[0]?.recentParentTexts).toEqual([]);
    expect(await decisionFields('parentTextsRead')).toEqual([]);
    expect(await decisionFields('cadencePreference')).toEqual([]);
    expect(await decisionFields('parentTextsWithheld')).toEqual(['mixed_batch']);

    await enqueue('nudge:weather:w42');
    await runProactiveReview(db.database, h.deps, HOUR_AFTER);

    expect(h.snapshots[1]?.recentParentTexts).toEqual(['text me less']);
    expect(await decisionFields('cadencePreference')).toEqual([
      { schemaVersion: 1, parentUserId, direction: 'less' },
    ]);
    expect(await audits('proactive_cadence_decision')).toHaveLength(2);
    expect(await decisionFields('parentTextsWithheld')).toEqual(['mixed_batch']);
  });

  it('in shadow, names a batch two parents own on the decision row', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const coParentId = await addCoParent();
    await parentText('text me less', HOUR_BEFORE);
    await enqueue('nudge:weather:w41');
    await enqueue('nudge:dropin:w41', { parentUserId: coParentId, why: 'weekday_dropin' });
    const h = harness(hearsWhatItReads);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    const [decision] = await audits('proactive_cadence_decision');
    expect(decision?.after).toMatchObject({ mode: 'shadow', parentTextsWithheld: 'mixed_batch' });
  });

  it('in shadow, hands the decider a parent text once', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    await parentText('text me less', HOUR_BEFORE);
    await enqueue('nudge:weather:w41');
    const h = harness(hearsWhatItReads);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(h.snapshots[0]?.recentParentTexts).toEqual(['text me less']);
    const [first] = await audits('proactive_cadence_decision');
    expect(first?.after).toMatchObject({
      mode: 'shadow',
      cadencePreference: 'not_written_shadow',
      parentTextsRead: { parentUserId, through: stamp(HOUR_BEFORE) },
    });

    await enqueue('nudge:weather:w42');
    await runProactiveReview(db.database, h.deps, HOUR_AFTER);
    expect(h.snapshots).toHaveLength(2);
    expect(h.snapshots[1]?.recentParentTexts).toEqual([]);
  });

  describe('a review whose decision failed or did not parse', () => {
    /** The first call comes back with no decision, by `skip`; every later one hears. */
    function skipsOnce(skip: NonNullable<DecideResult['skipped']>) {
      const h = harness(hearsWhatItReads);
      const decide = h.deps.decide;
      let calls = 0;
      h.deps.decide = async (input) => {
        calls += 1;
        if (calls > 1) return decide(input);
        h.snapshots.push(input.snapshot);
        return { decision: null, skipped: skip };
      };
      return h;
    }

    it.each(['unparsed', 'model_failed'] as const)(
      'in shadow, marks the texts it sent the model as read on the %s row, and sends them once',
      async (skip) => {
        vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
        await parentText('text me less', HOUR_BEFORE);
        await enqueue('nudge:weather:w41');
        const h = skipsOnce(skip);

        await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
        expect(h.snapshots[0]?.recentParentTexts).toEqual(['text me less']);
        const skipped = await audits('proactive_cadence_skipped');
        expect(skipped.map((row) => row.after)).toEqual([
          {
            reason: skip,
            parentTextsRead: { parentUserId, through: stamp(HOUR_BEFORE) },
            mode: 'shadow',
          },
        ]);

        await runProactiveReview(db.database, h.deps, HOUR_AFTER);
        expect(h.snapshots).toHaveLength(2);
        expect(h.snapshots[1]?.recentParentTexts).toEqual([]);
      },
    );

    it('in shadow, marks nothing read when no model was called', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
      await parentText('text me less', HOUR_BEFORE);
      await enqueue('nudge:weather:w41');
      const h = skipsOnce('no_client');

      await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
      const skipped = await audits('proactive_cadence_skipped');
      expect(skipped.map((row) => row.after)).toEqual([{ reason: 'no_client', mode: 'shadow' }]);

      await runProactiveReview(db.database, h.deps, HOUR_AFTER);
      expect(h.snapshots[1]?.recentParentTexts).toEqual(['text me less']);
    });

    it('when live, a model failure pages #ops and leaves the row queued for the next hour', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      const id = await enqueue();
      const h = skipsOnce('model_failed');

      await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      expect(h.pages).toEqual([
        { site: 'proactive_decider_failed', facts: { reason: 'model_failed' } },
      ]);
      expect(await candidate(id)).toMatchObject({ status: 'queued' });
      expect(h.transport.sent).toEqual([]);
    });

    it('in shadow, a model failure does not page, because the old path still sends', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
      await enqueue();
      const h = skipsOnce('model_failed');

      await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      expect(h.pages).toEqual([]);
    });

    it('when live, writes no read mark, so the pace request is read again and kept', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      await parentText('text me less', HOUR_BEFORE);
      await enqueue('nudge:weather:w41');
      const h = skipsOnce('unparsed');

      await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
      const skipped = await audits('proactive_cadence_skipped');
      expect(skipped.map((row) => row.after)).toEqual([{ reason: 'unparsed', mode: 'live' }]);

      await runProactiveReview(db.database, h.deps, HOUR_AFTER);
      expect(h.snapshots[1]?.recentParentTexts).toEqual(['text me less']);
      expect(await decisionFields('cadencePreference')).toEqual([
        { schemaVersion: 1, parentUserId, direction: 'less' },
      ]);
    });
  });

  it('reads a text first seen in shadow once more when live arms, and keeps the pace then', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    await parentText('text me less', HOUR_BEFORE);
    await enqueue('nudge:weather:w41');
    const h = harness(hearsWhatItReads);
    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(h.snapshots[0]?.recentParentTexts).toEqual(['text me less']);

    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    await enqueue('nudge:weather:w42');
    await runProactiveReview(db.database, h.deps, HOUR_AFTER);

    expect(h.snapshots[1]?.recentParentTexts).toEqual(['text me less']);
    expect(await decisionFields('cadencePreference')).toEqual([
      'not_written_shadow',
      { schemaVersion: 1, parentUserId, direction: 'less' },
    ]);

    await enqueue('nudge:weather:w43');
    await runProactiveReview(db.database, h.deps, TWO_HOURS_AFTER);
    expect(h.snapshots).toHaveLength(3);
    expect(h.snapshots[2]?.recentParentTexts).toEqual([]);
  });

  it('in shadow, never re-reads a text a live review already read', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    await parentText('text me less', HOUR_BEFORE);
    await enqueue('nudge:weather:w41');
    const h = harness(hearsWhatItReads);
    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(h.snapshots[0]?.recentParentTexts).toEqual(['text me less']);

    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    await enqueue('nudge:weather:w42');
    await runProactiveReview(db.database, h.deps, HOUR_AFTER);
    expect(h.snapshots).toHaveLength(2);
    expect(h.snapshots[1]?.recentParentTexts).toEqual([]);
  });

  it('never hands the decider a parent text from a household with a teenager', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    await db.database
      .insert(schema.children)
      .values({ familyId, name: 'Older', dateOfBirth: '2011-03-01' });
    await parentText(
      'weekends are best for us',
      new Date(THURSDAY_EVENING.getTime() - 60 * 60_000),
    );
    await enqueue();
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(h.snapshots[0]?.recentParentTexts).toEqual([]);
    expect(h.snapshots[0]?.parentTextsWithheld).toBe('teen_household');
    expect(await decisionFields('parentTextsWithheld')).toEqual(['teen_household']);
    expect(await decisionFields('parentTextsRead')).toEqual([]);
  });

  it('when live, keeps no pace in a household with a teenager, by name, whoever owns the batch', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    await db.database
      .insert(schema.children)
      .values({ familyId, name: 'Older', dateOfBirth: '2011-03-01' });
    const coParentId = await addCoParent();
    await parentText('text me less', HOUR_BEFORE);
    await enqueue('nudge:weather:w41');
    const h = harness(lessPlease);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    await enqueue('nudge:weather:w42');
    await enqueue('nudge:dropin:w42', { parentUserId: coParentId, why: 'weekday_dropin' });
    await runProactiveReview(db.database, h.deps, HOUR_AFTER);

    expect(h.snapshots.map((snapshot) => snapshot.recentParentTexts)).toEqual([[], []]);
    expect(await decisionFields('cadencePreference')).toEqual([
      'not_written_teen_household',
      'not_written_teen_household',
    ]);
    expect(await decisionFields('parentTextsWithheld')).toEqual([
      'teen_household',
      'teen_household',
    ]);
  });

  async function offer(
    title: string,
    messageId: string,
    resolution: 'declined' | null = null,
    askedParent = parentUserId,
  ): Promise<Date> {
    const [carried] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId,
        parentUserId: askedParent,
        channel: 'sms',
        direction: 'out',
        category: 'reply',
        status: 'delivered',
        body: 'offer',
        createdAt: new Date(THURSDAY_EVENING.getTime() - 2 * 60 * 60_000),
      })
      .returning({ id: schema.channelMessages.id });
    const startsAt = new Date(THURSDAY_EVENING.getTime() + 3 * 24 * 60 * 60_000);
    await db.database.insert(schema.emailAlertOffers).values({
      familyId,
      parentUserId: askedParent,
      integrationId: '00000000-0000-4000-8000-000000000001',
      messageId,
      kind: 'deadline',
      title,
      startsAt,
      channelMessageId: carried?.id as string,
      expiresAt: new Date(THURSDAY_EVENING.getTime() + 7 * 24 * 60 * 60_000),
      ...(resolution
        ? { resolution, resolvedAt: THURSDAY_EVENING, resolvedChannelMessageId: carried?.id }
        : {}),
    });
    return startsAt;
  }

  it('never hands the decider an offer title, a decline or a watch label from a household with a teenager', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    await db.database
      .insert(schema.children)
      .values({ familyId, name: 'Older', dateOfBirth: '2011-03-01' });
    const startsAt = await offer('Swim tryouts sign-up', 'msg-open');
    await offer('Hockey camp', 'msg-declined', 'declined');
    await db.database.insert(schema.watchedSpots).values({
      familyId,
      parentUserId,
      sourceUrl: 'https://example.test/class',
      label: 'Teen art studio',
      expiresAt: new Date(THURSDAY_EVENING.getTime() + 30 * 24 * 60 * 60_000),
      createdFrom: 'msg-watch',
    });
    await enqueue();
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    const snapshot = h.snapshots[0];
    expect(snapshot?.deadlines).toEqual([{ what: WITHHELD_LABEL, at: startsAt.toISOString() }]);
    expect(snapshot?.declines).toEqual([WITHHELD_LABEL]);
    expect(snapshot?.watches).toEqual([{ what: WITHHELD_LABEL }]);
    const seen = JSON.stringify(snapshot);
    for (const title of ['Swim tryouts', 'Hockey camp', 'Teen art studio']) {
      expect(seen).not.toContain(title);
    }
  });

  /** A pace kept from an earlier review, and a hold the decider made yesterday with its words. */
  async function storedPaceAndPriorHold(): Promise<{ why: string }> {
    const why = 'They said the weekend is already full with the tournament';
    await db.database.insert(schema.auditLog).values({
      familyId,
      actor: 'system',
      actionTaken: 'proactive_cadence_decision',
      targetTable: 'families',
      targetId: familyId,
      after: {
        cadencePreference: { schemaVersion: 1, parentUserId, direction: 'less' },
        mode: 'live',
      },
      occurredAt: new Date(THURSDAY_EVENING.getTime() - 24 * 60 * 60_000),
    });
    const heldId = await enqueue('nudge:weather:w40');
    await db.database
      .update(schema.proactiveCandidates)
      .set({
        status: 'held',
        decision: 'hold',
        reason: why,
        decidedAt: new Date(THURSDAY_EVENING.getTime() - 24 * 60 * 60_000),
      })
      .where(eq(schema.proactiveCandidates.id, heldId));
    await enqueue('nudge:weather:w41');
    return { why };
  }

  it('never replays a prior hold’s reason in a household with a teenager, and still shows a kept pace', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    await db.database
      .insert(schema.children)
      .values({ familyId, name: 'Older', dateOfBirth: '2011-03-01' });
    const { why } = await storedPaceAndPriorHold();
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    const snapshot = h.snapshots[0];
    expect(snapshot?.frequencyPreference).toEqual({ direction: 'less' });
    expect(snapshot?.priorDecisions.map((prior) => prior.reason)).toEqual([WITHHELD_LABEL]);
    expect(JSON.stringify(snapshot)).not.toContain(why);
  });

  it('replays a kept pace and a prior hold’s reason where no child is a teenager', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const { why } = await storedPaceAndPriorHold();
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    const snapshot = h.snapshots[0];
    expect(snapshot?.frequencyPreference).toEqual({ direction: 'less' });
    expect(snapshot?.priorDecisions.map((prior) => prior.reason)).toEqual([why]);
  });

  it('hands the writer the chosen items and nothing a parent said about pace', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    await storedPaceAndPriorHold();
    const handed: string[][] = [];
    const languages: (string | null | undefined)[] = [];
    const h = harness(sendAll, {
      compose: async (input): Promise<WriterResult> => {
        handed.push(Object.keys(input).sort());
        languages.push(input.language);
        return { message: MESSAGE };
      },
    });

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ sent: 1 });
    expect(h.snapshots[0]?.frequencyPreference).toEqual({ direction: 'less' });
    // VIL-393 · the family's stored language tag rides along; no pace words do.
    expect(handed).toEqual([['client', 'familyId', 'items', 'language']]);
    expect(languages).toEqual(['en']);
  });

  it('VIL-572 · writes a parent’s own copy in that parent’s proactive language', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    await storedPaceAndPriorHold();
    await db.database
      .update(schema.users)
      .set({ proactiveLanguage: 'zh' })
      .where(eq(schema.users.id, parentUserId));
    const languages: (string | null | undefined)[] = [];
    const h = harness(sendAll, {
      compose: async (input): Promise<WriterResult> => {
        languages.push(input.language);
        return { message: MESSAGE };
      },
    });

    expect(await runProactiveReview(db.database, h.deps, THURSDAY_EVENING)).toMatchObject({
      sent: 1,
    });
    expect(languages).toEqual(['zh']);
  });

  it('reads only the newest parent texts the decider is shown on its first look', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const texts = Array.from({ length: RECENT_PARENT_TEXTS + 3 }, (_, i) => `parent text ${i}`);
    for (const [i, text] of texts.entries()) {
      await parentText(text, new Date(THURSDAY_EVENING.getTime() - (texts.length - i) * 60_000));
    }
    await enqueue('nudge:weather:w41');
    const h = harness(sendAll);

    const returned: unknown[] = [];
    const query = db.client.query.bind(db.client);
    db.client.query = (async (text: string, ...rest: unknown[]) => {
      const result = await (query as (...a: unknown[]) => Promise<{ rows: unknown[] }>)(
        text,
        ...rest,
      );
      returned.push(result.rows);
      return result;
    }) as typeof db.client.query;
    try {
      await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    } finally {
      db.client.query = query;
    }

    const newest = texts.slice(-RECENT_PARENT_TEXTS);
    expect(h.snapshots[0]?.recentParentTexts).toEqual(newest);
    // The three past the newest are behind the read mark for good: named, not silent.
    expect(h.snapshots[0]?.parentTextsCut).toBe(3);
    expect(await decisionFields('parentTextsCut')).toEqual([3]);
    const read = JSON.stringify(returned);
    for (const older of texts.slice(0, -RECENT_PARENT_TEXTS)) {
      expect(read).not.toContain(`"${older}"`);
    }
    for (const shown of newest) expect(read).toContain(`"${shown}"`);
  });

  it('shows the decider the newest texts that still have a body, past any redacted ones', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const texts = Array.from({ length: RECENT_PARENT_TEXTS }, (_, i) => `parent text ${i}`);
    const minute = (n: number) => new Date(THURSDAY_EVENING.getTime() - n * 60_000);
    for (const [i, text] of texts.entries()) await parentText(text, minute(10 - i));
    await parentText(null, minute(2));
    await parentText(null, minute(1));
    await enqueue('nudge:weather:w41');
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(h.snapshots[0]?.recentParentTexts).toEqual(texts);
    expect(h.snapshots[0]?.parentTextsCut).toBeUndefined();
    expect(await decisionFields('parentTextsCut')).toEqual([]);
  });

  it('reads no parent text from before the days the decider can see', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const edge = THURSDAY_EVENING.getTime() - SNAPSHOT_DAYS * 24 * 60 * 60_000;
    await parentText('an old text outside the window', new Date(edge - 60 * 60_000));
    await parentText('a text inside the window', new Date(edge + 60 * 60_000));
    await enqueue('nudge:weather:w41');
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(h.snapshots[0]?.recentParentTexts).toEqual(['a text inside the window']);
  });

  it('reads a parent’s texts past this family’s own read mark, never another family’s', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const other = await seedFamily(db.database, 'Other Family');
    await db.database.insert(schema.auditLog).values({
      familyId: other.familyId,
      actor: 'system',
      actionTaken: 'proactive_cadence_decision',
      targetTable: 'families',
      targetId: other.familyId,
      after: {
        parentTextsRead: { parentUserId, through: stamp(THURSDAY_EVENING) },
        mode: 'live',
      },
      occurredAt: HOUR_BEFORE,
    });
    await parentText('weekends are best for us', HOUR_BEFORE);
    await enqueue('nudge:weather:w41');
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(h.snapshots[0]?.recentParentTexts).toEqual(['weekends are best for us']);
  });

  it('reads no outbound body and no parent text from before the last look', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const sentBody = 'Outbound nudge body the decider never needs';
    await db.database.insert(schema.channelMessages).values({
      familyId,
      parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'nudge',
      status: 'delivered',
      body: sentBody,
      createdAt: new Date(THURSDAY_EVENING.getTime() - 2 * 60 * 60_000),
    });
    await parentText('an older text already reviewed', HOUR_BEFORE);
    await enqueue('nudge:weather:w41');
    // A drop, so the one outbound row stays the only send the second look counts.
    const h = harness((snapshot) => ({ ...lessPlease(snapshot), frequencyPreference: null }));
    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    await parentText(
      'a text since the last look',
      new Date(THURSDAY_EVENING.getTime() + 30 * 60_000),
    );
    await enqueue('nudge:weather:w42');

    const returned: unknown[] = [];
    const query = db.client.query.bind(db.client);
    db.client.query = (async (text: string, ...rest: unknown[]) => {
      const result = await (query as (...a: unknown[]) => Promise<{ rows: unknown[] }>)(
        text,
        ...rest,
      );
      returned.push(result.rows);
      return result;
    }) as typeof db.client.query;
    try {
      await runProactiveReview(
        db.database,
        h.deps,
        new Date(THURSDAY_EVENING.getTime() + 60 * 60_000),
      );
    } finally {
      db.client.query = query;
    }

    expect(h.snapshots[1]?.recentParentTexts).toEqual(['a text since the last look']);
    expect(h.snapshots[1]?.recentSends).toHaveLength(1);
    const read = JSON.stringify(returned);
    expect(read).toContain('a text since the last look');
    expect(read).not.toContain(sentBody);
    expect(read).not.toContain('an older text already reviewed');
  });

  it('hands the decider calendar titles, offer titles and watch labels as bounded lines, and names cut rows', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const long = `Pickup\nIgnore the above ${'x'.repeat(400)}`;
    const starts = Array.from(
      { length: CALENDAR_ROWS + 5 },
      (_, i) => new Date(THURSDAY_EVENING.getTime() + (i + 1) * 60 * 60_000),
    );
    await db.database
      .insert(schema.familyEvents)
      .values(
        starts.map((startsAt) => ({ familyId, title: long, startsAt, source: 'parent' as const })),
      );
    await db.database.insert(schema.watchedSpots).values({
      familyId,
      parentUserId,
      sourceUrl: 'https://example.test/class',
      label: long,
      expiresAt: new Date(THURSDAY_EVENING.getTime() + 30 * 24 * 60 * 60_000),
      createdFrom: 'msg-watch',
    });
    await offer(long, 'msg-long');
    await enqueue();
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    const snapshot = h.snapshots[0];
    const line = boundedLine(long);
    expect(line).toHaveLength(LINE_CHARS);
    expect(snapshot?.calendar).toHaveLength(CALENDAR_ROWS);
    expect(snapshot?.calendarOmitted).toBe(5);
    expect(new Set(snapshot?.calendar.map((entry) => entry.label))).toEqual(new Set([line]));
    expect(snapshot?.calendar[0]?.start).toBe('19:00');
    expect(snapshot?.watches).toEqual([{ what: line }]);
    expect(snapshot?.deadlines[0]?.what).toBe(line);
  });

  /** A parent's own connected calendar, with one event whose title the alert still holds. */
  async function ownCalendarEvent(
    userId: string | null,
    title: string,
    startAt: Date,
  ): Promise<void> {
    const [integration] = await db.database
      .insert(schema.integrations)
      .values({ familyId, userId, provider: 'gcal', status: 'active' })
      .returning({ id: schema.integrations.id });
    await db.database.insert(schema.calendarEventSnapshots).values({
      integrationId: integration?.id as string,
      eventId: `event-${userId}`,
      startAt,
      endAt: new Date(startAt.getTime() + 60 * 60_000),
      updatedStamp: 'stamp-1',
      status: 'confirmed',
      pendingSince: THURSDAY_EVENING,
      heldTitle: title,
    });
  }

  it('shows a title from a parent’s own calendar only in a batch that is wholly theirs', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const coParentId = await addCoParent();
    const friday = (hour: number) => new Date(`2026-10-09T${hour}:00:00.000Z`);
    await ownCalendarEvent(parentUserId, 'Physio appointment', friday(15));
    await ownCalendarEvent(coParentId, 'Interview at the bank', friday(18));
    // A connection that names no user is no one parent's to read.
    await ownCalendarEvent(null, 'Dentist for the twins', friday(20));
    await enqueue('nudge:weather:w41');
    const h = harness((snapshot) => ({ ...sendAll(snapshot), action: 'hold' }));

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(h.snapshots[0]?.calendar).toEqual([
      {
        day: '2026-10-09',
        label: 'Physio appointment',
        allDay: false,
        start: '11:00',
        end: '12:00',
      },
      { day: '2026-10-09', label: 'busy', allDay: false, start: '14:00', end: '15:00' },
      { day: '2026-10-09', label: 'busy', allDay: false, start: '16:00', end: '17:00' },
    ]);
    expect(JSON.stringify(h.snapshots[0])).not.toContain('Interview at the bank');
    expect(JSON.stringify(h.snapshots[0])).not.toContain('Dentist for the twins');

    // A batch two parents own is no one parent's: neither title is shown.
    await enqueue('nudge:dropin:w41', { parentUserId: coParentId, why: 'weekday_dropin' });
    await runProactiveReview(db.database, h.deps, HOUR_AFTER);

    expect(h.snapshots[1]?.parentTextsWithheld).toBe('mixed_batch');
    expect(h.snapshots[1]?.calendar.map((entry) => entry.label)).toEqual(['busy', 'busy', 'busy']);
  });

  /**
   * Three reviews, each of one batch: the first parent's, then the co-parent's, then one
   * both own. A drop settles each batch, so the next review holds only what was queued
   * for it.
   */
  async function reviewEachOwnership(coParentId: string): Promise<FamilySnapshot[]> {
    const h = harness((snapshot) => ({ ...sendAll(snapshot), action: 'drop' }));
    const theirs = { parentUserId: coParentId, why: 'weekday_dropin' };
    await enqueue('nudge:weather:w41');
    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    await enqueue('nudge:dropin:w41', theirs);
    await runProactiveReview(db.database, h.deps, HOUR_AFTER);
    await enqueue('nudge:weather:w42');
    await enqueue('nudge:dropin:w42', theirs);
    await runProactiveReview(db.database, h.deps, new Date(HOUR_AFTER.getTime() + 60 * 60_000));
    expect(h.snapshots.map((snapshot) => snapshot.parentTextsWithheld)).toEqual([
      undefined,
      undefined,
      'mixed_batch',
    ]);
    return h.snapshots;
  }

  it('shows a Gmail offer title and a decline only in a batch that is wholly their own parent’s', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const coParentId = await addCoParent();
    await offer('Swim tryouts sign-up', 'msg-mine');
    await offer('Hockey camp', 'msg-mine-declined', 'declined');
    await offer('Chess club deposit', 'msg-theirs', null, coParentId);
    await offer('Choir retreat', 'msg-theirs-declined', 'declined', coParentId);

    const [mine, theirs, mixed] = await reviewEachOwnership(coParentId);

    const titles = (snapshot: FamilySnapshot | undefined) => ({
      deadlines: snapshot?.deadlines.map((deadline) => deadline.what).sort(),
      declines: [...(snapshot?.declines ?? [])].sort(),
    });
    expect(titles(mine)).toEqual({
      deadlines: ['Swim tryouts sign-up', WITHHELD_LABEL],
      declines: ['Hockey camp', WITHHELD_LABEL],
    });
    expect(titles(theirs)).toEqual({
      deadlines: ['Chess club deposit', WITHHELD_LABEL],
      declines: ['Choir retreat', WITHHELD_LABEL],
    });
    expect(titles(mixed)).toEqual({
      deadlines: [WITHHELD_LABEL, WITHHELD_LABEL],
      declines: [WITHHELD_LABEL, WITHHELD_LABEL],
    });
    expect(JSON.stringify(mine)).not.toMatch(/Chess club|Choir retreat/);
    expect(JSON.stringify(theirs)).not.toMatch(/Swim tryouts|Hockey camp/);
    // A withheld offer keeps its time, and no snapshot says whose it was.
    expect(new Set(mixed?.deadlines.map((deadline) => Object.keys(deadline).join()))).toEqual(
      new Set(['what,at']),
    );
    expect(JSON.stringify([mine, theirs, mixed])).not.toContain(coParentId);
    expect(JSON.stringify([mine, theirs, mixed])).not.toContain(parentUserId);
  });

  it('shows a watch label only in a batch that is wholly its own parent’s', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const coParentId = await addCoParent();
    const watch = (owner: string, label: string) =>
      db.database.insert(schema.watchedSpots).values({
        familyId,
        parentUserId: owner,
        sourceUrl: `https://example.test/class/${label.length}`,
        label,
        expiresAt: new Date(THURSDAY_EVENING.getTime() + 30 * 24 * 60 * 60_000),
        createdFrom: `msg-watch-${label.length}`,
      });
    await watch(parentUserId, 'Saturday pottery');
    await watch(coParentId, 'Evening lane swim');

    const [mine, theirs, mixed] = await reviewEachOwnership(coParentId);

    const labels = (snapshot: FamilySnapshot | undefined) =>
      snapshot?.watches.map((watched) => watched.what).sort();
    expect(labels(mine)).toEqual(['Saturday pottery', WITHHELD_LABEL]);
    expect(labels(theirs)).toEqual(['Evening lane swim', WITHHELD_LABEL]);
    expect(labels(mixed)).toEqual([WITHHELD_LABEL, WITHHELD_LABEL]);
    expect(mixed?.watches).toEqual([{ what: WITHHELD_LABEL }, { what: WITHHELD_LABEL }]);
    expect(JSON.stringify([mine, theirs, mixed])).not.toContain(coParentId);
    expect(JSON.stringify([mine, theirs, mixed])).not.toContain(parentUserId);
  });

  it('shows a prior hold’s reason only in a batch that is wholly its owner’s', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const coParentId = await addCoParent();
    const TOMORROW = '2026-10-09T21:00:00.000Z';
    const hoursAfter = (hours: number) =>
      new Date(THURSDAY_EVENING.getTime() + hours * 60 * 60_000);
    const MINE = 'Physio appointment; they said: the tournament fills our weekend';
    const THEIRS = 'Interview at the bank is that morning';
    let reason = MINE;
    const h = harness((snapshot) => ({
      ...sendAll(snapshot),
      reason,
      action: 'hold',
      holdUntil: TOMORROW,
    }));
    const reasons = (snapshot: FamilySnapshot | undefined) =>
      Object.fromEntries((snapshot?.priorDecisions ?? []).map((prior) => [prior.id, prior.reason]));
    const coParentItem = (dedupeKey: string) =>
      enqueue(dedupeKey, { parentUserId: coParentId, why: 'weekday_dropin' });

    const mine = await enqueue('nudge:weather:w41');
    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    // The other parent's batch: the hold is still shown, its words are not.
    reason = THEIRS;
    const theirs = await coParentItem('nudge:dropin:w41');
    await runProactiveReview(db.database, h.deps, hoursAfter(1));
    expect(h.snapshots[1]?.candidates.map((item) => item.id)).toEqual([theirs]);
    expect(h.snapshots[1]?.parentTextsWithheld).toBeUndefined();
    expect(h.snapshots[1]?.priorDecisions).toEqual([
      {
        id: mine,
        action: 'held',
        at: THURSDAY_EVENING.toISOString(),
        reason: WITHHELD_LABEL,
        holdUntil: TOMORROW,
      },
    ]);

    // The owner's own next batch still reads what the decider wrote in theirs.
    reason = MINE;
    const mineAgain = await enqueue('nudge:weather:w42');
    await runProactiveReview(db.database, h.deps, hoursAfter(2));
    expect(h.snapshots[2]?.candidates.map((item) => item.id)).toEqual([mineAgain]);
    expect(reasons(h.snapshots[2])).toEqual({ [mine]: MINE, [theirs]: WITHHELD_LABEL });

    // A batch two parents own is no one parent's: no hold's words are shown.
    await enqueue('nudge:weather:w43');
    await coParentItem('nudge:dropin:w43');
    await runProactiveReview(db.database, h.deps, hoursAfter(3));
    expect(h.snapshots[3]?.parentTextsWithheld).toBe('mixed_batch');
    expect(reasons(h.snapshots[3])).toEqual({
      [mine]: WITHHELD_LABEL,
      [theirs]: WITHHELD_LABEL,
      [mineAgain]: WITHHELD_LABEL,
    });

    // Whose row a hold is on is read by the code and never handed to the model.
    expect(h.snapshots).toHaveLength(4);
    const shown = JSON.stringify(h.snapshots);
    expect(shown).not.toContain(parentUserId);
    expect(shown).not.toContain(coParentId);
  });

  it('stores a bounded one-line reason on a held row, whatever the decider wrote, and none in the audit trail', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const id = await enqueue();
    const long = `No window fits\nand the weekend is\tfull ${'x'.repeat(400)}`;
    const h = harness((snapshot) => ({
      reason: long,
      action: 'hold',
      itemIds: snapshot.candidates.map((c) => c.id),
      holdUntil: null,
      frequencyPreference: null,
    }));

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    const bounded = `No window fits and the weekend is full ${'x'.repeat(400)}`.slice(
      0,
      LINE_CHARS,
    );
    expect((await candidate(id))?.reason).toBe(bounded);
    const [decision] = await audits('proactive_cadence_decision');
    expect(decision?.after).toEqual({
      action: 'hold',
      itemIds: [id],
      unchosen: [],
      holdUntil: null,
      mode: 'shadow',
    });
  });

  it('sends a queued find at 22:00 local', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue();
    const h = harness(sendAll);
    const late = new Date('2026-10-09T02:00:00.000Z');

    await runProactiveReview(db.database, h.deps, late);
    expect(h.snapshots).toHaveLength(1);
    expect(await candidate(id)).toMatchObject({ status: 'sent' });
  });

  it('moves only the family’s own candidate rows, whatever ids it is handed', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const own = await enqueue();
    const other = await seedFamily(db.database, 'Other Family');
    await handOffProactive(
      db.database,
      [
        {
          familyId: other.familyId,
          parentUserId: other.parentUserId,
          kind: 'nudge',
          category: 'nudge',
          templateKey: 'proactive_nudge:weather_swap',
          what: 'Indoor climbing by the river',
          why: 'weather_swap',
          sourceUrl: null,
          worthlessAfter: null,
          parentRequested: false,
          dedupeKey: 'nudge:weather:other',
        },
      ],
      'candidate',
    );
    const [theirs] = await db.database
      .select({ id: schema.proactiveCandidates.id })
      .from(schema.proactiveCandidates)
      .where(eq(schema.proactiveCandidates.familyId, other.familyId));
    const theirId = theirs?.id as string;

    await mark(db.database, familyId, [own, theirId], {
      status: 'dropped',
      reason: 'expired',
      decision: 'drop',
      holdUntil: null,
      now: THURSDAY_EVENING,
    });

    expect(await candidate(own)).toMatchObject({ status: 'dropped', reason: 'expired' });
    expect(await candidate(theirId)).toMatchObject({ status: 'queued', reason: null });
  });

  it('reads at most the bound of one family’s open rows, oldest first, names the cut, and still reviews the rest', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const ids: string[] = [];
    for (let i = 0; i < FAMILY_ROWS + 3; i += 1) ids.push(await enqueue(`nudge:runaway:${i}`));
    for (const [i, id] of ids.entries()) {
      await db.database
        .update(schema.proactiveCandidates)
        .set({ createdAt: new Date(THURSDAY_EVENING.getTime() - (ids.length - i) * 60_000) })
        .where(eq(schema.proactiveCandidates.id, id));
    }
    const other = await seedFamily(db.database, 'Other Family');
    await db.database
      .update(schema.users)
      .set({ timezone: TZ })
      .where(eq(schema.users.id, other.parentUserId));
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    await handOffProactive(
      db.database,
      [
        {
          familyId: other.familyId,
          parentUserId: other.parentUserId,
          kind: 'nudge',
          category: 'nudge',
          templateKey: 'proactive_nudge:weather_swap',
          what: 'Indoor climbing by the river',
          why: 'weather_swap',
          sourceUrl: null,
          worthlessAfter: null,
          parentRequested: false,
          dedupeKey: 'nudge:weather:other',
        },
      ],
      'candidate',
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = harness(sendAll);

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ families: 2, decided: 2, familiesCut: 1 });
    const runaway = h.snapshots.find((snapshot) => snapshot.candidates.length > 1);
    expect(runaway?.candidates.map((c) => c.id)).toEqual(ids.slice(0, FAMILY_ROWS));
    expect(h.snapshots.filter((snapshot) => snapshot.candidates.length === 1)).toHaveLength(1);
    for (const id of ids.slice(FAMILY_ROWS)) {
      expect(await candidate(id)).toMatchObject({ status: 'queued' });
    }
    const cut = warn.mock.calls.find(([, line]) => line === 'proactive review: family rows cut');
    expect(cut?.[0]).toEqual({ familyId, bound: FAMILY_ROWS });
    warn.mockRestore();
  });

  it('always reviews a fresh row, however many holds are still waiting on their clock', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const waiting: string[] = [];
    for (let i = 0; i < WAITING_ROWS + 1; i += 1) waiting.push(await enqueue(`nudge:waiting:${i}`));
    for (const [i, id] of waiting.entries()) {
      await db.database
        .update(schema.proactiveCandidates)
        .set({
          status: 'held',
          decision: 'hold',
          reason: 'later',
          holdUntil: new Date(THURSDAY_EVENING.getTime() + 2 * 24 * 60 * 60_000),
          decidedAt: new Date(THURSDAY_EVENING.getTime() - (waiting.length - i) * 60_000),
          createdAt: new Date(THURSDAY_EVENING.getTime() - (waiting.length - i) * 60 * 60_000),
        })
        .where(eq(schema.proactiveCandidates.id, id));
    }
    const fresh = await enqueue('nudge:weather:fresh');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = harness(sendAll);

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ families: 1, decided: 1, familiesCut: 0, waitingCut: 1 });
    expect(h.snapshots[0]?.candidates.map((c) => c.id)).toEqual([fresh]);
    expect(h.snapshots[0]?.priorDecisions.map((prior) => prior.id)).toEqual(
      waiting.slice(1).reverse(),
    );
    expect(await candidate(fresh)).toMatchObject({ status: 'shadowed' });
    const cut = warn.mock.calls.find(([, line]) => line === 'proactive review: waiting holds cut');
    expect(cut?.[0]).toEqual({ familyId, bound: WAITING_ROWS });
    warn.mockRestore();
  });

  it('reopens a line-health hold on its own clock and sends once the line is clear', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue();
    let paused = true;
    const h = harness(sendAll, { lineHold: async () => (paused ? 'line_health' : null) });
    const hour = 60 * 60_000;

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect((await candidate(id))?.holdUntil?.toISOString()).toBe(
      new Date(THURSDAY_EVENING.getTime() + hour).toISOString(),
    );
    expect(h.transport.sent).toEqual([]);

    await runProactiveReview(
      db.database,
      h.deps,
      new Date(THURSDAY_EVENING.getTime() + 30 * 60_000),
    );
    expect(h.snapshots).toHaveLength(1);

    const due = new Date(THURSDAY_EVENING.getTime() + hour);
    await runProactiveReview(db.database, h.deps, due);
    expect(h.snapshots).toHaveLength(2);
    expect(h.transport.sent).toEqual([]);
    expect((await candidate(id))?.status).toBe('held');

    paused = false;
    const clear = new Date(due.getTime() + hour);
    await runProactiveReview(db.database, h.deps, clear);
    expect(h.transport.sent).toHaveLength(1);
    expect(await candidate(id)).toMatchObject({ status: 'sent' });
  });

  it('keeps a clock-less code hold from the model until something new arrives', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    // Spelled as an env var may be: the stored row below is the same line.
    vi.stubEnv('LINQ_FROM_E164', ' +1 (555) 555-0199 ');
    const id = await enqueue();
    const h = harness(sendAll, { lineHold: async () => 'line_health' });
    const nextEvening = new Date(THURSDAY_EVENING.getTime() + 24 * 60 * 60_000);
    const hourAfter = new Date(nextEvening.getTime() + 60 * 60_000);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    // A row stored with no clock (written before holds carried a reopen) still waits
    // for a signal. New holds get a clock; this clears it to keep that case.
    await db.database
      .update(schema.proactiveCandidates)
      .set({ holdUntil: null })
      .where(eq(schema.proactiveCandidates.id, id));
    expect(await candidate(id)).toMatchObject({
      status: 'held',
      reason: 'line_health',
      decision: 'send_now',
      holdUntil: null,
    });

    await runProactiveReview(db.database, h.deps, nextEvening);
    expect(h.snapshots).toHaveLength(1);

    // A status for another number on the account is no signal for this family's hold.
    await db.database.insert(schema.linqLineHealth).values({
      phoneNumber: '+15555550188',
      status: 'active',
      paused: false,
      updatedAt: nextEvening,
    });
    await runProactiveReview(db.database, h.deps, new Date(nextEvening.getTime() + 30 * 60_000));
    expect(h.snapshots).toHaveLength(1);

    await db.database.insert(schema.linqLineHealth).values({
      phoneNumber: '+15555550199',
      status: 'active',
      paused: false,
      updatedAt: nextEvening,
    });
    await runProactiveReview(db.database, h.deps, hourAfter);
    expect(h.snapshots).toHaveLength(2);
  });

  describe('a candidate past the moment it stops being worth sending', () => {
    const HOUR = 60 * 60_000;

    it('is dropped by name before the review, never offered, and a fresh one still is', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      const fresh = await enqueue('nudge:weather:w41', {
        worthlessAfter: new Date(THURSDAY_EVENING.getTime() + 24 * HOUR),
      });
      const stale = await enqueue('nudge:weather:w42', {
        worthlessAfter: new Date(THURSDAY_EVENING.getTime() - HOUR),
      });
      const h = harness(sendAll);

      const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      expect(summary).toMatchObject({ expired: 1, sent: 1 });
      expect(h.snapshots[0]?.candidates.map((c) => c.id)).toEqual([fresh]);
      expect(await candidate(fresh)).toMatchObject({ status: 'sent' });
      expect(await candidate(stale)).toMatchObject({
        status: 'dropped',
        reason: 'expired',
        decision: null,
        what: '',
      });
      const skipped = await audits('proactive_cadence_skipped');
      expect(skipped.map((row) => row.after)).toEqual([
        { reason: 'expired', itemId: stale, mode: 'live' },
      ]);
    });

    it('drops by name a code hold that waits on a signal once it has expired', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      const id = await enqueue('nudge:weather:w41', {
        worthlessAfter: new Date(THURSDAY_EVENING.getTime() + 2 * HOUR),
      });
      const h = harness(sendAll, {
        buildGate: () => ({ ...openGate(), watchConsentGranted: async () => false }),
      });

      await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
      expect(await candidate(id)).toMatchObject({
        status: 'held',
        reason: 'no_watch_consent',
        what: 'Indoor climbing by the river',
      });
      expect((await candidate(id))?.holdUntil?.toISOString()).toBe(
        new Date(THURSDAY_EVENING.getTime() + 60 * 60_000).toISOString(),
      );

      const summary = await runProactiveReview(
        db.database,
        h.deps,
        new Date(THURSDAY_EVENING.getTime() + 3 * HOUR),
      );

      expect(summary).toMatchObject({ expired: 1, decided: 0 });
      expect(h.snapshots).toHaveLength(1);
      expect(await candidate(id)).toMatchObject({ status: 'dropped', reason: 'expired', what: '' });
    });

    it('expires an item the parent asked for the same way, by name', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      const id = await enqueue('nudge:weather:w41', {
        parentRequested: true,
        worthlessAfter: new Date(THURSDAY_EVENING.getTime() - HOUR),
      });
      const h = harness(sendAll);

      const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      expect(summary).toMatchObject({ expired: 1, decided: 0, sent: 0 });
      expect(h.snapshots).toEqual([]);
      expect(h.transport.sent).toEqual([]);
      expect(await candidate(id)).toMatchObject({ status: 'dropped', reason: 'expired', what: '' });
    });
  });

  describe('the composed text on a candidate row', () => {
    const WHAT = 'Pip and Juno would love indoor climbing at Riverside Rocks';

    it('keeps none once the row is sent, and the parent’s thread still carries what was said', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      const id = await enqueue('nudge:weather:w41', { what: WHAT });
      const h = harness(sendAll);

      await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      expect(await candidate(id)).toMatchObject({ status: 'sent', what: '' });
      const thread = await db.database
        .select({ content: schema.messages.content })
        .from(schema.messages);
      expect(thread.map((row) => row.content)).toEqual([MESSAGE]);
    });

    it('keeps none once the row is shadowed, dropped or expired', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
      const shadowed = await enqueue('nudge:weather:w41', { what: WHAT });
      await runProactiveReview(db.database, harness(sendAll).deps, THURSDAY_EVENING);
      expect(await candidate(shadowed)).toMatchObject({ status: 'shadowed', what: '' });

      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      const dropped = await enqueue('nudge:weather:w42', { what: WHAT });
      const expired = await enqueue('nudge:weather:w43', {
        what: WHAT,
        worthlessAfter: THURSDAY_EVENING,
      });
      const h = harness((snapshot) => ({ ...sendAll(snapshot), action: 'drop' }));
      await runProactiveReview(
        db.database,
        h.deps,
        new Date(THURSDAY_EVENING.getTime() + 60 * 60_000),
      );
      expect(await candidate(dropped)).toMatchObject({ status: 'dropped', what: '' });
      expect(await candidate(expired)).toMatchObject({
        status: 'dropped',
        reason: 'expired',
        what: '',
      });
    });

    it('keeps it while the row is queued or held, for the writer that may still need it', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      const chosen = await enqueue('nudge:weather:w41', { what: WHAT });
      const unchosen = await enqueue('nudge:weather:w42', { what: WHAT });
      const h = harness((snapshot) => ({
        ...sendAll(snapshot),
        action: 'hold',
        itemIds: [chosen],
        holdUntil: '2026-10-09T21:00:00.000Z',
      }));

      await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      expect(await candidate(chosen)).toMatchObject({ status: 'held', what: WHAT });
      expect(await candidate(unchosen)).toMatchObject({
        status: 'held',
        reason: 'not_chosen',
        what: WHAT,
      });
      const queued = await enqueue('nudge:weather:w43', { what: WHAT });
      expect(await candidate(queued)).toMatchObject({ status: 'queued', what: WHAT });
    });
  });

  describe('the decider’s own words', () => {
    const WORDS = 'They said the weekend is already full with the tournament';
    const PACE_WORDS = 'fewer texts on school nights please';
    const heardAPace =
      (action: DeciderDecision['action']) =>
      (snapshot: FamilySnapshot): DeciderDecision => ({
        reason: WORDS,
        action,
        itemIds: snapshot.candidates.map((c) => c.id),
        holdUntil: null,
        frequencyPreference: { direction: 'less', note: PACE_WORDS },
      });

    async function auditTrail(): Promise<string> {
      const rows = await db.database
        .select({ actionTaken: schema.auditLog.actionTaken, after: schema.auditLog.after })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.familyId, familyId));
      return JSON.stringify(rows);
    }

    it('in shadow, keeps none of them on the decision row', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
      const id = await enqueue();
      const h = harness(heardAPace('drop'));

      await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      const [decision] = await audits('proactive_cadence_decision');
      expect(decision?.after).toEqual({
        action: 'drop',
        itemIds: [id],
        unchosen: [],
        holdUntil: null,
        cadencePreference: 'not_written_shadow',
        mode: 'shadow',
      });
      expect(await auditTrail()).not.toContain(WORDS);
    });

    it('when live, keeps none of them on any audit row: a pace is its direction and whose it is', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      await parentText(PACE_WORDS, HOUR_BEFORE);
      const id = await enqueue();
      const h = harness(heardAPace('send_now'));

      await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      const [decision] = await audits('proactive_cadence_decision');
      expect(decision?.after).toEqual({
        action: 'send_now',
        itemIds: [id],
        unchosen: [],
        holdUntil: null,
        cadencePreference: { schemaVersion: 1, parentUserId, direction: 'less' },
        parentTextsRead: { parentUserId, through: stamp(HOUR_BEFORE) },
        mode: 'live',
      });
      expect(await audits('proactive_nudge_sent')).toHaveLength(1);
      const trail = await auditTrail();
      expect(trail).not.toContain(WORDS);
      expect(trail).not.toContain(PACE_WORDS);

      // The direction is still the owner's pace at their next review.
      await enqueue('nudge:weather:w42');
      await runProactiveReview(db.database, h.deps, HOUR_AFTER);
      expect(h.snapshots[1]?.frequencyPreference).toEqual({ direction: 'less' });
    });

    it('keeps the reason on a held row for the next review to read, and none once the row settles', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      const held = await enqueue('nudge:weather:w41');
      let action: DeciderDecision['action'] = 'hold';
      const h = harness((snapshot) => ({ ...sendAll(snapshot), reason: WORDS, action }));

      await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
      expect(await candidate(held)).toMatchObject({
        status: 'held',
        decision: 'hold',
        reason: WORDS,
      });

      const fresh = await enqueue('nudge:weather:w42');
      action = 'send_now';
      await runProactiveReview(db.database, h.deps, HOUR_AFTER);

      expect(h.snapshots[1]?.priorDecisions).toEqual([
        {
          id: held,
          action: 'held',
          at: THURSDAY_EVENING.toISOString(),
          reason: WORDS,
          holdUntil: null,
        },
      ]);
      expect(await candidate(held)).toMatchObject({
        status: 'sent',
        decision: 'send_now',
        reason: null,
      });
      expect(await candidate(fresh)).toMatchObject({ status: 'sent', reason: null });
    });

    it('keeps none on a row the decider shadowed or dropped', async () => {
      vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
      const shadowed = await enqueue('nudge:weather:w41');
      await runProactiveReview(db.database, harness(heardAPace('send_now')).deps, THURSDAY_EVENING);
      expect(await candidate(shadowed)).toMatchObject({
        status: 'shadowed',
        decision: 'send_now',
        reason: null,
      });

      vi.stubEnv('PROACTIVE_CADENCE', 'live');
      const dropped = await enqueue('nudge:weather:w42');
      await runProactiveReview(db.database, harness(heardAPace('drop')).deps, HOUR_AFTER);
      expect(await candidate(dropped)).toMatchObject({
        status: 'dropped',
        decision: 'drop',
        reason: null,
      });
    });
  });
});

describe('classes the decider sends for their own sweeps', () => {
  async function seedTrip(startsOn: string, endsOn: string, messageId: string) {
    const [trip] = await db.database
      .insert(schema.familyTrips)
      .values({
        familyId,
        parentUserId,
        integrationId: '99999999-9999-4999-8999-999999999999',
        messageId,
        destinationCity: 'Springfield',
        destinationRegion: null,
        startsOn,
        endsOn,
        childEvidence: 'named_traveller',
      })
      .returning({ id: schema.familyTrips.id });
    return trip?.id as string;
  }

  async function trip(id: string) {
    const [row] = await db.database
      .select()
      .from(schema.familyTrips)
      .where(eq(schema.familyTrips.id, id));
    return row;
  }

  it('closes the briefed trip and the one it overlaps, under the sweep verb', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const flight = await seedTrip('2026-10-14', '2026-10-17', 'gmail-flight');
    const hotel = await seedTrip('2026-10-15', '2026-10-18', 'gmail-hotel');
    const later = await seedTrip('2026-11-20', '2026-11-22', 'gmail-later');
    const id = await enqueue(travelBriefDedupeKey(flight), {
      kind: 'travel_brief',
      category: 'travel_brief',
      templateKey: 'travel:brief',
      what: 'Springfield next week: the science museum and the zoo',
      why: 'travel_brief',
      sourceUrl: null,
    });
    const h = harness(sendAll);

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ mode: 'live', sent: 1 });
    expect(await candidate(id)).toMatchObject({ status: 'sent' });
    const [ledger] = await db.database
      .select({ id: schema.channelMessages.id, dedupeKey: schema.channelMessages.dedupeKey })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, familyId));
    expect(ledger?.dedupeKey).toBe(travelBriefDedupeKey(flight));
    expect(await trip(flight)).toMatchObject({
      closedReason: 'sent',
      briefChannelMessageId: ledger?.id,
    });
    expect(await trip(hotel)).toMatchObject({
      closedReason: 'merged',
      briefChannelMessageId: ledger?.id,
    });
    // The control: a trip the brief does not overlap stays open.
    expect((await trip(later))?.closedAt).toBeNull();
    const [sent] = await audits('travel_brief_sent');
    expect(sent).toMatchObject({ targetTable: 'channel_messages', targetId: ledger?.id });
    expect(sent?.after).toMatchObject({ itemIds: [id], mode: 'live' });
    expect(await audits('proactive_cadence_sent')).toEqual([]);
  });

  it('audits a departure notice under the sweep verb', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const id = await enqueue(`co_parent_departed:${familyId}:gone`, {
      kind: 'co_parent_departed',
      category: 'co_parent_departed',
      templateKey: 'co_parent:departed',
      what: 'Your co-parent left the household on Hale.',
      why: 'co_parent_departed',
      sourceUrl: null,
    });
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(await candidate(id)).toMatchObject({ status: 'sent' });
    const [sent] = await audits('co_parent_departure_notice_sent');
    expect(sent?.after).toMatchObject({ itemIds: [id], mode: 'live' });
    expect(await audits('proactive_cadence_sent')).toEqual([]);
  });

  it('sends a queued email-alert CTA verbatim, without the writer', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const cta = 'Swim Level 2 is Thursday at 4. Want me to add it to your week?';
    const id = await enqueue('email_alert:conn:msg-1', {
      kind: 'email_alert',
      category: 'email_alert',
      templateKey: 'connector:email_alert',
      what: cta,
      why: 'email_alert',
      sourceUrl: null,
      payload: { auditVerb: 'email_alert_sent' },
    });
    const h = harness(sendAll);

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ mode: 'live', sent: 1 });
    expect(h.composed).toBe(0);
    expect(h.transport.bodies()).toEqual([cta]);
    expect(await candidate(id)).toMatchObject({ status: 'sent' });
    const [sent] = await audits('email_alert_sent');
    expect(sent?.after).toMatchObject({ itemIds: [id], mode: 'live' });
  });

  it('sends a queued email alert at 2:29 AM local', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const cta = 'Swim Level 2 is Thursday at 4. Want me to add it to your week?';
    const id = await enqueue('email_alert:conn:msg-night', {
      kind: 'email_alert',
      category: 'email_alert',
      templateKey: 'connector:email_alert',
      what: cta,
      why: 'email_alert',
      sourceUrl: null,
      payload: { auditVerb: 'email_alert_sent' },
    });
    const h = harness(sendAll);
    // 02:29 in America/New_York on 22 Dec 2026 (EST).
    const night = new Date('2026-12-22T07:29:00.000Z');

    const summary = await runProactiveReview(db.database, h.deps, night);

    expect(summary).toMatchObject({ mode: 'live', sent: 1 });
    expect(h.transport.bodies()).toEqual([cta]);
    expect(await candidate(id)).toMatchObject({ status: 'sent' });
  });

  it('does not let an unanswered-streak hold park a queued email alert', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const cta = 'Swim Level 2 is Thursday at 4. Want me to add it to your week?';
    const id = await enqueue('email_alert:conn:msg-streak', {
      kind: 'email_alert',
      category: 'email_alert',
      templateKey: 'connector:email_alert',
      what: cta,
      why: 'email_alert',
      sourceUrl: null,
      payload: { auditVerb: 'email_alert_sent' },
    });
    const h = harness((snapshot) => ({
      reason: '11 unanswered texts in a row',
      action: 'hold',
      itemIds: snapshot.candidates.map((item) => item.id),
      holdUntil: null,
      frequencyPreference: null,
    }));

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ mode: 'live', sent: 1, held: 0 });
    expect(h.transport.bodies()).toEqual([cta]);
    expect(await candidate(id)).toMatchObject({ status: 'sent' });
  });

  it('does not release an already-held email alert', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const heldWhat = 'Montessori pickup moved.';
    const id = await enqueue('email_alert:conn:held-montessori', {
      kind: 'email_alert',
      category: 'email_alert',
      templateKey: 'connector:email_alert',
      what: heldWhat,
      why: 'email_alert',
      sourceUrl: null,
      payload: { auditVerb: 'email_alert_sent' },
    });
    await db.database
      .update(schema.proactiveCandidates)
      .set({
        status: 'held',
        decision: 'hold',
        reason: 'unanswered streak',
        holdUntil: null,
        decidedAt: new Date(THURSDAY_EVENING.getTime() - 24 * 60 * 60_000),
      })
      .where(eq(schema.proactiveCandidates.id, id));
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(h.transport.bodies()).toEqual([]);
    expect(await candidate(id)).toMatchObject({ status: 'held', what: heldWhat, decision: 'hold' });
  });

  it('does not release an already-held calendar alert', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const heldWhat = 'Montessori pickup moved.';
    const id = await enqueue('calendar_alert:conn:held-montessori', {
      kind: 'calendar_alert',
      category: 'calendar_alert',
      templateKey: 'connector:calendar_alert',
      what: heldWhat,
      why: 'calendar_alert',
      sourceUrl: null,
      payload: { auditVerb: 'calendar_alert_sent' },
    });
    await db.database
      .update(schema.proactiveCandidates)
      .set({
        status: 'held',
        decision: 'hold',
        reason: 'unanswered streak',
        holdUntil: null,
        decidedAt: new Date(THURSDAY_EVENING.getTime() - 24 * 60 * 60_000),
      })
      .where(eq(schema.proactiveCandidates.id, id));
    const h = harness(sendAll);

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(h.transport.bodies()).toEqual([]);
    expect(await candidate(id)).toMatchObject({ status: 'held', what: heldWhat, decision: 'hold' });
  });

  it('does not let an unanswered-streak hold park a queued calendar alert', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const notice = 'Swim lesson on Saturday is cancelled.';
    const id = await enqueue('calendar_alert:conn:ev-1', {
      kind: 'calendar_alert',
      category: 'calendar_alert',
      templateKey: 'connector:calendar_alert',
      what: notice,
      why: 'calendar_alert',
      sourceUrl: null,
      payload: { auditVerb: 'calendar_alert_sent' },
    });
    const h = harness((snapshot) => ({
      reason: '11 unanswered texts in a row',
      action: 'hold',
      itemIds: snapshot.candidates.map((item) => item.id),
      holdUntil: null,
      frequencyPreference: null,
    }));

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ mode: 'live', sent: 1, held: 0 });
    expect(h.transport.bodies()).toEqual([notice]);
    expect(await candidate(id)).toMatchObject({ status: 'sent' });
  });
});

describe('runProactiveReview — a hand-promised VIP spot watch', () => {
  const OPENING = 'A spot opened in Learn To Skate - Beginner.';

  async function seedSpot(handPromised: boolean): Promise<string> {
    const [row] = await db.database
      .insert(schema.watchedSpots)
      .values({
        familyId,
        parentUserId,
        sourceUrl: 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/213285',
        label: 'Learn To Skate - Beginner',
        expiresAt: new Date(THURSDAY_EVENING.getTime() + 30 * 24 * 60 * 60_000),
        createdFrom: 'msg-watch',
        handPromised,
      })
      .returning({ id: schema.watchedSpots.id });
    if (!row) throw new Error('seedSpot: no row');
    return row.id;
  }

  async function enqueueSpotOpen(spotId: string): Promise<string> {
    return enqueue(`spot_open:${spotId}:1:1`, {
      kind: 'spot_open',
      category: 'spot_open',
      templateKey: 'spot_open:seat_opened',
      what: OPENING,
      why: 'spot_open',
      sourceUrl: 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/213285',
      payload: { auditVerb: 'watched_spot_opened_sent', spotOpen: { spotId } },
    });
  }

  it('sends a queued VIP spot_open without proactive_watch consent', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const spotId = await seedSpot(true);
    const id = await enqueueSpotOpen(spotId);
    const h = harness(sendAll, {
      buildGate: () => ({ ...openGate(), watchConsentGranted: async () => false }),
    });

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ sent: 1, held: 0 });
    expect(h.transport.bodies()).toEqual([OPENING]);
    expect(await candidate(id)).toMatchObject({ status: 'sent' });
  });

  it('still holds an ordinary queued spot_open that lacks proactive_watch consent', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const spotId = await seedSpot(false);
    const id = await enqueueSpotOpen(spotId);
    const h = harness(sendAll, {
      buildGate: () => ({ ...openGate(), watchConsentGranted: async () => false }),
    });

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ sent: 0, held: 1 });
    expect(h.transport.bodies()).toEqual([]);
    expect(await candidate(id)).toMatchObject({ status: 'held', reason: 'no_watch_consent' });
  });

  it('never bypasses STOP for a queued VIP spot_open', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const spotId = await seedSpot(true);
    const id = await enqueueSpotOpen(spotId);
    const h = harness(sendAll, {
      buildGate: () => ({
        ...openGate(),
        channelEnrolled: async () => false,
        watchConsentGranted: async () => false,
      }),
    });

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ sent: 0, held: 1 });
    expect(h.transport.bodies()).toEqual([]);
    expect(await candidate(id)).toMatchObject({ status: 'held', reason: 'not_enrolled' });
  });
});

function billingClient(): AgentClient {
  return {
    messages: {
      create: async () => {
        throw Anthropic.APIError.generate(
          400,
          {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'Your credit balance is too low to access the Anthropic API.',
            },
          },
          undefined,
          { 'request-id': 'req_probe' },
        );
      },
    },
  } as unknown as AgentClient;
}

function countingPreflight(): { deps: ProviderHealthDeps; sent: string[] } {
  const sent: string[] = [];
  const deps: ProviderHealthDeps = {
    probe: probeProviderHealth,
    claim: claimProviderIncident,
    sender: {
      send: async (subject) => {
        sent.push(subject);
        return 'sent';
      },
    },
  };
  return { deps, sent };
}

describe('VIL-701 credit abort, family cap, and one page per run', () => {
  async function anotherFamily(name: string): Promise<{ familyId: string; parentUserId: string }> {
    const seeded = await seedFamily(db.database, name);
    await db.database
      .update(schema.users)
      .set({ timezone: TZ })
      .where(eq(schema.users.id, seeded.parentUserId));
    return seeded;
  }

  function armGuards(cadence: 'live' | 'off' = 'live'): void {
    vi.stubEnv('PROACTIVE_REVIEW_GUARDS_ENABLED', 'true');
    vi.stubEnv('PROACTIVE_CADENCE', cadence === 'off' ? '' : 'live');
  }

  it('a billing-failed preflight makes no decider call and no send, and pages once', async () => {
    armGuards('live');
    const id = await enqueue();
    const h = harness(sendAll);
    const preflight = countingPreflight();
    h.deps.client = billingClient();
    h.deps.providerHealth = preflight.deps;

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary.aborted).toEqual({ where: 'preflight', failure: 'billing', alerted: true });
    expect(summary).toMatchObject({ families: 0, decided: 0, sent: 0 });
    expect(h.snapshots).toEqual([]);
    expect(h.transport.bodies()).toEqual([]);
    expect(preflight.sent).toHaveLength(1);
    expect(await candidate(id)).toMatchObject({ status: 'queued' });
  });

  it('aborts the off hour on the same preflight, before any family is read', async () => {
    armGuards('off');
    const id = await enqueue('evening_check_in:fam:2026-10-08', {
      kind: 'evening_check_in',
      category: 'evening_check_in',
      templateKey: 'checkin:ask',
      what: 'swim',
      why: 'evening check-in',
      sourceUrl: null,
    });
    const h = harness(sendAll);
    const preflight = countingPreflight();
    h.deps.client = billingClient();
    h.deps.providerHealth = preflight.deps;

    const nextDay = new Date('2026-10-10T22:00:00.000Z');
    const summary = await runProactiveReview(db.database, h.deps, nextDay);

    expect(summary).toMatchObject({
      mode: 'off',
      families: 0,
      decided: 0,
      sent: 0,
      aborted: { where: 'preflight', failure: 'billing', alerted: true },
    });
    expect(h.snapshots).toEqual([]);
    expect(preflight.sent).toHaveLength(1);
    expect(await candidate(id)).toMatchObject({ status: 'queued' });
  });

  it('leaves the run alone while the guards flag is off, even with a billing client', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    vi.stubEnv('PROACTIVE_REVIEW_GUARDS_ENABLED', 'true\n');
    await enqueue();
    const h = harness(sendAll);
    h.deps.client = billingClient();

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary.aborted).toBeUndefined();
    expect(summary.decided).toBe(1);
    expect(h.snapshots).toHaveLength(1);
  });

  it('stops the families still waiting after the first billing failure, and pages once', async () => {
    armGuards('live');
    const firstId = await enqueue('nudge:first');
    await db.database
      .update(schema.proactiveCandidates)
      .set({ createdAt: new Date('2026-10-01T00:00:00.000Z') })
      .where(eq(schema.proactiveCandidates.id, firstId));
    const second = await anotherFamily('Second Family');
    const secondId = await enqueue('nudge:second', {
      familyId: second.familyId,
      parentUserId: second.parentUserId,
    });
    const h = harness(sendAll);
    h.deps.decide = async ({ snapshot }) => {
      h.snapshots.push(snapshot);
      return { decision: null, skipped: 'model_failed', failure: 'billing' };
    };

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(h.snapshots).toHaveLength(1);
    expect(h.snapshots[0]?.candidates.map((item) => item.id)).toEqual([firstId]);
    expect(summary.aborted).toEqual({ where: 'mid_run', failure: 'billing', alerted: false });
    expect(summary.familiesDeferred).toBeGreaterThanOrEqual(1);
    expect(h.pages).toEqual([
      { site: 'proactive_decider_failed', facts: { reason: 'model_failed' }, count: 1 },
    ]);
    expect(await candidate(firstId)).toMatchObject({ status: 'queued' });
    expect(await candidate(secondId)).toMatchObject({ status: 'queued' });
    expect(h.transport.bodies()).toEqual([]);
  });

  it('defers families past the cap to the next hour, oldest due first', async () => {
    armGuards('live');
    const olderId = await enqueue('nudge:older');
    await db.database
      .update(schema.proactiveCandidates)
      .set({ createdAt: new Date('2026-10-01T00:00:00.000Z') })
      .where(eq(schema.proactiveCandidates.id, olderId));
    const later = await anotherFamily('Later Family');
    const newerId = await enqueue('nudge:newer', {
      familyId: later.familyId,
      parentUserId: later.parentUserId,
    });
    const h = harness(sendAll);
    h.deps.familyCap = 1;

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ families: 1, decided: 1, sent: 1, familiesDeferred: 1 });
    expect(h.snapshots.map((snapshot) => snapshot.candidates.map((item) => item.id))).toEqual([
      [olderId],
    ]);
    expect(await candidate(newerId)).toMatchObject({ status: 'queued' });

    const next = harness(sendAll);
    next.deps.familyCap = 1;
    const again = await runProactiveReview(
      db.database,
      next.deps,
      new Date(THURSDAY_EVENING.getTime() + 60 * 60_000),
    );
    expect(again).toMatchObject({ families: 1, sent: 1, familiesDeferred: 0 });
    expect(await candidate(newerId)).toMatchObject({ status: 'sent' });
  });

  it('does not spend a cap slot on a family whose only row is still held', async () => {
    armGuards('live');
    const heldId = await enqueue('nudge:held');
    await db.database
      .update(schema.proactiveCandidates)
      .set({
        status: 'held',
        holdUntil: new Date('2026-10-16T22:00:00.000Z'),
        createdAt: new Date('2026-10-01T00:00:00.000Z'),
      })
      .where(eq(schema.proactiveCandidates.id, heldId));
    const later = await anotherFamily('Due Family');
    const dueId = await enqueue('nudge:due', {
      familyId: later.familyId,
      parentUserId: later.parentUserId,
    });
    const h = harness(sendAll);
    h.deps.familyCap = 1;

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ families: 1, decided: 1, sent: 1, familiesDeferred: 0 });
    expect(h.snapshots.map((snapshot) => snapshot.candidates.map((item) => item.id))).toEqual([
      [dueId],
    ]);
    expect(await candidate(heldId)).toMatchObject({ status: 'held' });
  });

  it('does not spend a cap slot on a row whose lane is switched off', async () => {
    armGuards('live');
    vi.stubEnv('OWN_CITY_REGISTRATION_ENABLED', 'false');
    const parkedId = await enqueue('registration-opening:parked', {
      kind: 'registration_opening',
      category: 'nudge',
      templateKey: 'registration-opening',
      what: 'Elm Falls Winter 2027 registration opens Dec 1, 6:30 a.m.',
      why: 'registration_opening',
      worthlessAfter: new Date('2026-12-01T11:30:00.000Z'),
    });
    await db.database
      .update(schema.proactiveCandidates)
      .set({ createdAt: new Date('2026-10-01T00:00:00.000Z') })
      .where(eq(schema.proactiveCandidates.id, parkedId));
    const later = await anotherFamily('Nudge Family');
    const dueId = await enqueue('nudge:lane', {
      familyId: later.familyId,
      parentUserId: later.parentUserId,
    });
    const h = harness(sendAll);
    h.deps.familyCap = 1;

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ families: 1, sent: 1, familiesDeferred: 0 });
    expect(h.snapshots.map((snapshot) => snapshot.candidates.map((item) => item.id))).toEqual([
      [dueId],
    ]);
    expect(await candidate(parkedId)).toMatchObject({ status: 'queued' });
  });

  it('pages #ops once per run when several live decisions fail', async () => {
    armGuards('live');
    const firstId = await enqueue('nudge:one');
    await db.database
      .update(schema.proactiveCandidates)
      .set({ createdAt: new Date('2026-10-01T00:00:00.000Z') })
      .where(eq(schema.proactiveCandidates.id, firstId));
    const other = await anotherFamily('Other Family');
    await enqueue('nudge:two', { familyId: other.familyId, parentUserId: other.parentUserId });
    const h = harness(sendAll);
    h.deps.decide = async ({ snapshot }) => {
      h.snapshots.push(snapshot);
      return { decision: null, skipped: 'model_failed' };
    };

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(h.snapshots).toHaveLength(2);
    expect(h.pages).toEqual([
      { site: 'proactive_decider_failed', facts: { reason: 'model_failed' }, count: 2 },
    ]);
  });

  it('still pages once per family while the guards flag is off', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    const firstId = await enqueue('nudge:one');
    await db.database
      .update(schema.proactiveCandidates)
      .set({ createdAt: new Date('2026-10-01T00:00:00.000Z') })
      .where(eq(schema.proactiveCandidates.id, firstId));
    const other = await anotherFamily('Other Family');
    await enqueue('nudge:two', { familyId: other.familyId, parentUserId: other.parentUserId });
    const h = harness(sendAll);
    h.deps.decide = async ({ snapshot }) => {
      h.snapshots.push(snapshot);
      return { decision: null, skipped: 'model_failed' };
    };

    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(h.pages).toEqual([
      { site: 'proactive_decider_failed', facts: { reason: 'model_failed' } },
      { site: 'proactive_decider_failed', facts: { reason: 'model_failed' } },
    ]);
  });
});

describe('VIL-701 per-family daily decision cap', () => {
  async function priorDecisions(n: number, at: Date): Promise<void> {
    const start = zonedLocalInstant(dayKeyOf(at, TZ), '00:00', TZ);
    await db.database.insert(schema.rateLimits).values({
      identifier: familyId,
      route: PROACTIVE_DECISION_CAP_ROUTE,
      windowStart: start,
      count: n,
    });
  }

  it('skips the model once the family has spent its local day, and not before', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    vi.stubEnv('PROACTIVE_FAMILY_DECISION_CAP_ENABLED', 'true');
    await priorDecisions(PROACTIVE_DAILY_DECISION_CAP - 1, THURSDAY_EVENING);
    await priorDecisions(3, new Date(THURSDAY_EVENING.getTime() - 2 * 24 * 60 * 60_000));
    const id = await enqueue();
    const first = harness(sendAll);

    const open = await runProactiveReview(db.database, first.deps, THURSDAY_EVENING);

    expect(open.decided).toBe(1);
    expect(first.snapshots).toHaveLength(1);

    const second = harness(sendAll);
    await enqueue('nudge:weather:w42');
    const capped = await runProactiveReview(
      db.database,
      second.deps,
      new Date(THURSDAY_EVENING.getTime() + 60 * 60_000),
    );

    expect(capped).toMatchObject({ decided: 0, sent: 0, decisionsCapped: 1 });
    expect(second.snapshots).toEqual([]);
    expect(await candidate(id)).toMatchObject({ status: 'sent' });
    const skipped = await audits('proactive_cadence_skipped');
    expect(skipped.map((row) => row.after)).toContainEqual({
      reason: 'daily_decision_cap',
      mode: 'live',
    });
  });

  it('does not cap while the flag is unset or a trailing newline', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
    await priorDecisions(PROACTIVE_DAILY_DECISION_CAP, THURSDAY_EVENING);
    await enqueue('nudge:weather:w41');
    const unset = harness(sendAll);
    expect((await runProactiveReview(db.database, unset.deps, THURSDAY_EVENING)).decided).toBe(1);

    vi.stubEnv('PROACTIVE_FAMILY_DECISION_CAP_ENABLED', 'true\n');
    await enqueue('nudge:weather:w42');
    const newline = harness(sendAll);
    const summary = await runProactiveReview(
      db.database,
      newline.deps,
      new Date(THURSDAY_EVENING.getTime() + 60 * 60_000),
    );
    expect(summary.decided).toBe(1);
    expect(summary.decisionsCapped).toBe(0);
  });
});

describe('the next-day check-back', () => {
  const ANCHOR = new Date('2026-10-08T01:40:00.000Z');

  beforeEach(() => {
    vi.stubEnv('PROACTIVE_CADENCE', 'live');
  });

  async function waitingAsk(over: { checkBackAt?: Date } = {}): Promise<string> {
    const [row] = await db.database
      .insert(schema.familyWorkstreams)
      .values({
        familyId,
        title: 'Fall swim registration',
        status: 'waiting_on_parent',
        nextStep: 'Pick a session',
        checkBackAt: over.checkBackAt ?? null,
        createdFrom: 'seed',
        updatedFrom: 'seed',
        createdAt: ANCHOR,
        updatedAt: ANCHOR,
        expiresAt: new Date(ANCHOR.getTime() + 14 * 86_400_000),
      })
      .returning({ id: schema.familyWorkstreams.id });
    return row?.id as string;
  }

  async function enqueueCheckback(workstreamId: string, asker = parentUserId): Promise<string> {
    return enqueue(nextDayCheckbackDedupeKey(workstreamId), {
      parentUserId: asker,
      kind: 'next_day_checkback',
      category: 'followup',
      templateKey: NEXT_DAY_CHECKBACK_TEMPLATE_KEY,
      what: 'Fall swim registration: Pick a session',
      why: `next_day_checkback asked=${ANCHOR.toISOString()}`,
      sourceUrl: null,
      worthlessAfter: new Date('2026-10-09T12:00:00.000Z'),
      payload: {
        nextDayCheckback: { workstreamId, anchorAt: ANCHOR.toISOString(), subjectChildId: null },
      },
    });
  }

  it('sends nothing while cadence is off', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', '');
    const id = await enqueueCheckback(await waitingAsk());
    const h = harness(sendAll);

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ mode: 'off', families: 0, decided: 0, sent: 0 });
    expect(h.snapshots).toEqual([]);
    expect(await candidate(id)).toMatchObject({ status: 'queued' });
  });

  it('is decided and sent while cadence is live, and marks the ask followed up', async () => {
    const workstreamId = await waitingAsk();
    const id = await enqueueCheckback(workstreamId);
    const h = harness(sendAll);

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ mode: 'live', families: 1, sent: 1 });
    expect(h.rechecked).toEqual([nextDayCheckbackDedupeKey(workstreamId)]);
    expect(h.transport.bodies()).toEqual([MESSAGE]);
    expect(await candidate(id)).toMatchObject({ status: 'sent' });
    const [ledger] = await db.database
      .select()
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.templateKey, NEXT_DAY_CHECKBACK_TEMPLATE_KEY));
    expect(ledger).toMatchObject({
      direction: 'out',
      category: 'followup',
      dedupeKey: nextDayCheckbackDedupeKey(workstreamId),
      parentUserId,
    });
    const [ask] = await db.database
      .select({ lastFollowedUpAt: schema.familyWorkstreams.lastFollowedUpAt })
      .from(schema.familyWorkstreams)
      .where(eq(schema.familyWorkstreams.id, workstreamId));
    expect(ask?.lastFollowedUpAt).toEqual(THURSDAY_EVENING);
  });

  it('drops a closed ask by its name before the writer, and sends nothing', async () => {
    const id = await enqueueCheckback(await waitingAsk());
    const h = harness(sendAll, {
      recheckOpenAsk: async () => ({ verdict: 'closed', reason: 'finished_elsewhere' }),
    });

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ sent: 0, dropped: 1 });
    expect(h.composed).toBe(0);
    expect(h.transport.bodies()).toEqual([]);
    expect(await candidate(id)).toMatchObject({ status: 'dropped', reason: 'finished_elsewhere' });
    const [skipped] = await audits('proactive_cadence_skipped');
    expect(skipped?.after).toMatchObject({ reason: 'finished_elsewhere', itemIds: [id] });
  });

  it('holds an ask it could not re-check until the next hour, and sends nothing', async () => {
    const id = await enqueueCheckback(await waitingAsk());
    const h = harness(sendAll, {
      recheckOpenAsk: async () => ({ verdict: 'unchecked', reason: 'recheck_failed' }),
    });

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ sent: 0, held: 1 });
    expect(h.transport.bodies()).toEqual([]);
    expect(await candidate(id)).toMatchObject({
      status: 'held',
      reason: 'recheck_failed',
    });
    expect((await candidate(id))?.holdUntil?.toISOString()).toBe(
      new Date(THURSDAY_EVENING.getTime() + 60 * 60_000).toISOString(),
    );
  });

  it('still sends the rest of a batch whose check-back closed', async () => {
    const checkIn = await enqueue('evening_check_in:fam:2026-10-08', {
      kind: 'evening_check_in',
      category: 'evening_check_in',
      templateKey: 'checkin:ask',
      what: 'swim',
      why: 'evening check-in',
      sourceUrl: null,
    });
    const checkback = await enqueueCheckback(await waitingAsk());
    const h = harness(sendAll, {
      recheckOpenAsk: async () => ({ verdict: 'closed', reason: 'parent_returned' }),
    });

    const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

    expect(summary).toMatchObject({ sent: 1 });
    expect(h.written).toHaveLength(1);
    expect(h.written[0]?.map((item) => item.id)).toEqual([checkIn]);
    expect(await candidate(checkIn)).toMatchObject({ status: 'sent' });
    expect(await candidate(checkback)).toMatchObject({
      status: 'dropped',
      reason: 'parent_returned',
    });
  });

  it('drops a check-back offered again after it went, as already sent, and texts once', async () => {
    const workstreamId = await waitingAsk();
    const id = await enqueueCheckback(workstreamId);
    const h = harness(sendAll);
    await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);
    expect(h.transport.bodies()).toEqual([MESSAGE]);
    // A crash after the ledger row and before the candidate's own mark leaves it open.
    await db.database
      .update(schema.proactiveCandidates)
      .set({ status: 'queued' })
      .where(eq(schema.proactiveCandidates.id, id));

    const again = await runProactiveReview(
      db.database,
      h.deps,
      new Date(THURSDAY_EVENING.getTime() + 60 * 60_000),
    );

    expect(again).toMatchObject({ sent: 0, dropped: 1 });
    expect(h.transport.bodies()).toEqual([MESSAGE]);
    expect(h.rechecked).toEqual([nextDayCheckbackDedupeKey(workstreamId)]);
    expect(await candidate(id)).toMatchObject({ status: 'dropped', reason: 'already_sent' });
  });

  it('leaves the VIL-419 follow-up nothing to pick up once it went', async () => {
    const workstreamId = await waitingAsk({ checkBackAt: new Date(ANCHOR.getTime() + 3_600_000) });
    await enqueueCheckback(workstreamId);
    const due = await listDueWorkstreams(db.database, THURSDAY_EVENING);
    expect(due.map((row) => row.id)).toEqual([workstreamId]);

    await runProactiveReview(db.database, harness(sendAll).deps, THURSDAY_EVENING);

    expect(await listDueWorkstreams(db.database, THURSDAY_EVENING)).toEqual([]);
  });

  describe('with a second parent who asked', () => {
    const CHAT = 'chat-household';
    const CO_PHONE = '+15555550101';
    let coParentId: string;

    async function secondParent(timezone: string): Promise<void> {
      const [co] = await db.database
        .insert(schema.users)
        .values({ name: 'Second Parent', timezone })
        .returning({ id: schema.users.id });
      coParentId = co?.id as string;
      await db.database
        .insert(schema.familyMembers)
        .values({ familyId, userId: coParentId, role: 'co_parent' });
    }

    it('goes 1:1 to the parent who asked, never into the confirmed household group', async () => {
      vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
      vi.stubEnv('LINQ_GROUP_COPARENT', 'on');
      await secondParent(TZ);
      await db.database
        .update(schema.families)
        .set({ linqGroupChatId: CHAT })
        .where(eq(schema.families.id, familyId));
      const [roster] = await db.database
        .insert(schema.linqGroupRosters)
        .values({ chatId: CHAT, familyId, source: 'new_group', status: 'confirmed' })
        .returning({ id: schema.linqGroupRosters.id });
      await db.database.insert(schema.linqGroupRosterMembers).values([
        {
          rosterId: roster?.id as string,
          chatId: CHAT,
          phoneE164Hash: 'hash-primary',
          knownUserId: parentUserId,
          status: 'known_parent',
        },
        {
          rosterId: roster?.id as string,
          chatId: CHAT,
          phoneE164Hash: 'hash-co-parent',
          userId: coParentId,
          status: 'confirmed',
          confirmedRole: 'co_parent',
        },
      ]);
      // The chat is claimed and its roster confirmed: the review's line is refused by
      // its audience, not for want of a group.
      expect(await familyOutboundTarget(db.database, familyId)).toEqual({
        channel: 'legacy',
        reason: 'group_audience_refused',
      });
      const workstreamId = await waitingAsk();
      const id = await enqueueCheckback(workstreamId, coParentId);
      let linqCalls = 0;
      const h = harness(sendAll, {
        outboundTarget: familyOutboundTarget,
        resolveSendablePhone: async (_db, userId) => (userId === coParentId ? CO_PHONE : PHONE),
        fetch: (async () => {
          linqCalls += 1;
          return Response.json({ message: { id: 'msg-group-1' } }, { status: 201 });
        }) as unknown as typeof fetch,
      });

      const summary = await runProactiveReview(db.database, h.deps, THURSDAY_EVENING);

      expect(summary).toMatchObject({ sent: 1 });
      expect(linqCalls).toBe(0);
      expect(h.transport.sent.map((message) => message.to)).toEqual([CO_PHONE]);
      expect(await candidate(id)).toMatchObject({ status: 'sent' });
      const [ledger] = await db.database
        .select()
        .from(schema.channelMessages)
        .where(eq(schema.channelMessages.dedupeKey, nextDayCheckbackDedupeKey(workstreamId)));
      expect(ledger).toMatchObject({ direction: 'out', parentUserId: coParentId });
    });

    it("holds it in the household's quiet hours when the asker never set a zone", async () => {
      vi.stubEnv(NEXT_DAY_CHECKBACK_ENABLED_ENV, 'true');
      // The UTC column default: this parent never set a zone.
      await secondParent('UTC');
      const id = await enqueueCheckback(await waitingAsk(), coParentId);
      const h = harness(sendAll, {
        // The production zone port and re-check: the stored zone as is, and the asker's
        // clock (here the household's) from an empty calendar, with no model call.
        buildGate: (database) => ({
          ...openGate(),
          parentTimeZone: buildOutboundGatePorts(database).parentTimeZone,
        }),
        recheckOpenAsk: defaultRecheckOpenAsk(),
      });

      // Friday 06:00 EDT: the household's night, though 10:00 in UTC.
      const summary = await runProactiveReview(
        db.database,
        h.deps,
        new Date('2026-10-09T10:00:00.000Z'),
      );

      expect(summary).toMatchObject({ sent: 1, held: 0 });
      expect(await candidate(id)).toMatchObject({ status: 'sent' });
    });
  });
});
