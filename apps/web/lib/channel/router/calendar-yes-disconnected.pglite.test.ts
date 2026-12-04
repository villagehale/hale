import { randomUUID } from 'node:crypto';
import type { RunAgentArgs, Skill } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONNECT_CALENDAR_BY_TEXTING,
  loadCalendarYesGrounding,
} from '~/lib/channel/coach/calendar-yes-grounding';
import { findReplyNotJudged } from '~/lib/channel/coach/find-reasoning-judge';
import { type ChannelCoachPorts, channelCoachRuntime } from '~/lib/channel/coach/runtime';
import type { ChannelMessageReceivedJob } from '~/lib/channel/inbound-route';
import type { ApprovalSpine } from '~/lib/channel/router/approval';
import { approvalHandler } from '~/lib/channel/router/handlers';
import type { OpenQuestion } from '~/lib/channel/router/open-questions';
import { FakeReplyTransport } from '~/lib/channel/router/reply-route';
import { type ChannelRouterDeps, routeChannelMessage } from '~/lib/channel/router/route';
import { darkSideTurn } from '~/lib/channel/router/side-turn.fixture';
import { channelRouterDeps, defaultApprovalSpine } from '~/lib/channel/router/wiring';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';

/**
 * VIL-896 · a bare yes the approval handler takes, with no calendar connected.
 *
 * The calendar reader is scripted: it already placed the yes on the offer. What
 * is under test is the branch that follows, on real rows. The sentence is the
 * coach runtime's answer, fixed here as mechanics only. Nothing grades a model.
 */

let db: TestDb;

const NOW = new Date('2026-12-02T15:30:00.000Z');
const PHONE = '+14375550100';
const OFFER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
/** What the scripted coach run returns. Not a parent-facing template. */
const COACH_ANSWER = 'Nothing is on a calendar yet.';

const SKILL: Skill = {
  meta: { name: 'coach-channel-sms', whenToUse: 'x', task: 'converse', tools: [] },
  instructions: 'be terse',
};

const USAGE = {
  promptTokens: 1,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  completionTokens: 1,
};

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.stubEnv('INBOUND_PHOTO_FACTS_ENABLED', 'true');
  vi.stubEnv('INBOUND_PHOTO_DATES_ENABLED', 'true');
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('ANTHROPIC_BASE_URL', 'http://127.0.0.1:9');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function draftedCalendarAdd(familyId: string): Promise<string> {
  const [event] = await db.database
    .insert(schema.events)
    .values({
      familyId,
      source: 'sms',
      eventType: 'calendar.requested',
      payload: {},
      dedupHash: randomUUID(),
    })
    .returning({ id: schema.events.id });
  if (!event) throw new Error('no event');
  const [action] = await db.database
    .insert(schema.actions)
    .values({
      eventId: event.id,
      familyId,
      actionType: 'calendar_add',
      payload: { title: 'Library holiday special', startsAt: '2026-12-16T15:30:00.000Z' },
      userVisibleState: 'drafted_for_approval',
      reviewerVerdict: 'approved',
    })
    .returning({ id: schema.actions.id });
  if (!action) throw new Error('no action');
  return action.id;
}

function offer(actionId: string): OpenQuestion {
  return {
    id: OFFER_ID,
    kind: 'email_alert_add',
    description: 'An offer to put Library holiday special on your week',
    subject: 'putting Library holiday special on your week',
    answerable: { yes: true, no: true },
    askedAt: NOW,
    solicited: true,
    approvesActionId: actionId,
  };
}

function coach(seen: { args?: RunAgentArgs }): ChannelCoachPorts {
  return {
    loadSkill: async () => SKILL,
    loadTranscript: async () => [{ role: 'assistant', content: 'Add the library special?' }],
    loadContext: async () =>
      ({
        memoryFacts: [],
        location: { city: null, province: null, country: 'Canada' },
      }) as never,
    loadChildren: async () => [],
    loadRegistrationWindows: async () => [],
    loadHealthPlace: async () => null,
    buildTools: () => [],
    nearbySaid: async () => null,
    guardDeps: { async writeAudit() {} },
    client: () => ({ messages: {} }) as never,
    readFindTurn: async () => ({ findTurn: false, reason: 'not_find' }),
    judgeFindReply: findReplyNotJudged,
    photoDatesEnabled: () => true,
    loadCalendarYesGrounding: (familyId) => loadCalendarYesGrounding(db.database, familyId),
    runAgent: async (args) => {
      seen.args = args;
      return {
        answer: COACH_ANSWER,
        steps: 1,
        hitMaxSteps: false,
        truncatedRetries: 0,
        truncated: false,
        usage: USAGE,
      };
    },
    recordRun: async () => {},
    now: () => NOW,
  };
}

async function driveYes(calendar?: 'active' | 'error') {
  const { familyId, parentUserId } = await seedFamily(db.database);
  const actionId = await draftedCalendarAdd(familyId);
  if (calendar) {
    await db.database.insert(schema.integrations).values({
      familyId,
      userId: parentUserId,
      provider: 'gcal',
      status: calendar,
    });
  }
  const approved: string[] = [];
  const real = defaultApprovalSpine();
  const spine: ApprovalSpine = {
    listPending: real.listPending,
    latestUndoable: real.latestUndoable,
    decline: real.decline,
    undo: real.undo,
    approve: async (_database, args) => {
      approved.push(args.actionId);
      return { ok: true };
    },
  };
  const seen: { args?: RunAgentArgs } = {};
  const transport = new FakeReplyTransport();
  const providerMessageId = `in-${randomUUID()}`;
  const [inbound] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId,
      parentUserId,
      channel: 'sms',
      direction: 'in',
      category: 'reply',
      providerMessageId,
      status: 'delivered',
      body: 'yes',
      createdAt: NOW,
      sentAt: NOW,
    })
    .returning({ id: schema.channelMessages.id });
  if (!inbound) throw new Error('no inbound row');

  const deps: ChannelRouterDeps = {
    ...channelRouterDeps(db.database),
    loadContext: async () => ({
      body: 'yes',
      role: 'primary_parent',
      primaryParentName: null,
      reply: { channel: 'sms', to: PHONE },
      inGroup: false,
    }),
    transport,
    handlers: [approvalHandler(spine)],
    questions: { open: async () => [offer(actionId)] },
    replyResolver: { read: async () => ({ status: 'unresolved', reason: 'no_target' }) },
    calendarOffers: {
      readParent: async () => ({
        status: 'resolved',
        questionId: OFFER_ID,
        kind: 'email_alert_add',
        polarity: 'yes',
        confidence: 'high',
      }),
      readCoach: async () => ({ status: 'none', reason: 'no_offer' }),
    },
    coach: channelCoachRuntime(coach(seen)),
    offDomain: { consider: async () => ({ status: 'in_domain', fallback: null }) },
    burst: { plan: async () => ({ kind: 'lone', waitedMs: 0, why: 'flag_off' }) },
    sideTurn: darkSideTurn(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    now: () => NOW,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  };
  const job: ChannelMessageReceivedJob = {
    family_id: familyId,
    parent_user_id: parentUserId,
    channel_message_id: inbound.id,
    provider_message_id: providerMessageId,
    received_at: NOW.toISOString(),
    in_group: false,
  };
  const result = await routeChannelMessage(deps, job);
  return { actionId, approved, seen, transport, result };
}

describe('a bare yes the approval handler takes, with no calendar connected', () => {
  it('queues the coach reply and leaves the draft awaiting approval', async () => {
    const { actionId, approved, seen, transport } = await driveYes();

    expect(transport.bodies()).toEqual([COACH_ANSWER]);
    expect(approved).toEqual([]);
    expect(seen.args?.context).toEqual(
      expect.objectContaining({
        calendarYes: {
          written: false,
          calendar: 'not_connected',
          connectByTexting: CONNECT_CALENDAR_BY_TEXTING,
        },
      }),
    );
    expect(
      [seen.args?.skill.instructions, ...(seen.args?.systemExtras ?? [])].join('\n\n'),
    ).toContain('Never say the occasion is scheduled');
    const [row] = await db.database
      .select({ state: schema.actions.userVisibleState })
      .from(schema.actions)
      .where(eq(schema.actions.id, actionId));
    expect(row?.state).toBe('drafted_for_approval');
  });

  it('still approves when a calendar is connected', async () => {
    const { actionId, approved, seen, transport, result } = await driveYes('active');

    expect(result).toMatchObject({ status: 'resolved', handler: 'approval' });
    expect(approved).toEqual([actionId]);
    expect(transport.bodies()).toEqual([]);
    expect(seen.args).toBeUndefined();
  });

  it('still approves when the calendar is paused', async () => {
    const { actionId, approved, transport, result } = await driveYes('error');

    expect(result).toMatchObject({ status: 'resolved', handler: 'approval' });
    expect(approved).toEqual([actionId]);
    expect(transport.bodies()).toEqual([]);
  });

  it('still approves while inbound photo dates are dark', async () => {
    vi.stubEnv('INBOUND_PHOTO_DATES_ENABLED', 'false');
    const { actionId, approved, seen, transport, result } = await driveYes();

    expect(result).toMatchObject({ status: 'resolved', handler: 'approval' });
    expect(approved).toEqual([actionId]);
    expect(transport.bodies()).toEqual([]);
    expect(seen.args).toBeUndefined();
  });
});
