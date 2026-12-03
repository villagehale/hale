import { createHash } from 'node:crypto';
import { schema } from '@hale/db';
import { and, asc, eq, like } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelMessageReceivedJob } from '~/lib/channel/inbound-route';
import { type LinqFault, fakeLinq, linqTimeout } from '~/lib/channel/linq/one-linq-key.fixture';
import { LinqSendError, createLinqPhoneTransport } from '~/lib/channel/linq/transport';
import type { PlanOffer } from '~/lib/channel/plan/offer';
import { loadReconcileView } from '~/lib/channel/reconcile/view';
import { createInboundBurst } from '~/lib/channel/router/burst';
import { createDisambiguationStore } from '~/lib/channel/router/disambiguation';
import { createReplyTransport } from '~/lib/channel/router/reply-transport';
import {
  type ChannelRouterDeps,
  type DeterministicHandler,
  routeChannelMessage,
} from '~/lib/channel/router/route';
import { darkSideTurn } from '~/lib/channel/router/side-turn.fixture';
import {
  auditSmokeAlarmClaim,
  auditTurnLedger,
  loadInboundContext,
} from '~/lib/channel/router/wiring';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { calendarOffersIdle } from '~/lib/integrations/calendar-offer-read';
import { reportTurnFailures } from '~/lib/monitoring/failure-page';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';

/**
 * VIL-749 · a reply has one Linq key inside ONE delivery, whatever form it goes in, and
 * across deliveries it does what main does: a later one writes new words, so it never sends
 * them under an earlier one's key. The real router, DDL, turn ledger and Linq door, with only
 * `fetch` stubbed. What the models say (the coach, the effect read, the offer read) is the
 * cached evals' job (rule #8), so they are stand-ins.
 */

const effect = vi.hoisted(() => ({
  chosen: null as null | { type: 'screen'; name: 'confetti' },
}));
vi.mock('~/lib/channel/linq/effect', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/lib/channel/linq/effect')>();
  return {
    ...actual,
    sharedLinqEffectDecider: () => ({ decide: async () => ({ effect: effect.chosen }) }),
  };
});

vi.mock('~/lib/channel/linq/edit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/lib/channel/linq/edit')>();
  return { ...actual, sharedLinqEditDecider: () => ({ decide: async () => ({ edit: null }) }) };
});

vi.mock('~/lib/monitoring/failure-page', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/lib/monitoring/failure-page')>();
  return { ...actual, reportTurnFailures: vi.fn(actual.reportTurnFailures) };
});

const FLAG = 'ONE_LINQ_KEY_PER_MESSAGE_ENABLED';
const PHONE = '+15550000123';
const ANSWER = 'the answer';
const APOLOGY = 'the line after a broken turn';
const PLAN: PlanOffer = { topic: 'sleep', childId: null, sentence: 'Shall I plan it?' };
const CONFETTI = { type: 'screen', name: 'confetti' } as const;
const CRYPTO_KEY = Buffer.alloc(32, 7).toString('base64');

let db: TestDb;

beforeAll(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', CRYPTO_KEY);
  db = await createTestDb();
}, 120_000);

afterAll(async () => {
  await db.close();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', CRYPTO_KEY);
  for (const name of [
    'VERCEL_ENV',
    'PREVIEW_CAPTURE_TRANSPORT',
    'PROACTIVE_CADENCE',
    'ACK_ETA_ENABLED',
    'LINQ_EFFECTS_ENABLED',
    'LINQ_STICKERS_ENABLED',
    'LINQ_MESSAGE_EDIT_ENABLED',
    'LINQ_VOICE_MEMOS_ENABLED',
    'COACH_BUBBLES_ENABLED',
  ]) {
    vi.stubEnv(name, 'false');
  }
  vi.stubEnv('VERCEL_ENV', '');
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_FROM_E164', '+15555550199');
  vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', 'true');
  vi.stubEnv(FLAG, 'true');
  effect.chosen = null;
  vi.mocked(reportTurnFailures).mockClear();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await db.exec('truncate table families, users, rate_limits cascade');
});

async function seedText(): Promise<ChannelMessageReceivedJob> {
  const fam = await seedFamily(db.database, 'One key');
  await db.database.insert(schema.parentChannels).values({
    familyId: fam.familyId,
    userId: fam.parentUserId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(PHONE),
    phoneE164Hash: phoneBlindIndex(PHONE),
    verifiedAt: new Date(),
  });
  const arrived = new Date(Date.now() - 6_000);
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: fam.familyId,
      parentUserId: fam.parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      providerMessageId: 'in-1',
      providerChatId: 'chat-1to1',
      providerService: 'iMessage',
      status: 'delivered',
      body: 'an invented ask',
      inGroup: false,
      createdAt: arrived,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('seed: channel_messages insert returned no row');
  return {
    family_id: fam.familyId,
    parent_user_id: fam.parentUserId,
    channel_message_id: row.id,
    provider_message_id: 'in-1',
    received_at: arrived.toISOString(),
    in_group: false,
  };
}

function coachSaying(
  reply: string,
  { planOffer = null }: { planOffer?: PlanOffer | null } = {},
): ChannelRouterDeps['coach'] {
  return {
    async respond() {
      return { reply, planOffer, activityPromise: null, spotWatch: null };
    },
  };
}

function handlerSaying(reply: string): DeterministicHandler {
  return {
    name: 'invented',
    async detects() {
      return true;
    },
    async handle() {
      return { claimed: true, outcome: 'answered', reply };
    },
  };
}

function routerDeps(
  linq: { fetch: typeof fetch },
  over: Partial<ChannelRouterDeps>,
): ChannelRouterDeps {
  const database = db.database;
  const now = () => new Date();
  return {
    database,
    loadContext: loadInboundContext,
    transport: createReplyTransport({ phone: createLinqPhoneTransport({ fetch: linq.fetch }) }),
    handlers: [],
    offDomain: {
      consider: async (input) => {
        input.onScreened?.({ lane: 'in_domain', category: null, fallback: null, language: null });
        return { status: 'in_domain', fallback: null };
      },
    },
    coach: coachSaying(ANSWER),
    smokeAlarm: auditSmokeAlarmClaim(database),
    turns: auditTurnLedger(database),
    burst: createInboundBurst(database, {
      enabled: () => false,
      reader: { read: async () => ({ status: 'unavailable', reason: 'model_failed' }) },
      now,
      sleep: async () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
    }),
    sideTurn: darkSideTurn(),
    // The function dies in the failure path, before any ledger row: the next delivery is fresh.
    apology: { compose: async () => Promise.reject(new Error('the function died')) },
    holdingLine: { compose: async () => ({ status: 'composed', line: 'on it' }) },
    holdingTapback: { compose: async () => ({ status: 'composed', reaction: { type: 'like' } }) },
    ackEta: {
      reader: { read: async () => ({ status: 'read', task: 'none' }) },
      writer: {
        ack: async () => ({ status: 'unavailable', reason: 'client_unavailable' }),
        lateNote: async () => ({ status: 'unavailable', reason: 'client_unavailable' }),
      },
      record: async () => ({ status: 'not_recorded', reason: 'write_failed' }),
      promiseFor: async () => false,
      page: async () => 'paged',
    },
    bubbleGapMs: 0,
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
    ...over,
  };
}

/** Linq as the only network. Typing and read receipts carry no message and are not POSTs. */
function linqWith(faults: readonly LinqFault[] = [], opts: Parameters<typeof fakeLinq>[1] = {}) {
  const linq = fakeLinq(faults, opts);
  vi.stubGlobal('fetch', linq.fetch);
  return linq;
}

/** The process dies right after Linq answered the first send. */
function dyingAfterFirstSend(linq: { fetch: typeof fetch }): ChannelRouterDeps['transport'] {
  const real = createReplyTransport({ phone: createLinqPhoneTransport({ fetch: linq.fetch }) });
  let sends = 0;
  return {
    async send(input) {
      const sent = await real.send(input);
      sends += 1;
      if (sends === 1) throw new Error('the function died');
      return sent;
    },
  };
}

/** The key main has given a bubble of a several-bubble answer since VIL-611. */
const replyKey = (job: ChannelMessageReceivedJob, part = '0') =>
  createHash('sha256').update(`turn-reply:${job.channel_message_id}:${part}`).digest('hex');

async function auditOf(job: ChannelMessageReceivedJob, action: string) {
  return db.database
    .select({ after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.targetId, job.channel_message_id),
        eq(schema.auditLog.actionTaken, action),
      ),
    );
}

/** The turn ended as one whose reply Linq may have, which is what #ops is paged about. */
const unconfirmed = async (job: ChannelMessageReceivedJob) =>
  (await auditOf(job, 'sms_turn_failed')).some(
    (row) => (row.after as { reason?: string }).reason === 'send_unconfirmed',
  );

const outRows = (job: ChannelMessageReceivedJob) =>
  db.database
    .select({
      templateKey: schema.channelMessages.templateKey,
      status: schema.channelMessages.status,
      errorCode: schema.channelMessages.errorCode,
    })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, job.family_id),
        eq(schema.channelMessages.direction, 'out'),
      ),
    )
    .orderBy(asc(schema.channelMessages.createdAt));

/** The queue hands each delivery its own copy of the job. */
const delivery = (job: ChannelMessageReceivedJob) => ({ ...job });

const APOLOGISING: Partial<ChannelRouterDeps> = {
  apology: { compose: async () => ({ status: 'composed', reply: APOLOGY }) },
};
const REFUSED = { status: 400, landed: false, beforeKey: true as const };
const LANDED_OR_NOT: Array<[string, boolean]> = [
  ['Linq took it', true],
  ['Linq did not', false],
];

describe("a reply's forms, inside one delivery", () => {
  for (const [who, over] of [
    ["the coach's answer", {}],
    ['a handler reply', { handlers: [handlerSaying(ANSWER)] }],
  ] as Array<[string, Partial<ChannelRouterDeps>]>) {
    it.each(LANDED_OR_NOT)(
      `${who}: a 409 and %s: the plain form keeps the key, one bubble, and the turn is answered`,
      async (_n, landed) => {
        const linq = linqWith([{ status: 409, landed }]);
        const job = await seedText();

        await routeChannelMessage(routerDeps(linq, over), delivery(job));

        expect(linq.posts).toHaveLength(2);
        expect(new Set(linq.keys()).size).toBe(1);
        expect(linq.bubbles).toEqual([ANSWER]);
        expect(await auditOf(job, 'sms_turn_answered')).toHaveLength(1);
      },
    );

    it(`${who}: a thread refused for certain, remembered by Linq: the plain form has its own key`, async () => {
      const linq = linqWith([{ status: 400, landed: false }], { remembersRefusals: true });
      const job = await seedText();

      await routeChannelMessage(routerDeps(linq, over), delivery(job));

      expect(linq.posts).toHaveLength(2);
      expect(new Set(linq.keys()).size).toBe(2);
      expect(linq.bubbles).toEqual([ANSWER]);
    });
  }

  it('a 409, then its plain form refused: no line stands in for an answer Linq may have', async () => {
    const linq = linqWith([
      { status: 409, landed: true },
      { status: 400, landed: false, beforeKey: true },
    ]);
    const job = await seedText();

    const result = await routeChannelMessage(routerDeps(linq, APOLOGISING), delivery(job));

    expect(result.status).toBe('agent_failed');
    expect(linq.bubbles).toEqual([ANSWER]);
    expect(await unconfirmed(job)).toBe(true);
  });
});

describe('a reply sent with an effect, inside one delivery', () => {
  beforeEach(() => {
    vi.stubEnv('LINQ_EFFECTS_ENABLED', 'true');
    effect.chosen = CONFETTI;
  });

  it('positive control: the effect form is the reply, one POST', async () => {
    const linq = linqWith();
    const job = await seedText();

    const result = await routeChannelMessage(routerDeps(linq, {}), delivery(job));

    expect(result.status).toBe('agent_replied');
    expect(linq.posts).toEqual([
      {
        key: expect.stringMatching(/^[0-9a-f]{64}$/),
        text: ANSWER,
        replyTo: 'in-1',
        effect: 'confetti',
      },
    ]);
  });

  for (const landed of [true, false]) {
    const twice = (status: number) => [
      { status, landed },
      { status, landed: false },
    ];
    it.each([
      ['a 408', twice(408), 3],
      ['a 409', twice(409), 3],
      ['a 425', twice(425), 3],
      ['a 429', [{ status: 429, landed }], 2],
      ['a dropped connection', [{ drop: 'network', landed }], 2],
      [
        'a 400 in its thread, then a 409 plain',
        [
          { status: 400, landed: false },
          { status: 409, landed },
        ],
        3,
      ],
    ] as Array<[string, LinqFault[], number]>)(
      `%s, ${landed ? 'taken' : 'not taken'}: the words keep the key, one bubble`,
      async (_n, faults, posts) => {
        const linq = linqWith(faults);
        const job = await seedText();

        const result = await routeChannelMessage(routerDeps(linq, {}), delivery(job));

        expect(result.status).toBe('agent_replied');
        expect(linq.posts).toHaveLength(posts);
        expect(new Set(linq.keys()).size).toBe(1);
        expect(linq.posts.at(-1)?.effect).toBeUndefined();
        expect(linq.bubbles).toEqual([ANSWER]);
      },
    );
  }

  it.each([400, 403, 404, 422])(
    'a %i in every form, remembered by Linq: the words take their own key and land once',
    async (status) => {
      const refused = { status, landed: false };
      const linq = linqWith([refused, refused], { remembersRefusals: true });
      const job = await seedText();

      const result = await routeChannelMessage(routerDeps(linq, {}), delivery(job));

      expect(result.status).toBe('agent_replied');
      const [threaded, plain, words, ...more] = linq.keys();
      expect(plain).toBe(threaded);
      expect(words).not.toBe(threaded);
      expect(more).toEqual([]);
      expect(linq.bubbles).toEqual([ANSWER]);
    },
  );

  it.each([
    ['a 503', { status: 503, landed: true }],
    ['a timeout', linqTimeout(true)],
  ] as Array<[string, LinqFault]>)(
    '%s: the words are not sent, the row says nobody saw Linq take it, and it pages',
    async (_n, fault) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const linq = linqWith([fault]);
      const job = await seedText();

      await routeChannelMessage(routerDeps(linq, {}), delivery(job));

      expect(linq.posts).toHaveLength(1);
      expect(await outRows(job)).toEqual([
        { templateKey: 'linq:effect', status: 'queued', errorCode: 'delivery_unknown' },
      ]);
      expect(error.mock.calls.map(([line]) => line?.page)).toContain(
        'linq_effect_delivery_unknown',
      );
    },
  );

  it.each([
    ['a 409', { status: 409, landed: true }, 2],
    ['a dropped connection', { drop: 'network', landed: true }, 1],
  ] as Array<[string, LinqFault, number]>)(
    'taken with %s, then its threaded words refused: the plain words keep the key, one bubble',
    async (_n, fault, refusals) => {
      const linq = linqWith([fault, ...Array.from({ length: refusals }, () => REFUSED)]);
      const job = await seedText();

      const result = await routeChannelMessage(routerDeps(linq, {}), delivery(job));

      expect(result.status).toBe('agent_replied');
      expect(linq.posts).toHaveLength(refusals + 2);
      expect(new Set(linq.keys()).size).toBe(1);
      expect(linq.bubbles).toEqual([ANSWER]);
    },
  );

  it.each([
    ['one bubble', ANSWER, 'false', ANSWER],
    ['the first of several', 'one\ntwo', 'true', 'one'],
  ])(
    'taken with a 409, then its words refused (%s): no line stands in for a reply Linq may have',
    async (_n, says, bubbles, landed) => {
      vi.stubEnv('COACH_BUBBLES_ENABLED', bubbles);
      const linq = linqWith([{ status: 409, landed: true }, REFUSED, REFUSED, REFUSED]);
      const job = await seedText();

      const result = await routeChannelMessage(
        routerDeps(linq, { ...APOLOGISING, coach: coachSaying(says) }),
        delivery(job),
      );

      expect(result.status).toBe('agent_failed');
      expect(new Set(linq.keys()).size).toBe(1);
      expect(linq.bubbles).toEqual([landed]);
      expect(await unconfirmed(job)).toBe(true);
    },
  );

  it('the first of several, taken with a 409 and its threaded words refused: one key, and the rest follow', async () => {
    vi.stubEnv('COACH_BUBBLES_ENABLED', 'true');
    const linq = linqWith([{ status: 409, landed: true }, REFUSED, REFUSED]);
    const job = await seedText();

    await routeChannelMessage(routerDeps(linq, { coach: coachSaying('one\ntwo') }), delivery(job));

    const first = replyKey(job);
    expect(linq.keys()).toEqual([first, first, first, first, replyKey(job, '1')]);
    expect(linq.bubbles).toEqual(['one', 'two']);
  });

  it.each(['true', 'false'])(
    'the first of several, refused for certain (flag %s): its words go under the key main gives them',
    async (flag) => {
      vi.stubEnv(FLAG, flag);
      vi.stubEnv('COACH_BUBBLES_ENABLED', 'true');
      const refused = { status: 400, landed: false };
      const linq = linqWith([refused, refused]);
      const job = await seedText();

      await routeChannelMessage(
        routerDeps(linq, { coach: coachSaying('one\ntwo') }),
        delivery(job),
      );

      const words = linq.posts.filter((post) => post.effect === undefined);
      expect(words.map((post) => post.key)).toEqual([replyKey(job), replyKey(job, '1')]);
      expect(linq.bubbles).toEqual(['one', 'two']);
    },
  );

  it('with the flag off, a 409 the effect may have landed is not a second bubble', async () => {
    vi.stubEnv(FLAG, 'false');
    const linq = linqWith([{ status: 409, landed: true }]);
    const job = await seedText();

    const result = await routeChannelMessage(routerDeps(linq, {}), delivery(job));

    // The reply's key is the inbound's whether or not the flag is on, so the words
    // are the effect's send. Linq already took it: one bubble.
    expect(result.status).toBe('agent_replied');
    expect(new Set(linq.keys()).size).toBe(1);
    expect(linq.bubbles).toEqual([ANSWER]);
  });
});

/**
 * A later delivery of a parent's text does not write a second reply. The send key is the
 * inbound's, so a retry is the same send, and a turn that already handed a bubble to Linq
 * is claimed. Each story is run with the flag on and off, and the two must be the same in
 * everything that is sent and everything that is written down.
 */
describe('across deliveries a reply does what main does, flag on and flag off', () => {
  const OFFER = 'Want me to add Invented class?';
  const offering = {
    ...calendarOffersIdle,
    readCoach: async (input: { text: string }) =>
      input.text.includes(OFFER)
        ? {
            status: 'offer' as const,
            title: 'Invented class',
            startsAt: new Date(Date.now() + 3 * 24 * 60 * 60_000),
            location: null,
          }
        : { status: 'none' as const, reason: 'no_offer' as const },
  } as ChannelRouterDeps['calendarOffers'];

  type Story = {
    faults: LinqFault[];
    /** The process dies right after Linq took this delivery's first send. */
    dies?: true;
    first: Partial<ChannelRouterDeps>;
    second: Partial<ChannelRouterDeps>;
    bubblesLit?: true;
  };

  async function tell(flag: string, story: Story) {
    vi.stubEnv(FLAG, flag);
    vi.stubEnv('COACH_BUBBLES_ENABLED', story.bubblesLit ? 'true' : 'false');
    vi.mocked(reportTurnFailures).mockClear();
    const linq = linqWith(story.faults);
    const job = await seedText();
    const planned: unknown[] = [];
    const lit = (over: Partial<ChannelRouterDeps>) =>
      routerDeps(linq, {
        calendarOffers: offering,
        recordPlanOffer: async (_db, input) => {
          planned.push(input.offer);
          return { status: 'recorded' };
        },
        ...over,
      });
    const ended: string[] = [];
    const keys: string[][] = [];
    for (const [over, dies] of [
      [story.first, story.dies === true],
      [story.second, false],
      [story.second, false],
    ] as const) {
      const before = linq.posts.length;
      const deps = lit(over);
      ended.push(
        await routeChannelMessage(
          dies ? { ...deps, transport: dyingAfterFirstSend(linq) } : deps,
          delivery(job),
        ).then(
          (result) => result.status,
          (err: Error) => err.message,
        ),
      );
      keys.push(linq.posts.slice(before).map((post) => post.key ?? ''));
    }
    const [one = [], ...later] = keys;
    const audits = await db.database
      .select({ actionTaken: schema.auditLog.actionTaken })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, job.family_id));
    const told = {
      ended,
      posts: linq.posts.map(({ key: _key, ...post }) => post),
      bubbles: [...linq.bubbles],
      sharedKeys: one.filter((name) => later.flat().includes(name)).length,
      rows: await outRows(job),
      audits: audits.map((row) => row.actionTaken).sort(),
      thread: (
        await db.database
          .select({ content: schema.messages.content })
          .from(schema.messages)
          .where(eq(schema.messages.role, 'assistant'))
          .orderBy(asc(schema.messages.createdAt))
      ).map((row) => row.content),
      offers: await db.database
        .select({
          title: schema.emailAlertOffers.title,
          resolution: schema.emailAlertOffers.resolution,
        })
        .from(schema.emailAlertOffers),
      planned,
      unconfirmed: await unconfirmed(job),
      pages: vi.mocked(reportTurnFailures).mock.calls.length,
      handed: await db.database
        .select({ id: schema.auditLog.id })
        .from(schema.auditLog)
        .where(like(schema.auditLog.actionTaken, '%handed%')),
    };
    await db.exec('truncate table families, users, rate_limits cascade');
    return told;
  }

  const bothWays = async (story: () => Story) => {
    const on = await tell('true', story());
    const off = await tell('false', story());
    expect(on).toEqual(off);
    return on;
  };

  it.each([
    ['a 503', { status: 503, landed: true }],
    ['a timeout', linqTimeout(true)],
    ['a dropped connection', { drop: 'network', landed: true }],
    ['a 429 Linq took', { status: 429, landed: true }],
  ] as Array<[string, LinqFault]>)(
    'a handler reply unclear (%s), then re-driven: the first text stands, and nothing new is sent',
    async (_n, fault) => {
      const told = await bothWays(() => ({
        faults: [fault],
        first: { handlers: [handlerSaying('first words')] },
        second: { handlers: [handlerSaying('new words')] },
      }));

      expect(told.ended).toEqual(['agent_failed', 'already_answered', 'already_answered']);
      expect(told.bubbles).toEqual(['first words']);
      expect(told.sharedKeys).toBe(0);
      expect(told.rows).toEqual([]);
      expect(told.thread).toEqual([]);
      expect(told.handed).toEqual([]);
    },
  );

  it.each([
    ['unclear', [linqTimeout(true)], undefined],
    ['accepted, then the process dies', [], true],
  ] as Array<[string, LinqFault[], true | undefined]>)(
    "a handler reply %s is not followed by the coach's answer on the re-drive",
    async (_n, faults, dies) => {
      const told = await bothWays(() => ({
        faults,
        ...(dies ? { dies } : {}),
        first: { handlers: [handlerSaying('first words')] },
        second: { coach: coachSaying(OFFER, { planOffer: PLAN }) },
      }));

      expect(told.bubbles).toEqual(['first words']);
      expect(told.sharedKeys).toBe(0);
      expect(told.offers).toEqual([]);
      expect(told.planned).toEqual([]);
      expect(told.thread).toEqual([]);
      expect(told.ended[1]).toBe('already_answered');
      expect(told.unconfirmed).toBe(!dies);
    },
  );

  it.each([
    ['a 503', { status: 503, landed: true }],
    ['a timeout', linqTimeout(true)],
    ['a dropped connection', { drop: 'network', landed: true }],
  ] as Array<[string, LinqFault]>)(
    "the coach's answer unclear (%s): it ends unconfirmed and paged, and nothing it asked is recorded",
    async (_n, fault) => {
      const told = await bothWays(() => ({
        faults: [fault],
        first: { coach: coachSaying(OFFER, { planOffer: PLAN }) },
        second: { coach: coachSaying('new words') },
      }));

      expect(told.ended).toEqual(['agent_failed', 'already_answered', 'already_answered']);
      expect(told.bubbles).toEqual([OFFER]);
      expect(told.posts).toHaveLength(1);
      expect(told.offers).toEqual([]);
      expect(told.planned).toEqual([]);
      expect(told.unconfirmed).toBe(true);
      expect(told.pages).toBeGreaterThan(0);
    },
  );

  it("the coach's answer accepted, then the process dies: the next delivery sends nothing", async () => {
    const told = await bothWays(() => ({
      faults: [],
      dies: true,
      first: { coach: coachSaying('first words') },
      second: { coach: coachSaying(OFFER) },
    }));

    expect(told.bubbles).toEqual(['first words']);
    expect(told.sharedKeys).toBe(0);
    expect(told.offers).toEqual([]);
    expect(told.thread).toEqual([]);
    expect(told.ended[1]).toBe('already_answered');
  });

  it('several bubbles, then a crash: the bubble that went is not sent again', async () => {
    const told = await bothWays(() => ({
      faults: [],
      dies: true,
      bubblesLit: true,
      first: { coach: coachSaying('one\ntwo') },
      second: { coach: coachSaying('one\ntwo') },
    }));

    expect(told.bubbles).toEqual(['one']);
    expect(told.sharedKeys).toBe(0);
    expect(told.ended[1]).toBe('already_answered');
  });

  it('an effect reply accepted, then its claim lost: the next delivery does not send another', async () => {
    vi.stubEnv('LINQ_EFFECTS_ENABLED', 'true');
    effect.chosen = CONFETTI;
    const told = await bothWays(() => ({
      faults: [],
      first: {
        coach: coachSaying('first words'),
        turns: {
          ...auditTurnLedger(db.database),
          recordAnswered: async () => Promise.reject(new Error('the function died')),
        },
      },
      second: { coach: coachSaying('new words') },
    }));

    expect(told.posts.map((post) => post.effect)).toEqual(['confetti']);
    expect(told.bubbles).toEqual(['first words']);
    expect(told.sharedKeys).toBe(0);
    expect(told.thread).toEqual(['first words']);
  });

  it('a refused answer sends nothing in its place, and the next delivery answers', async () => {
    const refused = { status: 400, landed: false };
    const told = await bothWays(() => ({
      faults: [refused, refused, { status: 503, landed: true }],
      first: APOLOGISING,
      second: {},
    }));

    expect(told.bubbles).toEqual([ANSWER]);
    expect(told.bubbles).not.toContain(APOLOGY);
    expect(told.sharedKeys).toBe(0);
  });
});

describe('VIL-898 one inbound, one reply', () => {
  it('a re-run after the send was accepted texts nothing new', async () => {
    const linq = linqWith([]);
    const job = await seedText();
    const dying = routerDeps(linq, { coach: coachSaying('first words') });
    const first = await routeChannelMessage(
      { ...dying, transport: dyingAfterFirstSend(linq) },
      delivery(job),
    );
    const second = await routeChannelMessage(
      routerDeps(linq, { coach: coachSaying('other words') }),
      delivery(job),
    );

    expect(first.status).toBe('agent_failed');
    expect(second.status).toBe('already_answered');
    expect(linq.bubbles).toEqual(['first words']);
    expect(new Set(linq.keys())).toEqual(new Set([replyKey(job)]));
  });

  it('the same inbound processed twice produces one send key', async () => {
    const linq = linqWith([]);
    const job = await seedText();
    const deps = routerDeps(linq, {
      coach: coachSaying(ANSWER),
      turns: {
        ...auditTurnLedger(db.database),
        recordAnswered: async () => Promise.reject(new Error('the function died')),
      },
    });

    await routeChannelMessage(deps, delivery(job));
    await routeChannelMessage(deps, delivery(job));

    expect(new Set(linq.keys())).toEqual(new Set([replyKey(job)]));
    expect(linq.bubbles).toEqual([ANSWER]);
    const keys = await db.database
      .select({ dedupeKey: schema.channelMessages.dedupeKey })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, job.family_id));
    expect(keys.flatMap((row) => (row.dedupeKey ? [row.dedupeKey] : []))).toEqual([
      `turn-reply:${job.channel_message_id}:0`,
    ]);
  });

  it('retries Linq once when the send was never accepted', async () => {
    const linq = linqWith([]);
    const real = createReplyTransport({ phone: createLinqPhoneTransport({ fetch: linq.fetch }) });
    let calls = 0;
    const transport: ChannelRouterDeps['transport'] = {
      async send(input) {
        calls += 1;
        if (calls === 1) throw new LinqSendError('http_400', 400, true);
        return real.send(input);
      },
    };
    const job = await seedText();
    const first = await routeChannelMessage(
      routerDeps(linq, { coach: coachSaying(ANSWER), transport }),
      delivery(job),
    );
    const second = await routeChannelMessage(
      routerDeps(linq, { coach: coachSaying('other words'), transport }),
      delivery(job),
    );

    expect(first.status).toBe('agent_replied');
    expect(second.status).toBe('already_answered');
    expect(calls).toBe(2);
    expect(linq.bubbles).toEqual([ANSWER]);
    expect(new Set(linq.keys())).toEqual(new Set([replyKey(job)]));
  });

  it('does not ask Linq a third time, and a later delivery sends nothing', async () => {
    const linq = linqWith([]);
    let calls = 0;
    const transport: ChannelRouterDeps['transport'] = {
      async send() {
        calls += 1;
        throw new LinqSendError('http_422', 422, true);
      },
    };
    const job = await seedText();
    const first = await routeChannelMessage(
      routerDeps(linq, { coach: coachSaying(ANSWER), transport }),
      delivery(job),
    );
    const second = await routeChannelMessage(
      routerDeps(linq, { coach: coachSaying('other words'), transport }),
      delivery(job),
    );

    expect(first.status).toBe('agent_failed');
    expect(second.status).toBe('already_answered');
    expect(calls).toBe(2);
    expect(linq.bubbles).toEqual([]);
    expect(vi.mocked(reportTurnFailures).mock.calls.length).toBeGreaterThan(0);
  });

  it('does not retry a send that may already have landed', async () => {
    const linq = linqWith([]);
    let calls = 0;
    const transport: ChannelRouterDeps['transport'] = {
      async send() {
        calls += 1;
        throw new LinqSendError('timeout', 0, false);
      },
    };
    const job = await seedText();
    const first = await routeChannelMessage(
      routerDeps(linq, { coach: coachSaying(ANSWER), transport }),
      delivery(job),
    );
    const second = await routeChannelMessage(
      routerDeps(linq, { transport }),
      delivery(job),
    );

    expect(first.status).toBe('agent_failed');
    expect(second.status).toBe('already_answered');
    expect(calls).toBe(1);
    expect(linq.bubbles).toEqual([]);
  });
});
