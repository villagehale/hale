import { createHmac } from 'node:crypto';
import { type Database, schema } from '@hale/db';
import { asc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { traceAnthropic } from '~/lib/analytics/llm-trace';
import type { CountedInbound } from '~/lib/channel/inbound-outcome';
import { handleLinqInboundRequest } from '~/lib/channel/linq/inbound';
import { LINQ_INBOUND_MAX_DURATION_SECONDS } from '~/lib/channel/linq/signature';
import { LinqSendError } from '~/lib/channel/linq/transport';
import type { SaidLineWriter } from '~/lib/channel/voice/said-line';
import { linqHandleBlindIndex, phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { defaultPartyReminderDeps } from '~/lib/party/reminders';
import { RATE_LIMITS } from '~/lib/rate-limit/config';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import type { IntakeAnswerInput, IntakeAnswerOutcome } from './answer';
import { EMAIL_HANDLE_INTAKE_ENV } from './email-handle-flag';
import { claimStopConfirmation, reopenHandle, stopHandle } from './email-handle-store';
import type { EmailHandleReply, EmailHandleReplyInput } from './email-handle-voice';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeRadar,
} from './fakes';
import type { IntakeDeps } from './machine';
import { type OptOutReading, setSharedOptOutReader } from './opt-out-reader';
import { resolveHeldText } from './opt-out-recovery';
import { scriptedFriendVoice } from './scripted-friend-voice.fixture';
import { createSession, loadOpenSession } from './session';
import { FakeTransport } from './transport';

/**
 * VIL-777 · a 1:1 text from an Apple ID email, through the real Linq door onto a real
 * Postgres. The models and Linq are the only stand-ins: what a model writes is the eval's
 * to judge, and what is under test is what is sent, stored, retried and kept out.
 */

const KEY_BYTES = Buffer.alloc(32, 9);
const CHAT = '8f392755-6865-4b18-880a-227f9d8b458f';
const HANDLE = 'Parent.One@Example.com';
const HASH = () => linqHandleBlindIndex('parent.one@example.com');
const START = new Date('2026-11-30T15:00:00.000Z');
const SECOND_MS = 1000;
const STALE_MS = (LINQ_INBOUND_MAX_DURATION_SECONDS + 31) * 1000;
const NONE: OptOutReading = { intent: 'none', confirmation: '', language: 'en' };
const WEBHOOK = 'https://hooks.slack.test/ops';

let db: TestDb;
let posted: string[];
let logged: string[];

beforeAll(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  db = await createTestDb();
}, 60_000);

afterAll(async () => {
  await db.close();
  vi.unstubAllEnvs();
});

/** The reader shares one read of the same words for a minute; each test starts past it. */
const realNow = Date.now.bind(Date);
let minutes = 0;

beforeEach(async () => {
  minutes += 2;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + minutes * 60_000);
  posted = [];
  logged = [];
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('LINQ_WEBHOOK_SECRET', `whsec_${KEY_BYTES.toString('base64')}`);
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('OPS_SLACK_WEBHOOK_URL', WEBHOOK);
  vi.stubEnv(EMAIL_HANDLE_INTAKE_ENV, 'true');
  vi.stubGlobal('fetch', async (url: string | URL, init?: { body?: string }) => {
    if (String(url) === WEBHOOK) posted.push(JSON.parse(init?.body ?? '{}').text as string);
    return new Response('{}', { status: 200 });
  });
  for (const level of ['info', 'warn', 'error', 'log'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(JSON.stringify(args));
    });
  }
  await db.exec(
    'TRUNCATE linq_handle_links, sms_intake_turn_claims, rate_limits, opt_out_held_messages, sms_intake_sessions, users, families CASCADE',
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A process that lives through `limit` statements and no further. */
class Life {
  statements = 0;
  ended = false;
  readonly database: Database;
  constructor(private readonly limit = Number.POSITIVE_INFINITY) {
    this.database = drizzle(this.mortal(db.client) as never, {
      schema,
      casing: 'snake_case',
    }) as unknown as Database;
  }
  step(): void {
    if (this.statements >= this.limit) this.ended = true;
    if (this.ended) throw new Error('the process has ended');
    this.statements += 1;
  }
  private mortal(client: object): object {
    return new Proxy(client, {
      get: (target, key) => {
        const value = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        if (key === 'query' || key === 'exec') {
          return async (...args: unknown[]) => {
            this.step();
            return value.apply(target, args);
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

/** Linq: a message sent again under a key it has seen is the message it has. */
class Linq {
  readonly sent: { chatId: string; text: string; sendKey: string }[] = [];
  failWith: Error | null = null;
  /** Linq takes the text and its answer is lost. */
  loseAnswers = false;
  onSend: () => Promise<void> = async () => {};
  async send(input: { chatId: string; text: string; sendKey: string }) {
    await this.onSend();
    if (this.failWith) throw this.failWith;
    if (!this.sent.some((seen) => seen.sendKey === input.sendKey)) this.sent.push(input);
    if (this.loseAnswers) throw new LinqSendError('timeout', 0, false);
    return { providerMessageId: 'out-1' };
  }
}

class Door {
  now = START;
  life = new Life();
  linq = new Linq();
  limiter = new FakeRateLimiter(() => this.now.getTime());
  reading: () => OptOutReading | null = () => NONE;
  answer: IntakeAnswerOutcome = { status: 'nothing_to_answer' };
  asked: IntakeAnswerInput[] = [];
  voiceInputs: EmailHandleReplyInput[] = [];
  voice: (input: EmailHandleReplyInput) => Promise<EmailHandleReply> = async (input) => ({
    status: 'written',
    text: `reply to: ${input.parentWords}`,
  });
  counted: CountedInbound[] = [];
  phone = new FakeTransport();
  saidLine: SaidLineWriter = { write: async (input) => `${input.purpose}: call 911` };
  reads = 0;
  /** When each text was sent, as Linq says it: the same on every delivery of it. */
  private sentAt = new Map<string, Date>();

  private intake(): IntakeDeps {
    return {
      transport: this.phone,
      threadMessage: async () => 'conv-1',
      openQuestions: fakeNoOpenQuestions,
      extractor: new FakeExtractor([{ children: [], postalCode: null }]),
      intentReader: new FakeIntentReader([]),
      radar: fakeRadar,
      friendVoice: scriptedFriendVoice,
      answerComposer: {
        compose: async (input) => {
          this.asked.push(input);
          return this.answer;
        },
      },
      identityAsk: new FakeIdentityAsk(),
      limiter: this.limiter,
      optOutReader: {
        read: async () => {
          this.reads += 1;
          return this.reading();
        },
      },
      saidLine: this.saidLine,
      emailHandle: {
        voice: {
          write: async (input) => {
            this.voiceInputs.push(input);
            return this.voice(input);
          },
        },
        send: async (input) => {
          if (this.life.ended) throw new Error('the process has ended');
          return this.linq.send(input);
        },
      },
      now: this.now,
    };
  }

  async text(
    body: string,
    options: {
      id?: string;
      from?: string;
      chat?: Record<string, unknown>;
      media?: boolean;
      undated?: boolean;
    } = {},
  ): Promise<{ status: number; outcome: unknown }> {
    const id = options.id ?? 'msg-1';
    const sentAt =
      this.sentAt.get(id) ?? new Date(this.now.getTime() + this.sentAt.size * SECOND_MS);
    this.sentAt.set(id, sentAt);
    const raw = JSON.stringify({
      api_version: 'v3',
      webhook_version: '2026-02-03',
      event_type: 'message.received',
      event_id: 'evt_fixture',
      data: {
        chat: { id: CHAT, is_group: false, ...options.chat },
        id,
        direction: 'inbound',
        sender_handle: { handle: options.from ?? HANDLE, is_me: false },
        parts: options.media
          ? [{ type: 'media', url: 'https://example.test/a.jpg' }]
          : [{ type: 'text', value: body }],
        ...(options.undated ? {} : { sent_at: sentAt.toISOString() }),
        service: 'iMessage',
      },
    });
    const ts = String(Math.floor(this.now.getTime() / 1000));
    const mac = createHmac('sha256', KEY_BYTES).update(`evt_fixture.${ts}.${raw}`).digest('base64');
    const response = await handleLinqInboundRequest(
      new Request('https://app.example.test/api/channels/linq/inbound?version=2026-02-03', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'webhook-id': 'evt_fixture',
          'webhook-timestamp': ts,
          'webhook-signature': `v1,${mac}`,
        },
        body: raw,
      }),
      {
        database: this.life.database,
        intake: () => this.intake(),
        enqueue: async () => {},
        log: console,
        countOutcome: async (...counted) => {
          this.counted.push(counted);
        },
        now: () => this.now,
        markRead: async () => ({ status: 'accepted' }),
      },
    );
    const payload = (await response.json()) as { outcome?: unknown };
    return { status: response.status, outcome: payload.outcome };
  }

  later(ms: number): void {
    this.now = new Date(this.now.getTime() + ms);
  }
}

const at = (seconds: number) => new Date(START.getTime() + seconds * SECOND_MS);
const rows = () => db.database.select().from(schema.linqHandleLinks);
const claims = () => db.database.select().from(schema.smsIntakeTurnClaims);

/** Every table a turn could leave a person, a household or a message in. */
async function householdRows(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of [
    'users',
    'families',
    'family_members',
    'sms_intake_sessions',
    'parent_channels',
    'consent_records',
    'channel_messages',
    'opt_out_held_messages',
    'phone_verifications',
    'pricing_checkout_payments',
  ]) {
    const found = await db.client.query<{ n: number }>(`select count(*)::int as n from ${table}`);
    counts[table] = found.rows[0]?.n ?? -1;
  }
  return counts;
}

describe('a first text from an Apple ID email', () => {
  it('gets one reply in its own chat that asks for the number, and leaves one hashed row', async () => {
    const door = new Door();
    const before = await householdRows();

    expect(await door.text('Hi Hale!')).toEqual({ status: 200, outcome: 'intake' });

    expect(door.linq.sent).toEqual([
      { chatId: CHAT, text: 'reply to: Hi Hale!', sendKey: 'email-handle:msg-1' },
    ]);
    expect(door.voiceInputs).toEqual([
      {
        parentWords: 'Hi Hale!',
        language: 'en',
        first: true,
        ask: true,
        answer: { state: 'nothing_asked' },
      },
    ]);
    expect(await rows()).toEqual([
      {
        id: expect.any(String),
        handleHash: HASH(),
        state: 'pending',
        lastInboundAt: START,
        askSentAt: START,
        owedProviderId: null,
        owedClaimedAt: null,
        stateSaidAt: null,
        stopConfirmedAt: null,
      },
    ]);
    expect(await householdRows()).toEqual(before);
    expect(door.phone.bodies()).toEqual([]);
    expect(posted).toEqual([]);
  });

  it('is the one sender that leaves no session: a phone in the same chat opens one', async () => {
    const door = new Door();
    await door.text('Hi Hale!', { from: '+14165550100' });
    expect((await householdRows()).sms_intake_sessions).toBe(1);
    expect(await rows()).toEqual([]);
  });

  it('hands the writer the answer to what they asked, as a fact', async () => {
    const door = new Door();
    door.answer = { status: 'answered', body: 'Hale keeps track of registration dates. ' };
    await door.text('what do you do?');
    expect(door.asked).toEqual([
      {
        parentWords: 'what do you do?',
        pendingAsk: '',
        children: [],
        language: 'en',
        answerOnly: true,
      },
    ]);
    expect(door.voiceInputs[0]?.answer).toEqual({
      state: 'answered',
      answer: 'Hale keeps track of registration dates.',
    });
    expect(door.linq.sent).toHaveLength(1);
  });

  it.each(['not_posted', 'no_source', 'cheer_up'] as const)(
    'hands the writer %s instead of going quiet',
    async (reason) => {
      const door = new Door();
      door.answer = { status: 'unavailable', reason };
      await door.text('when does skating open?');
      expect(door.voiceInputs[0]).toMatchObject({ ask: true, answer: { state: reason } });
      expect(door.linq.sent).toHaveLength(1);
    },
  );

  it('still asks when the text asks who this is, with the disclosure as required facts', async () => {
    const door = new Door();
    door.reading = () => ({ intent: 'identity', confirmation: '', language: 'fr' });
    await door.text("c'est qui?");
    expect(door.voiceInputs).toEqual([
      expect.objectContaining({
        ask: true,
        language: 'fr',
        answer: {
          state: 'identity',
          facts: expect.objectContaining({ company: 'Village Hale Technologies Inc.' }),
          mustInclude: ['villagehale.com', 'aloha@villagehale.com'],
        },
      }),
    ]);
    expect(door.linq.sent).toHaveLength(1);
  });

  it('still asks after a health text, with 911 required', async () => {
    const door = new Door();
    door.answer = { status: 'safety' };
    await door.text('she has a fever');
    expect(door.voiceInputs[0]).toMatchObject({
      ask: true,
      answer: { state: 'health', mustInclude: ['911'] },
    });
  });

  it('answers a photo with no words without a read or a search', async () => {
    const door = new Door();
    await door.text('', { media: true });
    expect(door.reads).toBe(0);
    expect(door.asked).toEqual([]);
    expect(door.voiceInputs[0]).toMatchObject({ parentWords: '', ask: true });
    expect(door.linq.sent).toHaveLength(1);
  });
});

describe('more texts', () => {
  it('a second text gets its own reply and no second ask, however the address is spelled', async () => {
    const door = new Door();
    await door.text('Hi');
    await door.text('ok!', { id: 'msg-2', from: ' parent.one@EXAMPLE.com' });
    expect(door.voiceInputs.map(({ ask, first }) => ({ ask, first }))).toEqual([
      { ask: true, first: true },
      { ask: false, first: false },
    ]);
    expect(door.linq.sent.map((sent) => sent.text)).toEqual(['reply to: Hi', 'reply to: ok!']);
    expect(await rows()).toHaveLength(1);
  });

  it('asks again a day after the last ask, and not before', async () => {
    const door = new Door();
    await door.text('Hi');
    door.later(24 * 3_600_000 - 1);
    await door.text('hello', { id: 'msg-2' });
    door.later(2);
    await door.text('hello?', { id: 'msg-3' });
    expect(door.voiceInputs.map(({ ask }) => ask)).toEqual([true, false, true]);
  });

  it('two texts at once get a reply each and one ask between them', async () => {
    const door = new Door();
    await Promise.all([door.text('Hi'), door.text('anyone?', { id: 'msg-2' })]);
    expect(door.voiceInputs.map(({ ask }) => ask).sort()).toEqual([false, true]);
    expect(door.linq.sent.map((sent) => sent.sendKey).sort()).toEqual([
      'email-handle:msg-1',
      'email-handle:msg-2',
    ]);
    expect(await rows()).toHaveLength(1);
  });

  it('a redelivery of an answered text is a duplicate that reads nothing and sends nothing', async () => {
    const door = new Door();
    await door.text('Hi');
    expect(await door.text('Hi')).toEqual({ status: 200, outcome: 'intake' });
    expect(door.linq.sent).toHaveLength(1);
    expect(door.reads).toBe(1);
    expect(door.counted.at(-1)).toEqual(['duplicate']);
  });

  it('over the limit it goes quiet, and a stop in that text still counts', async () => {
    const door = new Door();
    const { limit } = RATE_LIMITS['email-handle-inbound'];
    for (let i = 0; i < limit; i += 1) {
      await door.limiter.check(HASH(), 'email-handle-inbound', RATE_LIMITS['email-handle-inbound']);
    }
    expect(await door.text('Hi')).toEqual({ status: 200, outcome: 'rate_limited' });
    expect(door.linq.sent).toEqual([]);
    expect(await rows()).toEqual([]);
    door.reading = () => ({ intent: 'stop', confirmation: 'Done.', language: 'en' });
    await door.text('leave me alone', { id: 'msg-2' });
    expect((await rows())[0]?.state).toBe('stopped');
  });
});

describe('a number typed in the thread', () => {
  it('is read by nothing, stored nowhere and messaged by nobody, whoever it belongs to', async () => {
    const family = await seedFamily(db.database, 'Typed Family');
    await db.database.insert(schema.parentChannels).values({
      userId: family.parentUserId,
      familyId: family.familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString('+14165550101'),
      phoneE164Hash: phoneBlindIndex('+14165550101'),
      verifiedAt: START,
    });
    await db.database.insert(schema.parentChannels).values({
      userId: (await seedFamily(db.database, 'Stopped Family')).parentUserId,
      familyId: family.familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString('+14165550102'),
      phoneE164Hash: phoneBlindIndex('+14165550102'),
      verifiedAt: START,
      revokedAt: START,
    });
    const before = await householdRows();
    const seen = [];
    for (const digits of ['416-555-0101', '416-555-0102', '416-555-0103', '+44 20 7946 0958']) {
      await db.exec('TRUNCATE linq_handle_links, sms_intake_turn_claims');
      const door = new Door();
      await door.text(`my number is ${digits}`);
      const [row] = await rows();
      seen.push({
        statements: door.life.statements,
        sent: door.linq.sent.map(({ chatId }) => chatId),
        facts: door.voiceInputs.map(({ parentWords, ...facts }) => facts),
        row: { ...row, id: null },
      });
      expect(JSON.stringify({ ...row, id: null })).not.toMatch(/555|0958/);
      expect(door.phone.bodies()).toEqual([]);
    }
    expect(seen[0]?.sent).toEqual([CHAT]);
    expect(seen.slice(1)).toEqual([seen[0], seen[0], seen[0]]);
    expect(await householdRows()).toEqual(before);
  });

  it("the family's phone keeps its own turn, and the email thread learns nothing of it", async () => {
    const door = new Door();
    await door.text('my number is 416-555-0101');
    await door.text('hello', { id: 'phone-1', from: '+14165550101', chat: { id: 'chat-phone' } });
    expect((await householdRows()).sms_intake_sessions).toBe(1);
    await door.text('are you there?', { id: 'msg-3' });
    expect(door.voiceInputs.at(-1)).toEqual({
      parentWords: 'are you there?',
      language: 'en',
      first: false,
      ask: false,
      answer: { state: 'nothing_asked' },
    });
    expect((await rows())[0]).toMatchObject({ handleHash: HASH(), state: 'pending' });
  });
});

describe('nothing fixed ever goes out', () => {
  it.each(['write_failed', 'must_convey', 'judge_failed'] as const)(
    '%s sends nothing, is named, pages once and is answered on the redelivery',
    async (reason) => {
      const door = new Door();
      door.voice = async () => ({ status: 'unwritten', reason });
      expect(await door.text('Hi')).toEqual({ status: 503, outcome: 'email_handle_unsent' });
      expect(door.linq.sent).toEqual([]);
      expect(door.counted).toEqual([['email_handle_unsent']]);
      expect(logged.join()).toContain(`"reason":"${reason}"`);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain('email_handle_unsent');
      expect(await claims()).toEqual([]);
      expect((await rows())[0]).toMatchObject({ owedProviderId: null, askSentAt: null });

      door.voice = async () => ({ status: 'written', text: 'hello' });
      expect(await door.text('Hi')).toEqual({ status: 200, outcome: 'intake' });
      expect(door.voiceInputs.map(({ ask }) => ask)).toEqual([true, true]);
      expect(door.linq.sent).toHaveLength(1);
    },
  );

  it.each(['model_failed', 'skill_unavailable'] as const)(
    'an answer that failed (%s) is not papered over',
    async (reason) => {
      const door = new Door();
      door.answer = { status: 'unavailable', reason };
      expect((await door.text('what do you do?')).status).toBe(503);
      expect(door.voiceInputs).toEqual([]);
      expect(door.linq.sent).toEqual([]);
      expect(posted[0]).toContain('answer_failed');
    },
  );

  it('a text the opt-out reader could not read is not answered, claimed or recorded', async () => {
    const door = new Door();
    door.reading = () => null;
    expect(await door.text('Hi')).toEqual({ status: 503, outcome: 'email_handle_unsent' });
    expect(door.linq.sent).toEqual([]);
    expect(await claims()).toEqual([]);
    expect(await rows()).toEqual([]);
    expect(logged.join()).toContain('"reason":"opt_out_unread"');
  });

  it('a reply Linq refused goes back for another delivery under the same key', async () => {
    const door = new Door();
    door.linq.failWith = new LinqSendError('1004', 422, true);
    expect((await door.text('Hi')).status).toBe(503);
    expect(posted[0]).toContain('send_refused');
    door.linq.failWith = null;
    await door.text('Hi');
    expect(door.linq.sent.map(({ sendKey }) => sendKey)).toEqual(['email-handle:msg-1']);
  });

  it('a reply whose answer was lost is sent again as the same message, so once', async () => {
    const door = new Door();
    door.linq.loseAnswers = true;
    expect((await door.text('Hi')).status).toBe(503);
    expect(posted[0]).toContain('send_unconfirmed');
    expect((await rows())[0]?.askSentAt).toBeNull();
    door.linq.loseAnswers = false;
    expect((await door.text('Hi')).status).toBe(200);
    expect(door.linq.sent).toHaveLength(1);
    expect((await rows())[0]?.askSentAt).toEqual(START);
  });
});

describe('a process that ends mid-turn', () => {
  it('is answered by a later delivery, once, whichever statement it ended before', async () => {
    const whole = new Door();
    await whole.text('Hi');
    const total = whole.life.statements;
    expect(total).toBeGreaterThan(6);
    for (let limit = 0; limit < total; limit += 1) {
      await db.exec('TRUNCATE linq_handle_links, sms_intake_turn_claims');
      const door = new Door();
      door.life = new Life(limit);
      await door.text('Hi').catch(() => {});
      door.life = new Life();
      const soon = await door.text('Hi');
      expect([200, 503], `ended before statement ${limit}`).toContain(soon.status);
      door.later(STALE_MS);
      const answered = await door.text('Hi');
      expect(answered.status, `ended before statement ${limit}`).toBe(200);
      expect(door.linq.sent, `ended before statement ${limit}`).toHaveLength(1);
      expect(await claims()).toEqual([expect.objectContaining({ completedAt: expect.any(Date) })]);
      expect(await rows()).toEqual([
        expect.objectContaining({ askSentAt: expect.any(Date), owedProviderId: null }),
      ]);
      await door.text('ok', { id: 'msg-2' });
      expect(door.voiceInputs.at(-1)?.ask, `ended before statement ${limit}`).toBe(false);
    }
  }, 60_000);

  it('a turn that is merely slow is not run twice, and is retried until it is done', async () => {
    const door = new Door();
    let finish: () => void = () => {};
    door.voice = () =>
      new Promise((resolve) => {
        finish = () => resolve({ status: 'written', text: 'slow hello' });
      });
    const charged = vi.spyOn(door.limiter, 'check');
    const slow = door.text('Hi');
    await vi.waitFor(() => expect(door.voiceInputs).toHaveLength(1));
    door.later(12_000);
    expect(await door.text('Hi')).toEqual({ status: 503, outcome: 'email_handle_running' });
    expect(charged).toHaveBeenCalledTimes(1);
    expect(door.voiceInputs).toHaveLength(1);
    finish();
    expect((await slow).status).toBe(200);
    expect((await door.text('Hi')).status).toBe(200);
    expect(door.linq.sent.map(({ text }) => text)).toEqual(['slow hello']);
  });

  it('two deliveries after the death: one takes the turn over', async () => {
    const door = new Door();
    door.voice = () => new Promise(() => {});
    void door.text('Hi');
    await vi.waitFor(() => expect(door.voiceInputs).toHaveLength(1));
    door.later(STALE_MS);
    door.voice = async () => ({ status: 'written', text: 'hello' });
    await Promise.all([door.text('Hi'), door.text('Hi')]);
    expect(door.voiceInputs).toHaveLength(2);
    expect(door.voiceInputs[1]?.ask).toBe(true);
    expect(door.linq.sent).toHaveLength(1);
  });
});

describe('stop and start', () => {
  const stop: OptOutReading = { intent: 'stop', confirmation: 'No more texts.', language: 'en' };
  const start: OptOutReading = { intent: 'start', confirmation: 'Back on.', language: 'en' };
  const say = (door: Door, reading: OptOutReading, body: string, id: string) => {
    door.reading = () => reading;
    return door.text(body, { id });
  };
  it('a stop is confirmed in the chat and nothing follows until they ask to start', async () => {
    const door = new Door();
    await say(door, NONE, 'Hi', 'msg-1');
    expect(await say(door, stop, 'please stop', 'msg-2')).toEqual({
      status: 200,
      outcome: 'intake',
    });
    expect(door.linq.sent.at(-1)).toEqual({
      chatId: CHAT,
      text: 'reply to: please stop',
      sendKey: 'email-handle:msg-2',
    });
    expect((await rows())[0]).toMatchObject({ state: 'stopped', stateSaidAt: at(1) });

    await say(door, NONE, 'hello?', 'msg-3');
    expect(door.counted.at(-1)).toEqual(['ignored', 'opted_out']);
    expect(door.linq.sent).toHaveLength(2);

    await say(door, start, 'ok you can text me', 'msg-4');
    expect(door.voiceInputs.at(-1)).toEqual({
      parentWords: 'ok you can text me',
      language: 'en',
      first: true,
      ask: true,
      answer: { state: 'restarted' },
    });
    expect(door.linq.sent).toHaveLength(3);
    await say(door, NONE, 'hello', 'msg-5');
    expect(door.voiceInputs.at(-1)).toMatchObject({ ask: false });
    expect(door.linq.sent).toHaveLength(4);
  });

  it('ten stops in a minute are confirmed once, and the first one stops the handle', async () => {
    const door = new Door();
    for (let i = 0; i < 10; i += 1) {
      expect(await say(door, stop, `stop ${i}`, `stop-${i}`)).toMatchObject({ status: 200 });
      expect((await rows())[0]?.state).toBe('stopped');
      door.later(6_000);
    }
    expect(door.linq.sent.map(({ text }) => text)).toEqual(['reply to: stop 0']);
    expect(door.voiceInputs).toHaveLength(1);
    const finished = await claims();
    expect(finished).toHaveLength(10);
    expect(finished.every(({ completedAt }) => completedAt !== null)).toBe(true);
    expect(posted).toEqual([]);
  });

  it('ten stops at once are confirmed once', async () => {
    const door = new Door();
    door.reading = () => stop;
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => door.text(`stop ${i}`, { id: `stop-${i}` })),
    );
    expect(door.linq.sent).toHaveLength(1);
    expect(door.voiceInputs).toHaveLength(1);
    expect((await rows())[0]?.state).toBe('stopped');
  });

  it('a second stop while the first is being confirmed leaves that confirmation to the first', async () => {
    const door = new Door();
    let finish: () => void = () => {};
    door.voice = () =>
      new Promise((resolve) => {
        finish = () => resolve({ status: 'written', text: 'stopped' });
      });
    const first = say(door, stop, 'stop', 'stop-1');
    await vi.waitFor(() => expect(door.voiceInputs).toHaveLength(1));
    await say(door, stop, 'stop!', 'stop-2');
    finish();
    await first;
    expect((await rows())[0]).toMatchObject({ stopConfirmedAt: START, owedClaimedAt: null });
    await say(door, stop, 'stop!!', 'stop-3');
    expect(door.linq.sent.map(({ sendKey }) => sendKey)).toEqual(['email-handle:stop-1']);
    expect(door.voiceInputs).toHaveLength(1);
  });

  it('a start heard before the confirmation is claimed leaves no confirmation to write', async () => {
    const times = { handleHash: HASH(), saidAt: at(1), now: START };
    const claim = () =>
      claimStopConfirmation(db.database, {
        handleHash: HASH(),
        providerId: 'stop-1',
        now: START,
        staleBefore: at(-331),
        changedAt: null,
      });
    await stopHandle(db.database, times);
    await reopenHandle(db.database, { ...times, saidAt: at(2) });
    expect(await claim()).toBe(false);
    await stopHandle(db.database, { ...times, saidAt: at(3) });
    expect(await claim()).toBe(true);
  });

  it('a stop over the limit is recorded and finished with no word written, and is confirmed by a later one', async () => {
    const door = new Door();
    const spend = RATE_LIMITS['email-handle-inbound'];
    for (let i = 0; i < spend.limit; i += 1) {
      await door.limiter.check(HASH(), 'email-handle-inbound', spend);
    }
    await say(door, stop, 'stop', 'stop-1');
    expect((await rows())[0]?.state).toBe('stopped');
    expect(door.voiceInputs).toEqual([]);
    expect(await claims()).toEqual([expect.objectContaining({ completedAt: expect.any(Date) })]);
    door.later(spend.windowSec * SECOND_MS + 1);
    await say(door, stop, 'stop!', 'stop-2');
    expect(door.linq.sent).toHaveLength(1);
  });

  it('a stop whose confirmation did not go out leaves the next one to confirm it', async () => {
    const door = new Door();
    const written = door.voice;
    door.voice = async () => ({ status: 'unwritten', reason: 'must_convey' });
    await say(door, stop, 'stop', 'stop-1');
    expect(door.linq.sent).toEqual([]);
    door.voice = written;
    await say(door, stop, 'stop!', 'stop-2');
    expect(door.linq.sent).toHaveLength(1);
  });

  it('a stop after a start is a new stop, and is confirmed', async () => {
    const door = new Door();
    await say(door, stop, 'stop', 'stop-1');
    await say(door, start, 'start', 'start-1');
    await say(door, stop, 'stop again', 'stop-2');
    await say(door, stop, 'and again', 'stop-3');
    expect(door.linq.sent.map(({ sendKey }) => sendKey)).toEqual([
      'email-handle:stop-1',
      'email-handle:start-1',
      'email-handle:stop-2',
    ]);
  });

  it('a start while a stop is still being confirmed is asked for the number as usual', async () => {
    const door = new Door();
    const written = door.voice;
    let finish: () => void = () => {};
    door.voice = () =>
      new Promise((resolve) => {
        finish = () => resolve({ status: 'written', text: 'stopped' });
      });
    const stopping = say(door, stop, 'stop', 'stop-1');
    await vi.waitFor(() => expect(door.voiceInputs).toHaveLength(1));
    door.voice = written;
    await say(door, start, 'start', 'start-1');
    expect(door.voiceInputs.at(-1)).toMatchObject({ ask: true });
    finish();
    await stopping;
    expect((await rows())[0]).toMatchObject({
      state: 'pending',
      askSentAt: START,
      stopConfirmedAt: null,
    });
  });

  it('a stop the writer cannot word sends nothing, pages, and still stops', async () => {
    const door = new Door();
    door.voice = async () => ({ status: 'unwritten', reason: 'must_convey' });
    expect((await say(door, stop, 'stop', 'msg-1')).outcome).toBe('intake_unsent');
    expect(door.linq.sent).toEqual([]);
    expect(posted[0]).toContain('email_handle_unsent');
    expect((await rows())[0]?.state).toBe('stopped');
  });

  it('a stop that lands while a reply is being written keeps that reply home', async () => {
    const door = new Door();
    const written = door.voice;
    let finish: () => void = () => {};
    door.voice = () =>
      new Promise((resolve) => {
        finish = () => resolve({ status: 'written', text: 'too late' });
      });
    const writing = door.text('Hi');
    await vi.waitFor(() => expect(door.voiceInputs).toHaveLength(1));
    door.voice = written;
    await say(door, stop, 'stop', 'msg-2');
    finish();
    await writing;
    expect(door.linq.sent.map(({ text }) => text)).toEqual(['reply to: stop']);
  });

  it('a redelivered start, answered before, does not undo a newer stop', async () => {
    const door = new Door();
    await say(door, stop, 'stop', 'stop-1');
    await say(door, start, 'start again', 'start-1');
    await say(door, stop, 'no, stop', 'stop-2');
    const sent = door.linq.sent.length;
    expect(sent).toBe(3);

    expect((await say(door, start, 'start again', 'start-1')).status).toBe(200);
    expect(door.counted.at(-1)).toEqual(['duplicate']);
    expect((await rows())[0]).toMatchObject({ state: 'stopped', stateSaidAt: at(2) });
    await say(door, NONE, 'hello?', 'msg-9');
    expect(door.counted.at(-1)).toEqual(['ignored', 'opted_out']);
    expect(door.linq.sent).toHaveLength(sent);
  });

  it('a redelivered start that was never answered does not undo a newer stop either', async () => {
    const door = new Door();
    await say(door, stop, 'stop', 'stop-1');
    door.linq.failWith = new LinqSendError('1004', 422, true);
    expect((await say(door, start, 'start again', 'start-1')).status).toBe(503);
    expect((await rows())[0]?.state).toBe('pending');
    door.linq.failWith = null;
    await say(door, stop, 'no, stop', 'stop-2');
    const sent = door.linq.sent.length;

    await say(door, start, 'start again', 'start-1');
    expect(door.counted.at(-1)).toEqual(['ignored', 'opted_out']);
    expect((await rows())[0]).toMatchObject({ state: 'stopped', stateSaidAt: at(2) });
    expect(door.linq.sent).toHaveLength(sent);
  });

  it('a start never answered reopens on its redelivery when no stop came after it', async () => {
    const door = new Door();
    await say(door, stop, 'stop', 'stop-1');
    door.linq.failWith = new LinqSendError('1004', 422, true);
    await say(door, start, 'start again', 'start-1');
    door.linq.failWith = null;
    expect((await say(door, start, 'start again', 'start-1')).status).toBe(200);
    expect((await rows())[0]).toMatchObject({ state: 'pending', stateSaidAt: at(1) });
    expect(door.linq.sent.map(({ sendKey }) => sendKey)).toEqual([
      'email-handle:stop-1',
      'email-handle:start-1',
    ]);
  });

  it('a redelivered stop does not undo a newer start, and moves no stop back in time', async () => {
    const door = new Door();
    // Each stop's turn ends after it is recorded and before it is finished.
    const dying = async (id: string) => {
      door.voice = async () => {
        door.life.ended = true;
        throw new Error('the process has ended');
      };
      await say(door, stop, `stop ${id}`, id).catch(() => {});
      door.life = new Life();
      door.voice = async () => ({ status: 'written', text: 'written' });
    };
    await dying('stop-1');
    await dying('stop-2');
    expect((await rows())[0]).toMatchObject({ state: 'stopped', stateSaidAt: at(1) });
    door.later(STALE_MS);
    await say(door, stop, 'stop stop-1', 'stop-1');
    expect((await rows())[0]).toMatchObject({ state: 'stopped', stateSaidAt: at(1) });
    await say(door, start, 'start again', 'start-1');
    const sent = door.linq.sent.length;
    await say(door, stop, 'stop stop-2', 'stop-2');
    expect(door.counted.at(-1)).toEqual(['duplicate']);
    expect((await rows())[0]?.state).toBe('pending');
    expect(door.linq.sent).toHaveLength(sent);
  });

  it('of a stop and a start sent at the same moment, the stop stands', async () => {
    const times = { handleHash: HASH(), saidAt: at(5), now: START };
    await stopHandle(db.database, { ...times, saidAt: at(4) });
    expect(await reopenHandle(db.database, times)).toBe(true);
    await stopHandle(db.database, times);
    expect(await reopenHandle(db.database, times)).toBe(false);
    expect((await rows())[0]).toMatchObject({ state: 'stopped', stateSaidAt: at(5) });
  });

  it('a redelivered stop that was confirmed is a duplicate that writes nothing', async () => {
    const door = new Door();
    await say(door, stop, 'stop', 'stop-1');
    await say(door, stop, 'stop', 'stop-1');
    expect(door.counted.at(-1)).toEqual(['duplicate']);
    expect(door.voiceInputs).toHaveLength(1);
    expect(door.linq.sent).toHaveLength(1);
  });

  it('a start Linq gave no time to reopens nothing; a stop without one still stops', async () => {
    const door = new Door();
    door.reading = () => stop;
    await door.text('stop', { id: 'stop-1', undated: true });
    expect((await rows())[0]?.state).toBe('stopped');
    door.later(60_000);
    door.reading = () => start;
    await door.text('start', { id: 'start-1', undated: true });
    expect(door.counted.at(-1)).toEqual(['ignored', 'opted_out']);
    expect((await rows())[0]?.state).toBe('stopped');
    await door.text('start', { id: 'start-2' });
    expect((await rows())[0]?.state).toBe('pending');
  });
});

describe('what a stop from an email handle covers', () => {
  const PHONE = '+14165550104';
  const stop: OptOutReading = {
    intent: 'stop',
    confirmation: 'Hale will not text you again.',
    language: 'en',
  };
  const HOUR_MS = 3_600_000;
  const ago = (hours: number) => new Date(START.getTime() - hours * HOUR_MS);
  const addPhone = async (
    owner: { familyId: string; parentUserId: string },
    phone: string,
    { verifiedAt = ago(5), revokedAt = null as Date | null } = {},
  ) => {
    const [channel] = await db.database
      .insert(schema.parentChannels)
      .values({
        userId: owner.parentUserId,
        familyId: owner.familyId,
        kind: 'sms',
        phoneE164Encrypted: encryptString(phone),
        phoneE164Hash: phoneBlindIndex(phone),
        verifiedAt,
        revokedAt,
      })
      .returning();
    if (!channel) throw new Error('no channel');
    return channel.id;
  };
  let wrote = 0;
  /** A row of the ledger: by default, what the door writes for a parent's own 1:1 text. */
  const ledgerRow = async (
    owner: { familyId: string; parentUserId: string },
    chatId: string,
    row: Partial<typeof schema.channelMessages.$inferInsert> = {},
  ) => {
    wrote += 1;
    await db.database.insert(schema.channelMessages).values({
      familyId: owner.familyId,
      parentUserId: owner.parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      providerMessageId: `row-${wrote}`,
      providerChatId: chatId,
      inGroup: false,
      sentAt: ago(1),
      createdAt: ago(1),
      ...row,
    });
  };
  const enrol = async (
    name: string,
    phone: string,
    chatId: string,
    row: Partial<typeof schema.channelMessages.$inferInsert> = {},
  ) => {
    const owner = await seedFamily(db.database, name);
    const channelId = await addPhone(owner, phone);
    await ledgerRow(owner, chatId, row);
    return { ...owner, channelId };
  };
  const revokedAt = async (channelId: string) =>
    (
      await db.database
        .select({ revokedAt: schema.parentChannels.revokedAt })
        .from(schema.parentChannels)
        .where(eq(schema.parentChannels.id, channelId))
    )[0]?.revokedAt;

  it("is worded from that thread's facts, never the reader's claim that all texts stop", async () => {
    const elsewhere = await enrol('Elsewhere', PHONE, 'chat-of-their-phone');
    const door = new Door();
    door.reading = () => stop;
    await door.text('leave me alone');
    expect(door.voiceInputs).toEqual([
      {
        parentWords: 'leave me alone',
        language: 'en',
        first: false,
        ask: false,
        answer: { state: 'stop', phoneToo: false },
      },
    ]);
    expect(door.linq.sent.map(({ text }) => text)).toEqual(['reply to: leave me alone']);
    expect(await revokedAt(elsewhere.channelId)).toBeNull();
  });

  it("in a chat the parent's own phone wrote in, it stops that phone too, on the record", async () => {
    const held = await enrol('Held', PHONE, CHAT);
    const other = await enrol('Other', '+14165550105', 'another-chat');
    const door = new Door();
    door.reading = () => stop;
    await door.text('leave me alone');
    expect(await revokedAt(held.channelId)).toEqual(START);
    expect(await revokedAt(other.channelId)).toBeNull();
    const consents = await db.database
      .select({ userId: schema.consentRecords.userId, granted: schema.consentRecords.granted })
      .from(schema.consentRecords);
    expect(consents).toEqual([{ userId: held.parentUserId, granted: false }]);
    expect(door.voiceInputs.map(({ answer }) => answer)).toEqual([
      { state: 'stop', phoneToo: true },
    ]);
    expect(door.phone.bodies()).toEqual([]);
    expect(door.linq.sent).toHaveLength(1);
    expect(await sentRows()).toEqual([confirmedTo(held)]);
    expect(await auditOf(held.familyId)).toEqual(['channel_sms_revoked', 'sms_intake_outbound']);
  });

  const sentRows = () =>
    db.database
      .select({
        familyId: schema.channelMessages.familyId,
        parentUserId: schema.channelMessages.parentUserId,
        chatId: schema.channelMessages.providerChatId,
        providerMessageId: schema.channelMessages.providerMessageId,
        body: schema.channelMessages.body,
      })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.direction, 'out'));
  const confirmedTo = ({ familyId, parentUserId }: { familyId: string; parentUserId: string }) => ({
    familyId,
    parentUserId,
    chatId: CHAT,
    providerMessageId: 'out-1',
    body: null,
  });
  const auditOf = async (familyId: string) =>
    (
      await db.database
        .select({ action: schema.auditLog.actionTaken })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.familyId, familyId))
        .orderBy(asc(schema.auditLog.actionTaken))
    ).map(({ action }) => action);

  it('the text a phone sends through the real door is the row that binds its chat', async () => {
    const owner = await seedFamily(db.database, 'Real');
    const channelId = await addPhone(owner, PHONE, { verifiedAt: ago(5) });
    const door = new Door();
    await door.text('what is on saturday?', { id: 'phone-1', from: PHONE });
    const inbound = await db.database.select().from(schema.channelMessages);
    expect(inbound).toEqual([
      expect.objectContaining({
        parentUserId: owner.parentUserId,
        providerChatId: CHAT,
        category: 'reply',
        inGroup: false,
      }),
    ]);
    await db.database.update(schema.channelMessages).set({ createdAt: START });
    door.later(60_000);
    door.reading = () => stop;
    await door.text('leave me alone', { id: 'mac-1' });
    expect(await revokedAt(channelId)).toEqual(door.now);
    expect(door.voiceInputs.at(-1)?.answer).toEqual({ state: 'stop', phoneToo: true });
  });

  const guestRows: [string, Partial<typeof schema.channelMessages.$inferInsert>][] = [
    [
      'a Secret Santa text',
      { direction: 'out', category: 'reply', templateKey: 'linq:secret_santa_draw' },
    ],
    ['an invite', { direction: 'out', category: 'co_parent_invite' }],
    [
      'a group greeting',
      { direction: 'out', category: 'intake', templateKey: 'linq:coparent_group_instructions' },
    ],
    ['an outbound row marked a 1:1', { direction: 'out', inGroup: false }],
    ['an inbound row of an unknown chat kind', { inGroup: null }],
    ['an inbound group row', { inGroup: true }],
    ['an inbound row of the onboarding session', { category: 'intake' }],
    ['an inbound row the parent was only the inviter of', { category: 'caregiver' }],
    ['an inbound row off iMessage', { channel: 'sms' }],
    ['a text sent before the number was verified', { sentAt: ago(6) }],
    ['a row written after the number was given up', { createdAt: ago(-1) }],
  ];
  /** A host with a phone and an open session, and this row in the guest's chat. */
  const hostOf = async (row: 'party' | Partial<typeof schema.channelMessages.$inferInsert>) => {
    const host = await seedFamily(db.database, 'Host');
    const channelId = await addPhone(host, PHONE);
    if (row === 'party') {
      await defaultPartyReminderDeps().recordSend(db.database, {
        familyId: host.familyId,
        hostUserId: host.parentUserId,
        dedupeKey: 'party:guest',
        providerMessageId: 'party-1',
        sentAt: ago(1),
        channel: 'imessage',
        providerChatId: CHAT,
      });
    } else {
      await ledgerRow(host, CHAT, { inGroup: row.direction === 'out' ? null : false, ...row });
    }
    await createSession(db.database, {
      phoneE164: PHONE,
      state: 'awaiting_ladder',
      sourceCode: null,
    });
    return { ...host, channelId };
  };
  const standing = async (familyId: string, channelId: string) => ({
    household: await householdRows(),
    revokedAt: await revokedAt(channelId),
    session: (await loadOpenSession(db.database, PHONE))?.state,
    audit: await auditOf(familyId),
  });

  it.each([['a party guest text', 'party' as const], ...guestRows] as const)(
    '%s binds no chat: a stop there leaves the host untouched and is worded for the address',
    async (_name, row) => {
      const host = await hostOf(row);
      if (row !== 'party' && row.createdAt) {
        // The number was given up before the row was written; they hold another one.
        await db.database
          .update(schema.parentChannels)
          .set({ revokedAt: START })
          .where(eq(schema.parentChannels.id, host.channelId));
        host.channelId = await addPhone(host, '+14165550107', { verifiedAt: START });
      }
      const before = await standing(host.familyId, host.channelId);
      expect(before).toMatchObject({ revokedAt: null, session: 'awaiting_ladder' });
      const door = new Door();
      door.reading = () => stop;
      await door.text('leave me alone');
      expect((await rows())[0]?.state).toBe('stopped');
      expect(door.linq.sent).toHaveLength(1);
      expect(door.voiceInputs.map(({ answer }) => answer)).toEqual([
        { state: 'stop', phoneToo: false },
      ]);
      expect(await standing(host.familyId, host.channelId)).toEqual(before);
    },
  );

  it.each([['a party guest text', 'party' as const], ...guestRows.slice(0, 4)] as const)(
    '%s, and a host who already stopped: the guest is still answered',
    async (_name, row) => {
      const host = await hostOf(row);
      await db.database
        .update(schema.parentChannels)
        .set({ revokedAt: START })
        .where(eq(schema.parentChannels.id, host.channelId));
      const before = await standing(host.familyId, host.channelId);
      const door = new Door();
      await door.text('Hi');
      expect(door.linq.sent.map(({ text }) => text)).toEqual(['reply to: Hi']);
      expect(await standing(host.familyId, host.channelId)).toEqual(before);
    },
  );

  it('of two numbers of one parent, only the one the chat was held with stops', async () => {
    const owner = await seedFamily(db.database, 'Moved');
    await addPhone(owner, PHONE, { verifiedAt: ago(9), revokedAt: ago(3) });
    await ledgerRow(owner, CHAT, { sentAt: ago(4), createdAt: ago(4) });
    const current = await addPhone(owner, '+14165550106', { verifiedAt: ago(3) });
    const door = new Door();
    door.reading = () => null;
    await door.text('laisse-moi', { id: 'unread-1' });
    expect((await householdRows()).opt_out_held_messages).toBe(0);
    door.reading = () => stop;
    await door.text('leave me alone');
    expect(await sentRows()).toEqual([]);
    expect(await revokedAt(current)).toBeNull();
    expect(door.voiceInputs[0]?.answer).toEqual({ state: 'stop', phoneToo: false });

    // The same parent writes here from the number they hold now: it is that number's chat.
    await ledgerRow(owner, CHAT);
    door.later(60_000);
    await door.text('I said stop', { id: 'msg-2' });
    expect(await revokedAt(current)).toEqual(door.now);
    expect(door.voiceInputs.at(-1)?.answer).toEqual({ state: 'stop', phoneToo: true });
  });

  it('a number the parent gave up for another does not silence the chat it was held with', async () => {
    const owner = await seedFamily(db.database, 'Moved');
    await addPhone(owner, PHONE, { verifiedAt: ago(9), revokedAt: ago(3) });
    await ledgerRow(owner, CHAT, { sentAt: ago(4), createdAt: ago(4) });
    const current = await addPhone(owner, '+14165550106', { verifiedAt: ago(3) });
    const door = new Door();
    await door.text('Hi');
    expect(door.linq.sent).toHaveLength(1);
    await db.database
      .update(schema.parentChannels)
      .set({ revokedAt: START })
      .where(eq(schema.parentChannels.id, current));
    await door.text('Hi again', { id: 'msg-2' });
    expect(door.counted.at(-1)).toEqual(['ignored', 'opted_out']);
  });

  it("a number that is someone else's now is not stopped by its old holder's chat, nor quiets it", async () => {
    const before = await seedFamily(db.database, 'Before');
    await addPhone(before, PHONE, { verifiedAt: ago(9), revokedAt: ago(3) });
    await ledgerRow(before, CHAT, { sentAt: ago(4), createdAt: ago(4) });
    const holder = await seedFamily(db.database, 'Holder');
    const held = await addPhone(holder, PHONE, { verifiedAt: ago(2) });
    const door = new Door();
    await door.text('Hi');
    expect(door.linq.sent).toHaveLength(1);
    door.reading = () => stop;
    await door.text('leave me alone', { id: 'msg-2' });
    expect(await revokedAt(held)).toBeNull();
    expect(await sentRows()).toEqual([]);
    expect(door.voiceInputs.at(-1)?.answer).toEqual({ state: 'stop', phoneToo: false });
  });

  it('a phone that started again is stopped by the next stop here, and that one is confirmed', async () => {
    const owner = await seedFamily(db.database, 'Back');
    await addPhone(owner, PHONE, { verifiedAt: ago(9) });
    await ledgerRow(owner, CHAT);
    const door = new Door();
    door.reading = () => stop;
    await door.text('leave me alone');
    door.later(HOUR_MS);
    const again = await addPhone(owner, PHONE, { verifiedAt: door.now });
    door.later(HOUR_MS);
    await door.text('stop, please', { id: 'msg-2' });
    expect(await revokedAt(again)).toEqual(door.now);
    expect(door.linq.sent).toHaveLength(2);
    expect(door.voiceInputs.at(-1)?.answer).toEqual({ state: 'stop', phoneToo: true });
  });

  it("another person's open session on the number is not stopped with it", async () => {
    const held = await enrol('Held', PHONE, CHAT);
    const other = await enrol('Other', '+14165550105', 'another-chat');
    const session = await createSession(db.database, {
      phoneE164: PHONE,
      state: 'awaiting_ladder',
      sourceCode: null,
    });
    await db.database
      .update(schema.smsIntakeSessions)
      .set({ familyId: other.familyId, userId: other.parentUserId })
      .where(eq(schema.smsIntakeSessions.id, session.id));
    const door = new Door();
    door.reading = () => stop;
    await door.text('leave me alone');
    expect(await revokedAt(held.channelId)).toEqual(START);
    expect(await revokedAt(other.channelId)).toBeNull();
    expect((await loadOpenSession(db.database, PHONE))?.id).toBe(session.id);
  });

  it("every reply Linq took in a parent's 1:1 is on their record, and none is elsewhere", async () => {
    const held = await enrol('Held', PHONE, CHAT);
    const door = new Door();
    await door.text('Hi');
    expect(await sentRows()).toEqual([confirmedTo(held)]);
    expect(await auditOf(held.familyId)).toEqual(['sms_intake_outbound']);
    door.reading = () => ({ intent: 'crisis_emergency', confirmation: '', language: 'en' });
    await door.text('he is choking', { id: 'msg-2' });
    expect(await sentRows()).toEqual([confirmedTo(held), confirmedTo(held)]);
    door.linq.failWith = new LinqSendError('1004', 422, true);
    door.reading = () => NONE;
    expect((await door.text('thanks', { id: 'msg-3' })).status).toBe(503);
    expect(await sentRows()).toHaveLength(2);
    door.linq.failWith = null;
    await door.text('hello', { id: 'msg-4', chat: { id: 'a-chat-of-nobody' } });
    expect(door.linq.sent).toHaveLength(3);
    expect(await sentRows()).toHaveLength(2);
  });

  it('a family the parent has left keeps no record of it, and their phone still stops', async () => {
    const left = await enrol('Left', PHONE, CHAT);
    await db.database.delete(schema.familyMembers);
    const door = new Door();
    door.reading = () => null;
    expect((await door.text('laisse-moi')).status).toBe(503);
    expect((await householdRows()).opt_out_held_messages).toBe(0);
    door.reading = () => NONE;
    await door.text('Hi', { id: 'msg-2' });
    door.reading = () => stop;
    await door.text('leave me alone', { id: 'msg-3' });
    expect(door.linq.sent).toHaveLength(2);
    expect(await sentRows()).toEqual([]);
    expect((await householdRows()).channel_messages).toBe(1);
    expect(await revokedAt(left.channelId)).toEqual(START);
  });

  it("a send is on the record of the family the parent's live number is in", async () => {
    const before = await enrol('Before', PHONE, CHAT);
    await db.database.update(schema.parentChannels).set({ revokedAt: ago(0.5) });
    const now = await seedFamily(db.database, 'Now');
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId: now.familyId, userId: before.parentUserId, role: 'co_parent' });
    const owner = { familyId: now.familyId, parentUserId: before.parentUserId };
    await addPhone(owner, PHONE, { verifiedAt: ago(0.4) });
    const door = new Door();
    await door.text('Hi');
    expect(await sentRows()).toEqual([confirmedTo(owner)]);
  });

  describe('a text the opt-out reader could not read', () => {
    const holds = () => db.database.select().from(schema.optOutHeldMessages);

    it("holds the phone of a parent's 1:1 by that text, and a later read lets it go", async () => {
      const held = await enrol('Held', PHONE, CHAT);
      await enrol('Other', '+14165550105', 'another-chat');
      const door = new Door();
      door.reading = () => null;
      for (let delivery = 0; delivery < 2; delivery += 1) {
        expect((await door.text('laisse-moi')).status).toBe(503);
        expect(await holds()).toEqual([
          expect.objectContaining({
            providerMessageId: 'msg-1',
            phoneHash: phoneBlindIndex(PHONE),
            kind: 'message',
          }),
        ]);
      }
      const [hold] = await holds();
      if (!hold) throw new Error('no hold');
      expect(await resolveHeldText(db.database, hold)).toMatchObject({
        authorUserId: held.parentUserId,
        inbound: { body: 'laisse-moi', chatId: CHAT },
      });
      expect(door.linq.sent).toEqual([]);

      door.reading = () => NONE;
      expect((await door.text('laisse-moi')).status).toBe(200);
      expect(await holds()).toEqual([]);
      expect(door.linq.sent).toHaveLength(1);
      expect(await revokedAt(held.channelId)).toBeNull();
    });

    it('read later as a stop, it stops the phone and only then lets the hold go', async () => {
      const held = await enrol('Held', PHONE, CHAT);
      const door = new Door();
      door.reading = () => null;
      await door.text('laisse-moi');
      expect(await holds()).toHaveLength(1);
      door.reading = () => stop;
      await door.text('laisse-moi');
      expect(await revokedAt(held.channelId)).toEqual(START);
      expect(await holds()).toEqual([]);
    });

    it('the held row does not itself bind the chat', async () => {
      const held = await enrol('Held', PHONE, CHAT);
      const door = new Door();
      door.reading = () => null;
      await door.text('laisse-moi');
      await db.database
        .delete(schema.channelMessages)
        .where(eq(schema.channelMessages.category, 'reply'));
      door.reading = () => stop;
      await door.text('stop', { id: 'msg-2' });
      expect(await revokedAt(held.channelId)).toBeNull();
    });

    it('holds nobody in a chat that is no known parent, and no phone already stopped', async () => {
      const host = await hostOf('party');
      const door = new Door();
      door.reading = () => null;
      const before = await standing(host.familyId, host.channelId);
      expect((await door.text('laisse-moi')).status).toBe(503);
      expect(await standing(host.familyId, host.channelId)).toEqual(before);
      await ledgerRow(host, CHAT);
      await db.database
        .update(schema.parentChannels)
        .set({ revokedAt: START })
        .where(eq(schema.parentChannels.id, host.channelId));
      await door.text('laisse-moi', { id: 'msg-2' });
      expect(await holds()).toEqual([]);
    });
  });

  it('the phone stays stopped when the confirmation cannot be written', async () => {
    const held = await enrol('Held', PHONE, CHAT);
    const door = new Door();
    door.reading = () => stop;
    door.voice = async () => ({ status: 'unwritten', reason: 'judge_failed' });
    await door.text('leave me alone');
    expect(door.linq.sent).toEqual([]);
    expect(posted[0]).toContain('email_handle_unsent');
    expect(await revokedAt(held.channelId)).toEqual(START);
  });

  it('a chat whose phone said stop gets nothing from the email, a start included', async () => {
    const held = await enrol('Held', PHONE, CHAT);
    const door = new Door();
    await db.database
      .update(schema.parentChannels)
      .set({ revokedAt: START })
      .where(eq(schema.parentChannels.id, held.channelId));
    for (const intent of ['none', 'start'] as const) {
      door.reading = () => ({ ...stop, intent });
      await door.text(intent, { id: intent });
      expect(door.counted.at(-1)).toEqual(['ignored', 'opted_out']);
    }
    expect(door.linq.sent).toEqual([]);
    expect(door.voiceInputs).toEqual([]);
    expect(await revokedAt(held.channelId)).toEqual(START);
  });

  it('a phone that stops while a reply to its chat is being written keeps that reply home', async () => {
    const held = await enrol('Held', PHONE, CHAT);
    const door = new Door();
    door.voice = async () => {
      await db.database
        .update(schema.parentChannels)
        .set({ revokedAt: START })
        .where(eq(schema.parentChannels.id, held.channelId));
      return { status: 'written', text: 'too late' };
    };
    await door.text('Hi');
    expect(door.linq.sent).toEqual([]);
    expect(door.counted.at(-1)).toEqual(['ignored', 'opted_out']);
  });

  it('a redelivered stop does not revoke a consent given after it was sent', async () => {
    const door = new Door();
    const owner = await seedFamily(db.database, 'Newer');
    const newer = await addPhone(owner, PHONE, { verifiedAt: at(60) });
    await ledgerRow(owner, CHAT, { sentAt: at(90), createdAt: at(90) });
    door.reading = () => stop;
    await door.text('leave me alone');
    expect(await revokedAt(newer)).toBeNull();
    expect((await rows())[0]?.state).toBe('stopped');
    expect(door.voiceInputs[0]?.answer).toEqual({ state: 'stop', phoneToo: false });
  });

  it('a process that ends at any statement of it leaves a stop that a redelivery finishes once', async () => {
    const run = async (limit?: number) => {
      await db.exec(
        'TRUNCATE linq_handle_links, sms_intake_turn_claims, sms_intake_sessions, users, families CASCADE',
      );
      const held = await enrol('Held', PHONE, CHAT);
      await createSession(db.database, {
        phoneE164: PHONE,
        state: 'awaiting_ladder',
        sourceCode: null,
      });
      const door = new Door();
      door.reading = () => stop;
      door.life = new Life(limit);
      await door.text('leave me alone').catch(() => {});
      return { door, held };
    };
    const whole = await run();
    const total = whole.door.life.statements;
    expect(total).toBeGreaterThan(8);
    for (let limit = 0; limit < total; limit += 1) {
      const { door, held } = await run(limit);
      door.life = new Life();
      door.later(STALE_MS);
      await door.text('leave me alone');
      const why = `ended before statement ${limit}`;
      expect((await rows())[0]?.state, why).toBe('stopped');
      expect(await revokedAt(held.channelId), why).not.toBeNull();
      expect(await loadOpenSession(db.database, PHONE), why).toBeNull();
      expect(door.linq.sent, why).toHaveLength(1);
      expect((await db.database.select().from(schema.consentRecords)).length, why).toBe(1);
    }
  }, 60_000);
});

describe('a crisis', () => {
  it('a crisis gets the crisis reply alone, and the ask waits for the next text', async () => {
    const door = new Door();
    door.reading = () => ({
      intent: 'crisis_emergency',
      confirmation: '',
      language: 'en',
      situation: 'choking',
      who: 'child',
    });
    expect((await door.text('he is choking')).status).toBe(200);
    expect(door.linq.sent).toEqual([
      { chatId: CHAT, text: 'crisis_emergency: call 911', sendKey: 'email-handle:msg-1' },
    ]);
    expect(door.voiceInputs).toEqual([]);
    door.reading = () => NONE;
    await door.text('thanks, he is ok', { id: 'msg-2' });
    expect(door.voiceInputs[0]?.ask).toBe(true);
  });

  it('a crisis only the answer model saw is answered the same way, and owes no ask', async () => {
    const door = new Door();
    door.saidLine = { write: async () => 'Call or text 988, or 911.' };
    door.answer = { status: 'mental_crisis' };
    await door.text('i cannot do this any more');
    expect(door.linq.sent.map(({ text }) => text)).toEqual(['Call or text 988, or 911.']);
    expect(door.voiceInputs).toEqual([]);
    expect((await rows())[0]).toMatchObject({ askSentAt: null, owedProviderId: null });
  });

  it('a crisis nobody could word pages #ops, sends nothing and is delivered again', async () => {
    const door = new Door();
    door.saidLine = { write: async () => null };
    door.reading = () => ({ intent: 'crisis_emergency', confirmation: '', language: 'en' });
    expect((await door.text('help')).status).toBe(503);
    expect(door.linq.sent).toEqual([]);
    expect(posted).toHaveLength(1);
    expect(await claims()).toEqual([]);
  });
});

describe('every other shape is main', () => {
  it.each([undefined, 'false', 'true\n', 'TRUE'])(
    'flag %j: ignored as email_handle with no read, send or row',
    async (value) => {
      vi.stubEnv(EMAIL_HANDLE_INTAKE_ENV, value);
      const door = new Door();
      expect(await door.text('Hi')).toEqual({ status: 200, outcome: 'ignored' });
      expect(door.counted).toEqual([['ignored', 'email_handle']]);
      expect(door.reads).toBe(0);
      expect(door.linq.sent).toEqual([]);
      expect(await rows()).toEqual([]);
      expect(await claims()).toEqual([]);
    },
  );

  it('an email in a group stays an unknown sender', async () => {
    const door = new Door();
    await door.text('Hi', { chat: { is_group: true } });
    expect(door.counted).toEqual([['ignored', 'group_unknown_sender']]);
    expect(door.voiceInputs).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  it('a chat Linq did not call a 1:1 is not answered, under its own reason', async () => {
    const door = new Door();
    await door.text('Hi', { chat: { is_group: undefined } });
    expect(door.counted).toEqual([['ignored', 'email_handle_chat_unknown']]);
    expect(door.reads).toBe(0);
    expect(await rows()).toEqual([]);
  });

  it('a sender that is neither a phone nor an email stays invalid_number', async () => {
    const door = new Door();
    await door.text('Hi', { from: '12345' });
    expect(door.counted).toEqual([['ignored', 'invalid_number']]);
  });
});

it('no log line holds the address, a typed number or the words', async () => {
  const door = new Door();
  await door.text('zebra crossing, my number is 416-555-0101');
  door.linq.failWith = new LinqSendError('1004', 422, true);
  await door.text('zebra again 416-555-0101', { id: 'msg-2' });
  expect(logged.join()).toContain('email_handle_unsent');
  expect(logged.join()).not.toMatch(/zebra|416-?555|example\.com|parent\.one/i);
});

it('the row a handle leaves is found by its blind index and by nothing else', async () => {
  const door = new Door();
  await door.text('Hi');
  const found = await db.database
    .select()
    .from(schema.linqHandleLinks)
    .where(eq(schema.linqHandleLinks.handleHash, HASH()));
  expect(found).toHaveLength(1);
  expect(JSON.stringify(found)).not.toMatch(/parent|example/i);
});

it('no model call of the turn is traced with its content', async () => {
  vi.stubEnv('POSTHOG_LLM_CONTENT_ENABLED', 'true');
  const captured: string[] = [];
  const traced = traceAnthropic(
    {
      messages: {
        create: async (..._request: never[]) => ({
          content: [],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
        }),
      },
    },
    {},
    {
      capture: (event: unknown) => {
        captured.push(JSON.stringify(event));
      },
      flush: async () => {},
    } as never,
  );
  const say = (who: string) =>
    traced.messages.create({ model: 'm', messages: [{ role: 'user', content: who }] } as never);

  // The door's own reader, which the co-parent steer before this lane reads with.
  setSharedOptOutReader({
    read: async () => {
      await say('marker-shared-reader');
      return NONE;
    },
  });
  const door = new Door();
  door.reading = () => {
    void say('marker-reader');
    return NONE;
  };
  door.voice = async () => {
    await say('marker-voice');
    return { status: 'written', text: 'hello' };
  };
  const answer = door.answer;
  Object.defineProperty(door, 'answer', {
    get: () => {
      void say('marker-composer');
      return answer;
    },
  });
  await door.text('what is this?');
  await door.text('ça va mal', { id: 'msg-2' });
  await vi.waitFor(() => expect(captured.length).toBeGreaterThanOrEqual(6));
  expect(captured.join()).not.toContain('marker');
  // The same shared reader is traced, words and all, on a text from a phone.
  await door.text('who is this?', { id: 'phone-1', from: '+14165550100' });
  await vi.waitFor(() => expect(captured.join()).toContain('marker-shared-reader'));
  setSharedOptOutReader(null);

  const before = captured.length;
  await say('marker-outside');
  await vi.waitFor(() => expect(captured.length).toBe(before + 1));
  expect(captured.at(-1)).toContain('marker-outside');
});

it('the migration applies to a database that already has it', async () => {
  await db.database
    .insert(schema.linqHandleLinks)
    .values({ handleHash: 'kept', lastInboundAt: START });
  await db.applyMigration('0274_linq_handle_links.sql');
  expect((await rows()).map(({ handleHash, state }) => ({ handleHash, state }))).toEqual([
    { handleHash: 'kept', state: 'pending' },
  ]);
  const rls = await db.client.query(
    "select relrowsecurity as on from pg_class where relname = 'linq_handle_links'",
  );
  expect(rls.rows).toEqual([{ on: true }]);
});
