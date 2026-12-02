import { randomUUID } from 'node:crypto';
import { type RegisteredTool, type RunAgentArgs, invokeTool } from '@hale/agent';
import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelCoachRuntime, productionChannelCoachPorts } from '~/lib/channel/coach/runtime';
import { createTurnOfferLedger } from '~/lib/channel/coach/tools';
import {
  type PhotoFactsAnswer,
  validateInboundPhotoFacts,
} from '~/lib/channel/inbound-photo-facts-read';
import { emailAlertAddHandler } from '~/lib/channel/router/handlers';
import { FakeReplyTransport } from '~/lib/channel/router/reply-route';
import { type ChannelRouterDeps, routeChannelMessage } from '~/lib/channel/router/route';
import { channelRouterDeps, defaultOpenQuestionReader } from '~/lib/channel/router/wiring';
import { buildDistillTools } from '~/lib/cron/inference-tools';
import { loadCronSkill } from '~/lib/cron/skill';
import type { CoachOfferExtraction } from '~/lib/integrations/calendar-offer-read';
import {
  PHOTO_DATE_INTEGRATION_ID,
  recordCoachCalendarOffer,
} from '~/lib/integrations/email-alert-offer';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { assembleFamilyExport } from '~/lib/rights/export';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';

/**
 * VIL-792 · a date read off a photo or a PDF, from the turn that asked to the answer a day
 * later. The router, the coach runtime, its tools, the open-question reader, the answer
 * handler and the week the coach reads back are the production ones, on real rows.
 *
 * What a model would say is fixed here as mechanics only: which tool call it made, the
 * sentence it wrote, and how a later text was read. What the page reading keeps is the
 * real validator's. Nothing here grades a model (rule #8).
 */

let db: TestDb;
let family: { familyId: string; parentUserId: string };

/** 10:00 on Monday Nov 30, 2026 in Toronto. */
const NOW = new Date('2026-11-30T15:00:00.000Z');
const NEXT_DAY = new Date('2026-12-01T16:00:00.000Z');
const TITLE = 'Winter Recital';
/** 18:30 on Friday Dec 18 in Toronto. */
const STARTS_AT = '2026-12-18T23:30:00.000Z';
const ASK = `${TITLE} is Fri Dec 18 at 6:30pm. Want it on your week?`;
/** A fictional number: the router wants a reply address, and nothing is sent. */
const PHONE = '+15555550100';

const PAGE: PhotoFactsAnswer = {
  kind: 'flyer',
  title: TITLE,
  venue: 'Maple Hall',
  when_text: 'Friday, December 18, 2026, 6:30 pm',
  registration_url: null,
  child_name: null,
  notes: null,
  confidence: 0.95,
};

const ADD = { title: TITLE, date: '2026-12-18', time: '18:30', weekday: 'fri' };

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  family = await seedFamily(db.database);
  await db.database
    .update(schema.users)
    .set({ timezone: 'America/Toronto' })
    .where(eq(schema.users.id, family.parentUserId));
  await seedChild(db.database, family.familyId, 'Maya', 84, undefined, NOW);
  vi.stubEnv('INBOUND_PHOTO_FACTS_ENABLED', 'true');
  vi.stubEnv('INBOUND_PHOTO_DATES_ENABLED', 'true');
  vi.stubEnv('ANTHROPIC_API_KEY', 'not-used-by-this-test');
  // The reviewer is unreachable: a mint writes its rows, then stops on "Connection error.".
  vi.stubEnv('ANTHROPIC_BASE_URL', 'http://127.0.0.1:9');
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const IMAGE = {
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: 'AA==' },
} as const;
const DOCUMENT = {
  type: 'document',
  source: { type: 'base64', media_type: 'application/pdf', data: 'AA==' },
} as const;

const USAGE = {
  promptTokens: 1,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  completionTokens: 1,
};

interface PhotoTurn {
  page?: PhotoFactsAnswer | null;
  /** What the coach passed propose_calendar_add, call by call, or null for no call. */
  add?: Record<string, unknown> | Record<string, unknown>[] | null;
  reply?: string;
  sentenceRead?: CoachOfferExtraction;
  body?: string;
  block?: 'image' | 'document';
  where?: { chatId: string | null };
  now?: Date;
}

/** How the coach's own sentence was read: an offer to add ADD's occasion. */
const ASKED: CoachOfferExtraction = {
  status: 'offer',
  title: TITLE,
  startsAt: new Date(STARTS_AT),
  location: null,
};

async function inboundRow(body: string, now: Date, parentUserId = family.parentUserId) {
  const providerMessageId = `in-${randomUUID()}`;
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: family.familyId,
      parentUserId,
      channel: 'sms',
      direction: 'in',
      category: 'reply',
      providerMessageId,
      status: 'delivered',
      body,
      createdAt: now,
      sentAt: now,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('no inbound row');
  return { id: row.id, providerMessageId };
}

async function outboundRow(now: Date): Promise<string> {
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'reply',
      status: 'sent',
      sentAt: now,
      createdAt: now,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('no outbound row');
  return row.id;
}

function routerDeps(input: {
  body: string;
  now: Date;
  chatId: string | null;
  media: boolean;
  coach: ChannelRouterDeps['coach'];
  calendarOffers: ChannelRouterDeps['calendarOffers'];
}): ChannelRouterDeps {
  return {
    ...channelRouterDeps(db.database),
    loadContext: async () => ({
      body: input.body,
      role: 'primary_parent',
      primaryParentName: null,
      reply:
        input.chatId === null
          ? { channel: 'sms', to: PHONE }
          : { channel: 'imessage', to: PHONE, chatId: input.chatId, replyToMessageId: null },
      inGroup: input.chatId !== null,
      ...(input.media
        ? { media: [{ kind: 'image' as const, url: 'https://cdn.example/p', mime: 'image/png' }] }
        : {}),
    }),
    transport: new FakeReplyTransport(),
    handlers: [
      emailAlertAddHandler({
        writeReceipt: { write: async (facts) => `${facts.happened}|${facts.title}|${facts.when}` },
      }),
    ],
    offDomain: { consider: async () => ({ status: 'in_domain', fallback: null }) },
    replyResolver: { read: async () => ({ status: 'unresolved', reason: 'no_target' }) },
    calendarOffers: input.calendarOffers,
    coach: input.coach,
    limiter: new FakeRateLimiter(() => input.now.getTime()),
    now: () => input.now,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  };
}

async function route(deps: ChannelRouterDeps, body: string, chatId: string | null, now: Date) {
  const inbound = await inboundRow(body, now);
  return routeChannelMessage(deps, {
    family_id: family.familyId,
    parent_user_id: family.parentUserId,
    channel_message_id: inbound.id,
    provider_message_id: inbound.providerMessageId,
    received_at: now.toISOString(),
    in_group: chatId !== null,
  });
}

/** One photo turn through the shipped router and coach. */
async function photoTurn(over: PhotoTurn = {}) {
  const now = over.now ?? NOW;
  const body = over.body ?? 'this is Friday the 18th';
  const page = over.page === undefined ? PAGE : over.page;
  const add = over.add === undefined ? ADD : over.add;
  const seen: { context: Record<string, unknown>; prompt: string; tools: string[] }[] = [];
  let result: unknown = null;
  const remembered: string[] = [];
  const coach = channelCoachRuntime({
    ...productionChannelCoachPorts(db.database),
    readFindTurn: async () => ({ findTurn: false, reason: 'not_find' }),
    judgeFindReply: async () => ({ verdict: 'send' }) as never,
    loadForecast: async () => [],
    readInboundMedia: async () => ({
      blocks: [over.block === 'document' ? DOCUMENT : IMAGE],
      unwatched: [],
      contacts: [],
      contactsTruncated: false,
    }),
    readPhotoFacts: async () => (page === null ? null : validateInboundPhotoFacts(page)),
    now: () => now,
    runAgent: async (args: RunAgentArgs) => {
      seen.push({
        context: args.context as Record<string, unknown>,
        prompt: [args.skill.instructions, ...(args.systemExtras ?? [])].join('\n\n'),
        tools: args.tools.map((tool) => tool.name),
      });
      const tool = args.tools.find((t) => t.name === 'propose_calendar_add') as RegisteredTool;
      for (const call of add === null ? [] : [add].flat()) {
        result = await invokeTool(tool, call, args.toolContext, args.guardDeps).catch(
          (err: Error) => err.message,
        );
      }
      return {
        answer: over.reply ?? ASK,
        steps: 1,
        hitMaxSteps: false,
        truncatedRetries: 0,
        truncated: false,
        usage: USAGE,
      };
    },
  });
  const deps = routerDeps({
    body,
    now,
    chatId: over.where?.chatId ?? null,
    media: true,
    coach,
    calendarOffers: {
      readParent: async () => ({ status: 'unresolved', reason: 'no_target' }),
      readCoach: async () => over.sentenceRead ?? ASKED,
    },
  });
  deps.rememberWorkstream = async (input) => {
    remembered.push(input.haleText);
  };
  const routed = await route(deps, body, over.where?.chatId ?? null, now);
  return { result, seen, routed, remembered };
}

/** A later text, read as this answer to this offer when the offer is on the open list.
 * `unplaced` is a text the reader placed on nothing, which the coach answers. */
async function answer(
  polarity: 'yes' | 'no' | 'unplaced',
  over: {
    reply?: string;
    now?: Date;
    chatId?: string | null;
    parentUserId?: string;
    target?: string;
    receipt?: 'written' | 'unwritten';
  } = {},
) {
  const now = over.now ?? new Date(NOW.getTime() + 5 * 60_000);
  const shown: string[][] = [];
  const deps = routerDeps({
    body: polarity,
    now,
    chatId: over.chatId ?? null,
    media: false,
    coach: {
      async respond() {
        return {
          reply: over.reply ?? 'Noted.',
          planOffer: null,
          activityPromise: null,
          spotWatch: null,
        };
      },
    },
    calendarOffers: {
      readParent: async ({ questions }) => {
        shown.push(questions.map((question) => question.id));
        const target = over.target ?? questions[0]?.id;
        return polarity !== 'unplaced' &&
          target &&
          questions.some((question) => question.id === target)
          ? {
              status: 'resolved',
              questionId: target,
              kind: 'email_alert_add',
              polarity,
              confidence: 'high',
            }
          : { status: 'unresolved', reason: 'no_target' };
      },
      readCoach: async () => ({ status: 'none', reason: 'no_offer' }),
    },
  });
  if (over.receipt === 'unwritten') {
    deps.handlers = [emailAlertAddHandler({ writeReceipt: { write: async () => null } })];
  }
  const remembered: string[] = [];
  deps.rememberWorkstream = async (input) => {
    remembered.push(input.haleText);
  };
  const parentUserId = over.parentUserId ?? family.parentUserId;
  const inbound = await inboundRow(polarity, now, parentUserId);
  const routed = await routeChannelMessage(deps, {
    family_id: family.familyId,
    parent_user_id: parentUserId,
    channel_message_id: inbound.id,
    provider_message_id: inbound.providerMessageId,
    received_at: now.toISOString(),
    in_group: (over.chatId ?? null) !== null,
  });
  return { shown, routed, remembered };
}

const offers = () =>
  db.database
    .select()
    .from(schema.emailAlertOffers)
    .where(eq(schema.emailAlertOffers.familyId, family.familyId));
const events = () =>
  db.database
    .select()
    .from(schema.familyEvents)
    .where(eq(schema.familyEvents.familyId, family.familyId));
const actions = () =>
  db.database
    .select({ id: schema.actions.id, payload: schema.actions.payload })
    .from(schema.actions)
    .where(eq(schema.actions.familyId, family.familyId));
const facts = () =>
  db.database
    .select({ id: schema.familyMemoryFacts.id })
    .from(schema.familyMemoryFacts)
    .where(eq(schema.familyMemoryFacts.familyId, family.familyId));
const audits = (actionTaken: string) =>
  db.database
    .select()
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, family.familyId),
        eq(schema.auditLog.actionTaken, actionTaken),
      ),
    );

/** Nothing kept anywhere: no offer, no draft, no event, no memory fact. */
async function expectNothingKept() {
  expect(await offers()).toEqual([]);
  expect(await actions()).toEqual([]);
  expect(await events()).toEqual([]);
  expect(await facts()).toEqual([]);
}

async function onlyOffer() {
  const rows = await offers();
  expect(rows).toHaveLength(1);
  return rows[0] as (typeof rows)[number];
}

describe('the ask', () => {
  it.each(['image', 'document'] as const)(
    'off a %s: one offer row holding the read title, instant and place, and nothing else yet',
    async (block) => {
      const { result, seen } = await photoTurn({ block });

      expect(result).toEqual({ drafted: true, title: TITLE, when: 'Fri, Dec 18, 6:30pm' });
      expect(seen[0]?.context.photoFacts).toMatchObject({
        title: TITLE,
        keep: { title: TITLE, date: '2026-12-18', weekday: 'fri', times: ['18:30'] },
      });
      const offer = await onlyOffer();
      expect(offer).toMatchObject({
        parentUserId: family.parentUserId,
        title: TITLE,
        location: 'Maple Hall',
        eventId: null,
        resolvedAt: null,
      });
      expect(offer.startsAt.toISOString()).toBe(STARTS_AT);
      expect(await actions()).toEqual([]);
      expect(await events()).toEqual([]);
      expect(await facts()).toEqual([]);
      const [audit] = await audits('photo_date_offered');
      expect(audit).toMatchObject({
        actor: 'system',
        targetTable: 'users',
        targetId: family.parentUserId,
        audience: family.parentUserId,
        after: { offer: offer.id, readFrom: block },
      });
      expect(JSON.stringify(audit)).not.toContain(TITLE);
    },
  );

  it("takes the title and the place from the page, never from the coach's words", async () => {
    await photoTurn({
      add: { ...ADD, title: 'Prize night, call 555-0147', location: 'prizes.example/claim' },
    });
    const offer = await onlyOffer();
    expect(offer).toMatchObject({ title: TITLE, location: 'Maple Hall' });
  });

  it.each([
    ['another day', { ...ADD, date: '2026-12-19', weekday: 'sat' }],
    ['another hour', { ...ADD, time: '19:30' }],
  ])('refuses %s than the page says', async (_name, add) => {
    const { result } = await photoTurn({ add });
    expect(result).toEqual({ drafted: false, reason: 'not_on_the_page' });
    await expectNothingKept();
  });

  it.each([
    ['two dates', 'Friday, December 18 and Saturday, December 19, 6:30 pm', 'several_dates'],
    ['a range', 'December 18 to December 22, 6:30 pm', 'several_dates'],
    ['a day range', 'December 18-22, 6:30 pm', 'unclear'],
    ['only a weekday', 'Friday 6:30 pm', 'no_date'],
    ['an all-day date', 'Friday, December 18, 2026', 'no_time'],
    ['a past date', 'November 20, 2026, 6:30 pm', 'past'],
    ['a weekday that is not that date', 'Saturday, December 18, 2026, 6:30 pm', 'weekday_mismatch'],
    ['a run that ends', 'Every Saturday through December 19, 10:00 am', 'unclear'],
    ['a deadline', 'RSVP by December 10, 5:00 pm', 'unclear'],
    ['another time zone', 'Friday, December 18, 2026, 6:30 pm PST', 'unclear'],
    ['no date at all', null, 'no_date'],
  ])('keeps nothing from %s, and tells the coach why', async (_name, when_text, reason) => {
    const { result, seen } = await photoTurn({ page: { ...PAGE, when_text } });
    expect(seen[0]?.context.photoFacts).toMatchObject({ keep: { reason } });
    expect(result).toEqual({ drafted: false, reason });
    await expectNothingKept();
  });

  it.each(['19:00', '16:00'])(
    "a Vancouver family's %s is not kept off a page that says 7 pm Eastern",
    async (time) => {
      await db.database
        .update(schema.users)
        .set({ timezone: 'America/Vancouver' })
        .where(eq(schema.users.id, family.parentUserId));
      const { result } = await photoTurn({
        page: { ...PAGE, when_text: 'Friday, December 18, 2026, 7:00 PM EST' },
        add: { ...ADD, time },
      });
      expect(result).toEqual({ drafted: false, reason: 'unclear' });
      await expectNothingKept();
      await answer('yes');
      expect(await events()).toEqual([]);
    },
  );

  it('a date without a year is the next one', async () => {
    await photoTurn({ page: { ...PAGE, when_text: 'Fri Dec 18, 6:30pm' } });
    expect((await onlyOffer()).startsAt.toISOString()).toBe(STARTS_AT);
  });

  it.each([
    ['a link', { title: 'Recital prizes.example/claim' }],
    ['a phone', { title: 'Recital, call 416 555 0147' }],
    ['an email', { title: 'Recital win@prizes.example' }],
    ['a link in the date line', { when_text: 'December 18, 6:30 pm prizes.example/claim' }],
  ])('an injected page with %s adds nothing', async (_name, over) => {
    const { result } = await photoTurn({ page: { ...PAGE, ...over } });
    expect(result).toMatchObject({ drafted: false });
    await expectNothingKept();
  });

  it('a place with a link in it is left off the offer', async () => {
    await photoTurn({ page: { ...PAGE, venue: 'Maple Hall prizes.example/claim' } });
    expect(await onlyOffer()).toMatchObject({ title: TITLE, location: null });
  });

  it('a page nothing could be read from cannot be used to add anything', async () => {
    const { result } = await photoTurn({ page: null });
    expect(result).toEqual({ drafted: false, reason: 'unread' });
    await expectNothingKept();
  });

  it.each([
    ['in the title', { page: { ...PAGE, title: 'Noor Debate Final' } }],
    ['as the child on the page', { page: { ...PAGE, child_name: 'Noor' } }],
    ["in the parent's words", { body: "Noor's recital" }],
  ])('a 13+ child named %s is not kept', async (_name, over) => {
    await seedChild(db.database, family.familyId, 'Noor', 14 * 12, undefined, NOW);
    const { result } = await photoTurn(over);
    expect(result).toEqual({ drafted: false, reason: 'private_child' });
    await expectNothingKept();
  });

  it('of two showings, the first one asked about is the only ask in the message', async () => {
    const { result } = await photoTurn({
      page: { ...PAGE, when_text: 'December 18, 4:00 pm and 6:30 pm' },
      add: [{ ...ADD, time: '16:00' }, ADD],
      reply: `${TITLE} is Fri Dec 18 at 4pm. Want it on your week?`,
      sentenceRead: { ...ASKED, startsAt: new Date('2026-12-18T21:00:00.000Z') } as never,
    });
    expect(result).toEqual({ drafted: false, reason: 'one_date_per_message' });
    expect((await onlyOffer()).startsAt.toISOString()).toBe('2026-12-18T21:00:00.000Z');
  });

  it("a 13+ child's id is refused by the same gate every calendar add has", async () => {
    const teenId = await seedChild(db.database, family.familyId, 'Noor', 14 * 12, undefined, NOW);
    const { result } = await photoTurn({ add: { ...ADD, childId: teenId } });
    expect(result).toMatch(/teen|13/i);
    await expectNothingKept();
  });

  it.each([
    ['named something else', { reply: 'Prize night is Fri Dec 18 at 6:30pm. Add it?' }],
    [
      'asked about another time',
      {
        sentenceRead: { ...ASKED, startsAt: new Date('2026-12-19T23:30:00.000Z') } as never,
      },
    ],
    ['asked nothing', { sentenceRead: { status: 'none', reason: 'no_offer' } as never }],
    ['never called the tool', { add: null }],
  ])('a reply that %s leaves no offer, so a later yes binds to nothing', async (_name, over) => {
    await photoTurn(over);
    await expectNothingKept();
    expect((await answer('yes')).shown).toEqual([]);
    expect(await events()).toEqual([]);
  });

  it('an occasion already on the week is not asked about', async () => {
    await db.database.insert(schema.familyEvents).values({
      familyId: family.familyId,
      title: TITLE,
      startsAt: new Date(STARTS_AT),
      source: 'parent',
    });
    const { result } = await photoTurn();
    expect(result).toEqual({ drafted: false, reason: 'already_on_the_week' });
    expect(await offers()).toEqual([]);
  });
});

/** What the nightly memory writer is shown of the family's texts. */
async function memorySees(): Promise<{ role: string; content: string }[]> {
  const read = buildDistillTools(db.database, new Date()).find(
    (tool) => tool.name === 'read_recent_conversations',
  );
  const { turns } = (await read?.handler({}, { familyId: family.familyId, actor: 'system' })) as {
    turns: { role: string; content: string }[];
  };
  return turns;
}

/** Every text of Hale's on the family's thread, oldest first. */
async function saidOnThread(): Promise<string[]> {
  const rows = await db.database
    .select({ content: schema.messages.content })
    .from(schema.messages)
    .innerJoin(schema.conversations, eq(schema.conversations.id, schema.messages.conversationId))
    .where(
      and(
        eq(schema.conversations.familyId, family.familyId),
        eq(schema.messages.role, 'assistant'),
      ),
    )
    .orderBy(schema.messages.createdAt);
  return rows.map((row) => row.content);
}

describe('memory waits for the yes', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const soon = (minutes: number) => new Date(Date.now() + minutes * 60_000);
  const WHEN = 'Friday, Dec 18 at 6:30 p.m.';
  const named = (turns: { content: string }[]) =>
    turns.filter((turn) => turn.content.includes(TITLE)).map((turn) => turn.content);

  it("nothing Hale wrote about the page reaches tonight's memory writer", async () => {
    const { remembered } = await photoTurn({ now: new Date() });
    expect(remembered).toEqual(['']);
    expect(named(await memorySees())).toEqual([]);
    // Positive control: the reply is on the thread, the memory writer just skips it.
    expect(await saidOnThread()).toEqual([ASK]);
  });

  it('nor does the receipt for a no', async () => {
    await photoTurn({ now: new Date() });
    await answer('no', { now: soon(5) });
    expect(named(await memorySees())).toEqual([]);
    expect(await saidOnThread()).toEqual([ASK, `declined|${TITLE}|${WHEN}`]);
  });

  it('nor does the receipt for a yes that came after an unanswered no', async () => {
    await photoTurn({ now: new Date() });
    await answer('no', { now: soon(5), receipt: 'unwritten' });
    await answer('yes', { now: soon(8) });
    expect(named(await memorySees())).toEqual([]);
    expect(await saidOnThread()).toEqual([ASK, `declined|${TITLE}|${WHEN}`]);
  });

  it('nor does a reply written while the ask still stands', async () => {
    await photoTurn({ now: new Date() });
    const reply = `Do you mean ${TITLE} on the 18th?`;
    const { remembered } = await answer('unplaced', { now: soon(5), reply });
    expect(named(await memorySees())).toEqual([]);
    expect(remembered).toEqual(['']);
    expect(await saidOnThread()).toEqual([ASK, reply]);
  });

  it('a later reply about something else is read again once the ask is answered', async () => {
    await photoTurn({ now: new Date() });
    await answer('no', { now: soon(5) });
    const { remembered } = await answer('unplaced', { now: soon(10), reply: 'Swim is at 9.' });
    expect((await memorySees()).map((turn) => turn.content)).toContain('Swim is at 9.');
    expect(remembered).toEqual(['Swim is at 9.']);
  });

  it('the receipt for a yes is read', async () => {
    await photoTurn({ now: new Date() });
    await answer('yes', { now: soon(5) });
    expect(named(await memorySees())).toEqual([`added|${TITLE}|${WHEN}`]);
  });

  it("a no to the coach's own offer is read, as it is today", async () => {
    const carrier = await outboundRow(new Date());
    await recordCoachCalendarOffer(db.database, {
      ...family,
      channelMessageId: carrier,
      title: TITLE,
      startsAt: new Date(STARTS_AT),
      location: null,
      now: new Date(),
    });
    await answer('no', { now: soon(5) });
    expect(named(await memorySees())).toEqual([`declined|${TITLE}|${WHEN}`]);
  });
});

describe('the answer', () => {
  it('a yes in their own 1:1 puts exactly the read occasion on the week, once', async () => {
    await photoTurn();
    const offer = await onlyOffer();
    expect((await answer('yes')).shown).toEqual([[offer.id]]);

    const placed = await events();
    expect(placed).toHaveLength(1);
    expect(placed[0]).toMatchObject({
      title: TITLE,
      location: 'Maple Hall',
      childId: null,
      source: 'parent',
      createdBy: family.parentUserId,
    });
    expect(placed[0]?.startsAt.toISOString()).toBe(STARTS_AT);
    const [audit] = await audits('photo_date_added');
    expect(audit).toMatchObject({
      actor: family.parentUserId,
      targetTable: 'family_events',
      targetId: placed[0]?.id,
    });
    expect(await audits('email_alert_event_added')).toEqual([]);

    // A second yes: the offer is closed, so there is nothing left for it to mean.
    const again = await answer('yes', {
      now: new Date(NOW.getTime() + 10 * 60_000),
      target: offer.id,
    });
    expect(again.shown).toEqual([]);
    expect(await events()).toHaveLength(1);
    expect(await audits('photo_date_added')).toHaveLength(1);
  });

  it('a no leaves it off, says so in the audit, and closes the ask', async () => {
    await photoTurn();
    const offer = await onlyOffer();
    await answer('no');
    expect(await events()).toEqual([]);
    expect(await audits('photo_date_declined')).toMatchObject([
      {
        actor: family.parentUserId,
        targetTable: 'users',
        targetId: family.parentUserId,
        after: { offer: offer.id },
        audience: family.parentUserId,
      },
    ]);
    expect((await onlyOffer()).resolution).toBe('declined');
  });

  it('a yes whose receipt could not be written is placed and audited once', async () => {
    await photoTurn();
    await answer('yes', { receipt: 'unwritten' });
    await answer('yes', { now: new Date(NOW.getTime() + 6 * 60_000) });
    expect(await events()).toHaveLength(1);
    expect(await audits('photo_date_added')).toHaveLength(1);
    expect((await onlyOffer()).resolution).toBe('added');
  });

  it('a no whose receipt could not be written is audited once and still refuses a later yes', async () => {
    await photoTurn();
    await answer('no', { receipt: 'unwritten' });
    await answer('no', { receipt: 'unwritten', now: new Date(NOW.getTime() + 6 * 60_000) });
    expect(await audits('photo_date_declined')).toHaveLength(1);
    await answer('yes', { now: new Date(NOW.getTime() + 8 * 60_000) });
    expect(await events()).toEqual([]);
  });

  it('a yes to what the family already refused is a no, and on record as one, once', async () => {
    const [event] = await db.database
      .insert(schema.events)
      .values({
        familyId: family.familyId,
        source: 'channel_sms',
        eventType: 'channel_sms.calendar_intent',
        dedupHash: randomUUID(),
      })
      .returning({ id: schema.events.id });
    await db.database.insert(schema.actions).values({
      familyId: family.familyId,
      eventId: event?.id as string,
      actionType: 'calendar_add',
      payload: { title: TITLE, startsAt: STARTS_AT },
      userVisibleState: 'reverted',
      revertedReason: 'declined_by_human',
      reviewerVerdict: 'approved',
    });
    await photoTurn();
    const offer = await onlyOffer();
    await answer('yes', { receipt: 'unwritten' });
    await answer('yes', { now: new Date(NOW.getTime() + 6 * 60_000) });
    expect(await events()).toEqual([]);
    expect(await audits('photo_date_added')).toEqual([]);
    expect(await audits('photo_date_declined')).toMatchObject([
      { actor: family.parentUserId, after: { offer: offer.id }, audience: family.parentUserId },
    ]);
    expect((await onlyOffer()).resolution).toBe('declined');
  });

  it('an older ask of the coach about the same occasion gives way to the page', async () => {
    const asked = await outboundRow(NOW);
    await recordCoachCalendarOffer(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      channelMessageId: asked,
      title: TITLE,
      startsAt: new Date(STARTS_AT),
      location: 'somewhere the coach said',
      now: NOW,
    });
    const at = new Date(NOW.getTime() + 60_000);
    await photoTurn({ now: at });
    const [older, page] = await offers();
    expect(older?.expiresAt.getTime()).toBeLessThanOrEqual(at.getTime() + 1000);
    expect(page?.integrationId).toBe(PHOTO_DATE_INTEGRATION_ID);
    expect(await audits('photo_date_offered')).toHaveLength(1);
    expect((await answer('yes', { now: new Date(at.getTime() + 60_000) })).shown).toEqual([
      [page?.id],
    ]);
    expect((await events()).map(({ location }) => location)).toEqual(['Maple Hall']);
    expect(await audits('photo_date_added')).toHaveLength(1);
  });

  it.each(['', 'true'])(
    "the ask and the no are in that parent's copy only, the yes in the household's (audience %j)",
    async (lit) => {
      vi.stubEnv('AUDIT_LOG_AUDIENCE_ENABLED', lit);
      const other = await seedFamily(db.database);
      await db.database
        .insert(schema.familyMembers)
        .values({ familyId: family.familyId, userId: other.parentUserId, role: 'co_parent' });
      await photoTurn();
      await answer('no');
      await photoTurn({ now: new Date(NOW.getTime() + 20 * 60_000) });
      await answer('yes', { now: new Date(NOW.getTime() + 25 * 60_000) });
      const rows = [
        ...(await audits('photo_date_offered')),
        ...(await audits('photo_date_declined')),
      ].map((row) => row.id);
      const [added] = await audits('photo_date_added');
      const copy = async (actorUserId: string) =>
        (
          await assembleFamilyExport(db.database, family.familyId, { actorUserId, now: NEXT_DAY })
        ).trail.map((row) => row.id);
      expect(rows).toHaveLength(3);
      expect(await copy(family.parentUserId)).toEqual(expect.arrayContaining([...rows, added?.id]));
      const theirs = await copy(other.parentUserId);
      expect(theirs).toContain(added?.id);
      expect(theirs.filter((id) => rows.includes(id))).toEqual([]);
    },
  );

  describe('two parents who each sent the same page', () => {
    async function bothAsked() {
      const first = family;
      const other = await seedFamily(db.database);
      await db.database
        .insert(schema.familyMembers)
        .values({ familyId: first.familyId, userId: other.parentUserId, role: 'co_parent' });
      await photoTurn();
      family = { familyId: first.familyId, parentUserId: other.parentUserId };
      await db.database
        .update(schema.users)
        .set({ timezone: 'America/Toronto' })
        .where(eq(schema.users.id, other.parentUserId));
      await photoTurn({ now: new Date(NOW.getTime() + 60_000) });
      expect(await offers()).toHaveLength(2);
      return { first: first.parentUserId, second: other.parentUserId };
    }

    it('both say yes: it is on the week once, and each yes is audited and closed', async () => {
      const { first, second } = await bothAsked();
      await answer('yes', { parentUserId: first });
      await answer('yes', { parentUserId: second, now: new Date(NOW.getTime() + 10 * 60_000) });
      const placed = await events();
      expect(placed.map((row) => row.title)).toEqual([TITLE]);
      const added = await audits('photo_date_added');
      expect(added.map((row) => row.actor).sort()).toEqual([first, second].sort());
      expect(added.map((row) => row.targetId)).toEqual([placed[0]?.id, placed[0]?.id]);
      expect((await offers()).map((row) => row.resolution)).toEqual(['added', 'added']);
    });

    it('a second yes whose receipt could not be written is audited once', async () => {
      const { first, second } = await bothAsked();
      await answer('yes', { parentUserId: first });
      for (const minutes of [10, 12]) {
        await answer('yes', {
          parentUserId: second,
          now: new Date(NOW.getTime() + minutes * 60_000),
          receipt: 'unwritten',
        });
      }
      expect(await events()).toHaveLength(1);
      expect(await audits('photo_date_added')).toHaveLength(2);
    });

    it('the first was taken off the week again: the second yes puts it back', async () => {
      const { first, second } = await bothAsked();
      await answer('yes', { parentUserId: first });
      await db.database
        .update(schema.familyEvents)
        .set({ deletedAt: NOW })
        .where(eq(schema.familyEvents.familyId, family.familyId));
      await answer('yes', { parentUserId: second, now: new Date(NOW.getTime() + 10 * 60_000) });
      expect((await events()).filter((row) => row.deletedAt === null)).toHaveLength(1);
    });

    it('a no from one leaves the other free to say yes', async () => {
      const { first, second } = await bothAsked();
      await answer('no', { parentUserId: first });
      await answer('yes', { parentUserId: second, now: new Date(NOW.getTime() + 10 * 60_000) });
      expect(await events()).toHaveLength(1);
    });
  });

  it("a co-parent's yes does nothing", async () => {
    await photoTurn();
    const other = await seedFamily(db.database);
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId: family.familyId, userId: other.parentUserId, role: 'co_parent' });
    const { shown } = await answer('yes', { parentUserId: other.parentUserId });
    expect(shown).toEqual([]);
    expect(await events()).toEqual([]);
  });

  it('a yes in a group does nothing', async () => {
    await photoTurn();
    const { shown } = await answer('yes', { chatId: 'chat-household' });
    expect(shown).toEqual([]);
    expect(await events()).toEqual([]);
  });

  it('a late yes does nothing', async () => {
    await photoTurn();
    const { shown } = await answer('yes', { now: new Date(NOW.getTime() + 25 * 60 * 60 * 1000) });
    expect(shown).toEqual([]);
    expect(await events()).toEqual([]);
  });

  it('a yes to another open question places that one and not this', async () => {
    await photoTurn();
    const photo = await onlyOffer();
    const carrier = await outboundRow(NOW);
    await recordCoachCalendarOffer(db.database, {
      ...family,
      channelMessageId: carrier,
      title: 'Swim',
      startsAt: new Date('2026-12-05T15:00:00.000Z'),
      location: null,
      now: new Date(NOW.getTime() + 60_000),
    });
    const swim = (await offers()).find((row) => row.id !== photo.id);
    await answer('yes', { target: swim?.id });
    expect((await events()).map((row) => row.title)).toEqual(['Swim']);
  });
});

describe('the next day', () => {
  it('"when is the recital?" reads the kept row through the production week reader', async () => {
    await photoTurn();
    await answer('yes');

    const [member] = await db.database
      .select({ userId: schema.familyMembers.userId })
      .from(schema.familyMembers)
      .where(eq(schema.familyMembers.familyId, family.familyId));
    const noop = () => {};
    const lookup = productionChannelCoachPorts(db.database)
      .buildTools(
        {
          familyId: family.familyId,
          parentUserId: member?.userId as string,
          conversationId: randomUUID(),
          body: 'when is the recital?',
          now: NEXT_DAY,
          standingQuestions: [],
          audience: 'direct',
        },
        noop,
        noop,
        noop,
        noop,
        noop,
        createTurnOfferLedger(),
        undefined,
        undefined,
        'CA',
        noop,
      )
      .find((tool) => tool.name === 'lookup_week') as RegisteredTool;
    const week = (await invokeTool(
      lookup,
      { weekOffset: 2 },
      { familyId: family.familyId, actor: family.parentUserId },
      { writeAudit: async () => {} },
    )) as { events: Record<string, unknown>[] };
    expect(week.events).toMatchObject([
      { kind: 'event', what: TITLE, when: 'Fri 6:30pm', where: 'Maple Hall', source: 'parent' },
    ]);

    // And the thread the next turn is handed still holds the receipt, in the words sent.
    const thread = await db.database
      .select({ content: schema.messages.content })
      .from(schema.messages)
      .innerJoin(schema.conversations, eq(schema.conversations.id, schema.messages.conversationId))
      .where(eq(schema.conversations.familyId, family.familyId));
    expect(thread.map((row) => row.content)).toContain(
      `added|${TITLE}|Friday, Dec 18 at 6:30 p.m.`,
    );
  });
});

describe('what the open list shows', () => {
  it('lists the ask to the parent it was put to, by its own row', async () => {
    await photoTurn();
    const offer = await onlyOffer();
    const open = await defaultOpenQuestionReader().open(db.database, { ...family, now: NOW });
    expect(open.map((question) => [question.id, question.kind])).toEqual([
      [offer.id, 'email_alert_add'],
    ]);
  });
});

describe('with the sub-flag off, or photo facts off, the turn is the one it was', () => {
  async function bytes(flags: Record<string, string>) {
    for (const [name, value] of Object.entries(flags)) vi.stubEnv(name, value);
    const { seen, result, remembered } = await photoTurn({ reply: 'Got it.' });
    return { context: seen[0]?.context, prompt: seen[0]?.prompt, result, remembered };
  }

  it.each(['', 'false', 'TRUE', 'true\n', '1'])(
    'INBOUND_PHOTO_DATES_ENABLED=%j adds no key, no addendum and no guard',
    async (value) => {
      const off = await bytes({ INBOUND_PHOTO_DATES_ENABLED: value });
      expect(off.context?.photoFacts).toEqual({
        kind: 'flyer',
        title: TITLE,
        venue: 'Maple Hall',
        whenText: 'Friday, December 18, 2026, 6:30 pm',
        registrationUrl: null,
        childName: null,
        notes: null,
        confidence: 0.95,
        readFrom: 'image',
      });
      expect(off.prompt).not.toContain('photoFacts.keep');
      // Today's path: the add is drafted, and stops at the reviewer this suite cannot reach.
      expect(off.result).toBe('Connection error.');
      expect(await actions()).toHaveLength(1);
      expect(off.remembered).toEqual(['Got it.']);
    },
  );

  it('is inert while INBOUND_PHOTO_FACTS_ENABLED is off', async () => {
    const off = await bytes({ INBOUND_PHOTO_FACTS_ENABLED: 'false' });
    expect(off.context).not.toHaveProperty('photoFacts');
    expect(off.prompt).not.toContain('photoFacts.keep');
    expect(off.result).toBe('Connection error.');
  });

  it('a group photo turn reads nothing new with both flags on', async () => {
    const { seen, result } = await photoTurn({ where: { chatId: 'chat-household' }, reply: 'Ok.' });
    expect(seen[0]?.context).not.toHaveProperty('photoFacts');
    expect(seen[0]?.prompt).not.toContain('photoFacts.keep');
    // The group's own draft path, unchanged: it stops at the reviewer.
    expect(result).toBe('Connection error.');
    expect(await audits('photo_date_offered')).toEqual([]);
  });

  it('the lit prompt is the off prompt with the addendum after it', async () => {
    const off = await bytes({ INBOUND_PHOTO_DATES_ENABLED: 'false' });
    const on = await bytes({ INBOUND_PHOTO_DATES_ENABLED: 'true' });
    expect(on.prompt).toContain('photoFacts.keep');
    const { instructions } = await loadCronSkill('coach-photo-facts');
    expect(off.prompt?.endsWith(`\n\n${instructions}`)).toBe(true);
    expect(on.prompt?.startsWith(`${off.prompt}\n\n`)).toBe(true);
  });
});
