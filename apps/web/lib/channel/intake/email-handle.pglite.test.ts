import { createHmac } from 'node:crypto';
import { type Database, schema } from '@hale/db';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CountedInbound } from '~/lib/channel/inbound-outcome';
import { handleLinqInboundRequest } from '~/lib/channel/linq/inbound';
import { LinqSendError } from '~/lib/channel/linq/transport';
import type { SaidLineWriter } from '~/lib/channel/voice/said-line';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import type { IntakeAnswerInput, IntakeAnswerOutcome } from './answer';
import { parentTextsBefore } from './email-handle';
import { EMAIL_HANDLE_INTAKE_ENV } from './email-handle-flag';
import type { EmailHandleReply, EmailHandleReplyInput } from './email-handle-voice';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeRadar,
} from './fakes';
import { type Inbound, type IntakeDeps, handleInboundSms } from './machine';
import type { OptOutReading } from './opt-out-reader';
import { scriptedFriendVoice } from './scripted-friend-voice.fixture';
import { FakeTransport } from './transport';

/**
 * Shapes that are not a 1:1 iMessage from an Apple ID email. A 1:1 email is a normal
 * parent text (email-parent.test.ts). Groups, other transports, and a chat Linq did
 * not call a 1:1 stay ignored. Resend inbound is a different door.
 */

const KEY_BYTES = Buffer.alloc(32, 9);
const CHAT = '8f392755-6865-4b18-880a-227f9d8b458f';
const HANDLE = 'Parent.One@Example.com';
const START = new Date('2026-11-30T15:00:00.000Z');
const SECOND_MS = 1000;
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
  vi.stubEnv('VERCEL_ENV', 'production');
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
  constructor(
    private readonly limit = Number.POSITIVE_INFINITY,
    private readonly endsBefore?: RegExp,
  ) {
    this.database = drizzle(this.mortal(db.client) as never, {
      schema,
      casing: 'snake_case',
    }) as unknown as Database;
  }
  step(statement: unknown): void {
    if (this.statements >= this.limit || this.endsBefore?.test(String(statement))) {
      this.ended = true;
    }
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
            this.step(args[0]);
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

  intake(): IntakeDeps {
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

const rows = () => db.database.select().from(schema.linqHandleLinks);

describe('parent texts already in the chat', () => {
  it('keeps earlier parent texts and drops the current one', () => {
    expect(
      parentTextsBefore(
        [
          {
            path: '/preview/inbound',
            body: { messageId: 'a', text: 'swim lessons for my 4-year-old' },
          },
          { path: '/preview/inbound', body: { messageId: 'b', text: '4375550100' } },
          { path: '/messages', body: { text: 'not a parent text' } },
        ],
        'b',
      ),
    ).toBe('swim lessons for my 4-year-old');
  });
});

describe('every other shape is main', () => {
  it.each([undefined, 'false', 'true\n', 'TRUE', 'true'])(
    'flag %j: a 1:1 iMessage email is intake, not the mobile refusal',
    async (value) => {
      vi.stubEnv(EMAIL_HANDLE_INTAKE_ENV, value);
      const door = new Door();
      expect(await door.text('Hi')).toEqual({ status: 200, outcome: 'intake' });
      expect(door.linq.sent).toEqual([]);
      expect(door.voiceInputs).toEqual([]);
      const sent = door.phone.bodies().join('\n');
      expect(sent.length).toBeGreaterThan(0);
      expect(sent).not.toMatch(/own mobile|from an email|email address/i);
      expect(await rows()).toEqual([]);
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

  it.each([
    ['sms', false, 'email_handle'],
    ['whatsapp', false, 'email_handle'],
    [undefined, false, 'email_handle'],
    ['imessage', true, 'email_handle'],
    ['imessage', undefined, 'email_handle_chat_unknown'],
  ] as const)(
    'the machine itself, over %s with isGroup %s: ignored as %s with nothing read or sent',
    async (transport, isGroup, reason) => {
      const turn = (door: Door, over: Partial<Inbound>) =>
        handleInboundSms(
          door.life.database,
          {
            from: HANDLE,
            body: 'Hi',
            providerId: 'msg-1',
            receivedAt: START,
            transport: 'imessage',
            isGroup: false,
            chatId: CHAT,
            ...over,
          } as Inbound,
          door.intake(),
        );
      const door = new Door();
      expect(await turn(door, { transport, isGroup })).toEqual({ status: 'ignored', reason });
      expect(await turn(door, { chatId: undefined })).toEqual({
        status: 'ignored',
        reason: 'email_handle',
      });
      expect(door.life.statements).toBe(0);
      expect(door.reads).toBe(0);
    },
  );

  it('a sender that is neither a phone nor an email stays invalid_number', async () => {
    const door = new Door();
    await door.text('Hi', { from: '12345' });
    expect(door.counted).toEqual([['ignored', 'invalid_number']]);
  });
});

it('the migration applies to a database that already has it', async () => {
  await db.database
    .insert(schema.linqHandleLinks)
    .values({ handleHash: 'kept', lastInboundAt: START });
  await db.applyMigration('0275_linq_handle_links.sql');
  expect((await rows()).map(({ handleHash, state }) => ({ handleHash, state }))).toEqual([
    { handleHash: 'kept', state: 'pending' },
  ]);
  const rls = await db.client.query(
    "select relrowsecurity as on from pg_class where relname = 'linq_handle_links'",
  );
  expect(rls.rows).toEqual([{ on: true }]);
});
