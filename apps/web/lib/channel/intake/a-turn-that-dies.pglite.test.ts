import { createHash } from 'node:crypto';
import { type Database, schema } from '@hale/db';
import { and, eq, isNull, like } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { INTAKE_RESEND, linqRedelivers } from '~/lib/channel/inbound-outcome';
import { type InboundRouteOutcome, routeInboundText } from '~/lib/channel/inbound-route';
import { HALE_CONTACT_FIRST_NAME } from '~/lib/channel/linq/contact-card';
import { LINQ_INBOUND_MAX_DURATION_SECONDS } from '~/lib/channel/linq/signature';
import { LinqSendError } from '~/lib/channel/linq/transport';
import {
  CRISIS_UNANSWERED_PAGE_ROUTE,
  failurePageCrisisPager,
} from '~/lib/monitoring/failure-page';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeSilentAnswerComposer,
} from './fakes';
import type { FriendVoiceInput } from './friend-voice';
import { findResult, v2Turn } from './golden-conversation-v2.fixture';
import type { IntakeDeps } from './machine';
import { loadOpenSession } from './session';
import type { ChannelTransport } from './transport';
import { claimIntakeTurn, ownedTurnStaleBefore } from './turn-claim';

/**
 * VIL-830. A process can end between any two statements of an intake turn. Linq
 * delivers the text again. The parent gets each reply once, and what they said
 * is still on the open session. A lease that the dead process never yielded is
 * aged here: that is the same row a delivery sees after the turn's life.
 */
const READS = /^(select|with)\b/i;
const KEY = Buffer.alloc(32, 7).toString('base64');
const FROM = '+14375550000';
const CHAT = '8f392755-6865-4b18-880a-227f9d8b458f';
const T0 = new Date('2026-07-30T12:00:00.000Z');
const STEPS = ['hi', 'M5V 2T6', 'Maya', "she's 4"] as const;
const CRISIS_WORDS = 'she is not breathing';

let db: TestDb;
let phones = 100;

beforeAll(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv('HALE_MAX_USD', '5');
  vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
  vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'false');
  vi.stubEnv('INTEREST_PASSPORT_ENABLED', 'false');
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_FROM_E164', FROM);
  vi.stubEnv('APP_URL', 'https://app.example.com');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/contact_card') && (init?.method ?? 'GET') === 'GET') {
        return Response.json({
          contact_cards: [
            { phone_number: FROM, first_name: HALE_CONTACT_FIRST_NAME, is_active: true },
          ],
        });
      }
      if (target.includes('/contact_card')) {
        return Response.json({
          phone_number: FROM,
          first_name: HALE_CONTACT_FIRST_NAME,
          is_active: true,
        });
      }
      return new Response(null, { status: 204 });
    }),
  );
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

class Life {
  readonly statements: string[] = [];
  private ended = false;
  readonly database: Database;

  constructor(private readonly limit = Number.POSITIVE_INFINITY) {
    this.database = drizzle(this.mortal(db.client) as never, {
      schema,
      casing: 'snake_case',
    }) as unknown as Database;
  }

  step(text: string): void {
    if (this.statements.length >= this.limit) this.ended = true;
    if (this.ended) throw new Error('the process has ended');
    this.statements.push(text);
  }

  private mortal(client: object): object {
    return new Proxy(client, {
      get: (target, key) => {
        const value = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        if (key === 'query' || key === 'exec') {
          return async (text: string, ...rest: unknown[]) => {
            this.step(text);
            return value.call(target, text, ...rest);
          };
        }
        if (key === 'transaction') {
          return (work: (tx: object) => Promise<unknown>) =>
            value.call(target, (tx: object) => work(this.mortal(tx)));
        }
        return value.bind(target);
      },
    });
  }
}

type Fail = 'none' | 'refuse-once' | 'lose-once';

/** Linq: a bubble sent again under a key it has seen is the bubble it has. */
class Linq {
  readonly sent: string[] = [];
  fail: Fail = 'none';
  private tripped = false;
  private readonly byKey = new Map<
    string,
    { providerMessageId: string; transport: 'imessage'; chatId: string }
  >();
  private seq = 0;

  arm(fail: Fail): void {
    this.fail = fail;
    this.tripped = false;
  }

  from(life: Life): ChannelTransport {
    return {
      send: async (input) => {
        life.step(`send ${input.sendKey ?? 'none'}`);
        const key = input.sendKey;
        const prior = key ? this.byKey.get(key) : undefined;
        if (prior) return prior;
        if (this.fail !== 'none' && !this.tripped) {
          this.tripped = true;
          if (this.fail === 'lose-once') {
            this.accept(key);
            this.sent.push(input.body);
            throw new LinqSendError('timeout', 0, false);
          }
          throw new LinqSendError('21610', 400, true);
        }
        const accepted = this.accept(key);
        this.sent.push(input.body);
        return accepted;
      },
    };
  }

  private accept(key: string | undefined) {
    this.seq += 1;
    const accepted = {
      providerMessageId: `out-${this.seq}`,
      transport: 'imessage' as const,
      chatId: CHAT,
    };
    if (key) this.byKey.set(key, accepted);
    return accepted;
  }
}

interface Clock {
  at: Date;
  limiter: FakeRateLimiter;
}

interface Heard {
  name: string;
  counted?: string;
}

function clock(): Clock {
  const state: Clock = {
    at: new Date(T0.getTime() - 60_000),
    limiter: new FakeRateLimiter(() => state.at.getTime()),
  };
  return state;
}

function nextPhone(): { phone: string; id: string } {
  phones += 1;
  const id = String(phones).padStart(4, '0');
  return { phone: `+1437555${id}`, id: `p${id}` };
}

function heardOf(outcome: InboundRouteOutcome): Heard {
  if (typeof outcome === 'string') return { name: outcome };
  return {
    name: outcome.outcome,
    ...('countedAs' in outcome ? { counted: outcome.countedAs } : {}),
  };
}

function intakeDeps(life: Life, linq: Linq, state: Clock, over?: Partial<IntakeDeps>): IntakeDeps {
  return {
    transport: linq.from(life),
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([{ children: [], postalCode: null }]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: { compose: async () => findResult() },
    answerComposer: fakeSilentAnswerComposer,
    identityAsk: new FakeIdentityAsk(),
    limiter: state.limiter,
    friendVoice: {
      async compose(input: FriendVoiceInput) {
        return v2Turn(input);
      },
    },
    capture: async () => 'sent' as const,
    now: state.at,
    crisisPager: failurePageCrisisPager(life.database, {
      now: state.at,
      post: async () => 'sent',
    }),
    ...over,
  };
}

async function deliver(args: {
  life: Life;
  linq: Linq;
  phone: string;
  body: string;
  providerId: string;
  state: Clock;
  advance: boolean;
  intake?: Partial<IntakeDeps>;
}): Promise<Heard> {
  if (args.advance) args.state.at = new Date(args.state.at.getTime() + 60_000);
  vi.setSystemTime(args.state.at);
  const { life, linq, phone, body, providerId, state } = args;
  try {
    const outcome = await routeInboundText(
      {
        database: life.database,
        log: { info: () => undefined, warn: () => undefined, error: () => undefined },
        countOutcome: async () => undefined,
        intake: () => intakeDeps(life, linq, state, args.intake),
        enqueue: async () => undefined,
        now: () => state.at,
      },
      {
        from: phone,
        body,
        providerId,
        receivedAt: state.at,
        transport: 'imessage',
        chatId: CHAT,
      },
    );
    return heardOf(outcome);
  } catch (err) {
    return { name: `ended: ${err instanceof Error ? err.message : 'unknown'}` };
  }
}

async function ageUnfinished(when: Date): Promise<void> {
  const claimedAt = new Date(ownedTurnStaleBefore(when).getTime() - 1_000);
  await db.database
    .update(schema.smsIntakeTurnClaims)
    .set({ claimedAt })
    .where(isNull(schema.smsIntakeTurnClaims.completedAt));
}

/** Redeliver. A young lease is aged once, which is Linq coming back after the life. */
async function heal(args: Omit<Parameters<typeof deliver>[0], 'life' | 'advance'>): Promise<Heard> {
  let outcome = await deliver({ ...args, life: new Life(), advance: false });
  if (outcome.name === 'intake_running') {
    await ageUnfinished(args.state.at);
    outcome = await deliver({ ...args, life: new Life(), advance: false });
  }
  return outcome;
}

async function parentSaid(phone: string): Promise<string[]> {
  const session = await loadOpenSession(db.database, phone);
  return (session?.transcript ?? [])
    .filter((entry) => entry.direction === 'in')
    .map((entry) => entry.body);
}

function writesOf(life: Life): number[] {
  return life.statements.flatMap((text, at) => (READS.test(text.trim()) ? [] : [at]));
}

async function crisisPaged(providerId: string): Promise<number> {
  const key = createHash('sha256').update(providerId).digest('hex').slice(0, 32);
  const rows = await db.database
    .select({ id: schema.rateLimits.id })
    .from(schema.rateLimits)
    .where(
      and(
        eq(schema.rateLimits.route, CRISIS_UNANSWERED_PAGE_ROUTE),
        like(schema.rateLimits.identifier, `${key}:%`),
      ),
    );
  return rows.length;
}

describe('VIL-830 a new parent is answered when the intake turn ends early', () => {
  it('a young claim asks Linq to come back, and a stale one is taken over once', async () => {
    const { phone, id } = nextPhone();
    const linq = new Linq();
    const state = clock();
    state.at = new Date(T0);
    const providerId = `${id}-young`;
    expect(await claimIntakeTurn(db.database, providerId, state.at)).toBe(true);

    const young = await deliver({
      life: new Life(),
      linq,
      phone,
      body: 'hi',
      providerId,
      state,
      advance: false,
    });
    expect(young.name).toBe('intake_running');
    expect(linqRedelivers(young.name)).toBe(true);
    expect(linq.sent).toEqual([]);
    expect(await parentSaid(phone)).toEqual([]);

    await ageUnfinished(state.at);
    const taken = await heal({ linq, phone, body: 'hi', providerId, state });
    expect(taken).toEqual({ name: 'intake' });
    expect(linq.sent).toHaveLength(1);
    expect(await parentSaid(phone)).toEqual(['hi']);

    const again = await deliver({
      life: new Life(),
      linq,
      phone,
      body: 'hi',
      providerId,
      state,
      advance: false,
    });
    expect(again.counted).toBe('duplicate');
    expect(linqRedelivers(INTAKE_RESEND)).toBe(false);
    expect(linq.sent).toHaveLength(1);
    // The lease window is the inbound function plus its margin. 331s is past it.
    expect(LINQ_INBOUND_MAX_DURATION_SECONDS + 31).toBeGreaterThan(330);
  });

  it('a failed opt-out read that stored nothing asks Linq to redeliver', async () => {
    const { phone, id } = nextPhone();
    const linq = new Linq();
    const outcome = await deliver({
      life: new Life(),
      linq,
      phone,
      body: 'unread for the hold',
      providerId: `${id}-opt`,
      state: clock(),
      advance: true,
      intake: {
        optOutReader: { read: async () => null },
        optOutHold: {
          hold: async () => {
            throw new Error('down');
          },
          settled: async () => undefined,
        },
      },
    });
    expect(outcome.name).toBe('opt_out_reread');
    expect(linqRedelivers('opt_out_reread')).toBe(true);
    expect(linq.sent).toEqual([]);
    expect(await loadOpenSession(db.database, phone)).toBeNull();
  });

  it('the onboarding walk, one refused send and one lost send per text', async () => {
    const reference = await walkReplies();
    expect(reference[0]?.join('\n')).toMatch(/postal code\?$/);
    expect(reference[1]?.join('\n')).toMatch(/kids' names\?$/);
    expect(reference[2]?.join('\n')).toMatch(/How old are your kids\?$/);
    expect(reference[3]?.length).toBeGreaterThanOrEqual(2);

    for (const fail of ['refuse-once', 'lose-once'] as const) {
      for (let step = 0; step < STEPS.length; step += 1) {
        const { phone, id } = nextPhone();
        const linq = new Linq();
        const state = clock();
        for (let prior = 0; prior < step; prior += 1) {
          const done = await deliver({
            life: new Life(),
            linq,
            phone,
            body: STEPS[prior] ?? '',
            providerId: `${id}-s${prior}`,
            state,
            advance: true,
          });
          expect(done.name).toBe('intake');
        }
        linq.arm(fail);
        const before = linq.sent.length;
        const providerId = `${id}-s${step}`;
        await deliver({
          life: new Life(),
          linq,
          phone,
          body: STEPS[step] ?? '',
          providerId,
          state,
          advance: true,
        });
        const healed = await heal({
          linq,
          phone,
          body: STEPS[step] ?? '',
          providerId,
          state,
        });
        expect({ fail, step, healed, sent: linq.sent.slice(before) }).toEqual({
          fail,
          step,
          healed: { name: 'intake' },
          sent: reference[step],
        });
        expect(await parentSaid(phone)).toEqual(STEPS.slice(0, step + 1));
      }
    }
  });

  it('two texts at once are both answered and both remembered', async () => {
    const reference = await walkReplies();
    const { phone, id } = nextPhone();
    const linq = new Linq();
    const state = clock();
    const hiAt = new Date(T0);
    const postalAt = new Date(T0.getTime() + 60_000);
    const hi = { ...state, at: hiAt, limiter: state.limiter };
    const postal = { ...state, at: postalAt, limiter: state.limiter };
    const [first, second] = await Promise.all([
      deliver({
        life: new Life(),
        linq,
        phone,
        body: 'hi',
        providerId: `${id}-hi`,
        state: hi,
        advance: false,
      }),
      deliver({
        life: new Life(),
        linq,
        phone,
        body: 'M5V 2T6',
        providerId: `${id}-postal`,
        state: postal,
        advance: false,
      }),
    ]);
    for (const pending of [
      { outcome: first, body: 'hi', providerId: `${id}-hi`, state: hi },
      { outcome: second, body: 'M5V 2T6', providerId: `${id}-postal`, state: postal },
    ]) {
      if (pending.outcome.name !== 'intake_running') continue;
      const healed = await heal({
        linq,
        phone,
        body: pending.body,
        providerId: pending.providerId,
        state: pending.state,
      });
      expect(healed.name).toBe('intake');
    }
    const said = await parentSaid(phone);
    expect(said.filter((body) => body === 'hi')).toHaveLength(1);
    expect(said.filter((body) => body === 'M5V 2T6')).toHaveLength(1);
    const again = linq.sent.length;
    await deliver({
      life: new Life(),
      linq,
      phone,
      body: 'hi',
      providerId: `${id}-hi`,
      state: hi,
      advance: false,
    });
    await deliver({
      life: new Life(),
      linq,
      phone,
      body: 'M5V 2T6',
      providerId: `${id}-postal`,
      state: postal,
      advance: false,
    });
    expect(linq.sent.length).toBe(again);
    expect(linq.sent.length).toBeGreaterThanOrEqual(
      (reference[0]?.length ?? 0) + (reference[1]?.length ?? 0),
    );
  });

  it(
    'the onboarding walk dies at every write and every send, and the redelivery answers once',
    { timeout: 600_000 },
    async () => {
      const reference = await walkReplies();
      const wrong: unknown[] = [];
      for (let step = 0; step < STEPS.length; step += 1) {
        const probePhone = nextPhone();
        const probe = clock();
        for (let prior = 0; prior < step; prior += 1) {
          await deliver({
            life: new Life(),
            linq: new Linq(),
            phone: probePhone.phone,
            body: STEPS[prior] ?? '',
            providerId: `${probePhone.id}-p${prior}`,
            state: probe,
            advance: true,
          });
        }
        const measured = new Life();
        await deliver({
          life: measured,
          linq: new Linq(),
          phone: probePhone.phone,
          body: STEPS[step] ?? '',
          providerId: `${probePhone.id}-p${step}`,
          state: probe,
          advance: true,
        });
        const writes = writesOf(measured);
        expect(writes.length).toBeGreaterThan(5);

        for (const at of writes) {
          const { phone, id } = nextPhone();
          const linq = new Linq();
          const state = clock();
          for (let prior = 0; prior < step; prior += 1) {
            const done = await deliver({
              life: new Life(),
              linq,
              phone,
              body: STEPS[prior] ?? '',
              providerId: `${id}-s${prior}`,
              state,
              advance: true,
            });
            expect(done.name).toBe('intake');
          }
          const before = linq.sent.length;
          const providerId = `${id}-s${step}`;
          const first = await deliver({
            life: new Life(at),
            linq,
            phone,
            body: STEPS[step] ?? '',
            providerId,
            state,
            advance: true,
          });
          const healed = await heal({
            linq,
            phone,
            body: STEPS[step] ?? '',
            providerId,
            state,
          });
          const got = {
            step,
            diedAt: measured.statements[at]?.replace(/\s+/g, ' ').slice(0, 80),
            first: first.name,
            healed,
            sent: linq.sent.slice(before),
            said: await parentSaid(phone),
          };
          const right = {
            healed: { name: 'intake' },
            sent: reference[step],
            said: [...STEPS.slice(0, step + 1)],
          };
          if (
            got.healed.name !== right.healed.name ||
            JSON.stringify(got.sent) !== JSON.stringify(right.sent) ||
            JSON.stringify(got.said) !== JSON.stringify(right.said)
          ) {
            wrong.push(got);
            if (wrong.length >= 3) break;
          }
        }
        if (wrong.length >= 3) break;
      }
      expect(wrong).toEqual([]);
    },
  );

  it('a crisis text is answered at every death point', { timeout: 600_000 }, async () => {
    const intake = crisisIntake('Call 911.');
    const { phone, id } = nextPhone();
    const whole = new Life();
    const linq = new Linq();
    const state = clock();
    const providerId = `${id}-crisis`;
    expect(
      await deliver({
        life: whole,
        linq,
        phone,
        body: CRISIS_WORDS,
        providerId,
        state,
        advance: true,
        intake,
      }),
    ).toEqual({ name: 'intake' });
    expect(linq.sent).toEqual(['Call 911.']);
    expect(await crisisPaged(providerId)).toBe(0);

    const writes = writesOf(whole);
    expect(writes.length).toBeGreaterThan(5);
    const wrong: unknown[] = [];
    for (const at of writes) {
      const next = nextPhone();
      const phoneLinq = new Linq();
      const run = clock();
      const idFor = `${next.id}-crisis`;
      const first = await deliver({
        life: new Life(at),
        linq: phoneLinq,
        phone: next.phone,
        body: CRISIS_WORDS,
        providerId: idFor,
        state: run,
        advance: true,
        intake,
      });
      const healed = await heal({
        linq: phoneLinq,
        phone: next.phone,
        body: CRISIS_WORDS,
        providerId: idFor,
        state: run,
        intake,
      });
      const got = {
        diedAt: whole.statements[at]?.replace(/\s+/g, ' ').slice(0, 80),
        first: first.name,
        healed,
        sent: phoneLinq.sent,
        said: await parentSaid(next.phone),
        paged: await crisisPaged(idFor),
      };
      if (
        got.healed.name !== 'intake' ||
        JSON.stringify(got.sent) !== JSON.stringify(['Call 911.']) ||
        JSON.stringify(got.said) !== JSON.stringify([CRISIS_WORDS]) ||
        got.paged !== 0
      ) {
        wrong.push(got);
        if (wrong.length >= 3) break;
      }
    }
    expect(wrong).toEqual([]);
  });

  it(
    'a crisis text that cannot be answered pages #ops at every death point',
    { timeout: 600_000 },
    async () => {
      const intake = crisisIntake('I am here.');
      const { phone, id } = nextPhone();
      const whole = new Life();
      const state = clock();
      const providerId = `${id}-unanswered`;
      await deliver({
        life: whole,
        linq: new Linq(),
        phone,
        body: CRISIS_WORDS,
        providerId,
        state,
        advance: true,
        intake,
      });
      expect(await crisisPaged(providerId)).toBe(1);
      expect(await parentSaid(phone)).toEqual([CRISIS_WORDS]);

      const writes = writesOf(whole);
      expect(writes.length).toBeGreaterThan(5);
      const wrong: unknown[] = [];
      for (const at of writes) {
        const next = nextPhone();
        const phoneLinq = new Linq();
        const run = clock();
        const idFor = `${next.id}-unanswered`;
        await deliver({
          life: new Life(at),
          linq: phoneLinq,
          phone: next.phone,
          body: CRISIS_WORDS,
          providerId: idFor,
          state: run,
          advance: true,
          intake,
        });
        await heal({
          linq: phoneLinq,
          phone: next.phone,
          body: CRISIS_WORDS,
          providerId: idFor,
          state: run,
          intake,
        });
        const got = {
          diedAt: whole.statements[at]?.replace(/\s+/g, ' ').slice(0, 80),
          sent: phoneLinq.sent,
          said: await parentSaid(next.phone),
          paged: await crisisPaged(idFor),
        };
        if (
          got.sent.length !== 0 ||
          JSON.stringify(got.said) !== JSON.stringify([CRISIS_WORDS]) ||
          got.paged < 1
        ) {
          wrong.push(got);
          if (wrong.length >= 3) break;
        }
      }
      expect(wrong).toEqual([]);
    },
  );
});

async function walkReplies(): Promise<string[][]> {
  const { phone, id } = nextPhone();
  const linq = new Linq();
  const state = clock();
  const replies: string[][] = [];
  for (let step = 0; step < STEPS.length; step += 1) {
    const before = linq.sent.length;
    const outcome = await deliver({
      life: new Life(),
      linq,
      phone,
      body: STEPS[step] ?? '',
      providerId: `${id}-ref-${step}`,
      state,
      advance: true,
    });
    expect(outcome).toEqual({ name: 'intake' });
    replies.push(linq.sent.slice(before));
  }
  return replies;
}

function crisisIntake(body: string): Partial<IntakeDeps> {
  return {
    optOutReader: {
      read: async () => ({ intent: 'crisis_emergency', confirmation: '', language: 'en' }),
    },
    saidLine: { write: async () => body },
  };
}
