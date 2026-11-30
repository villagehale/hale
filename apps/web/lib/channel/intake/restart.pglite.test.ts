import { randomUUID } from 'node:crypto';
import { type Database, schema } from '@hale/db';
import { and, eq, isNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleLinqInboundRequest } from '~/lib/channel/linq/inbound';
import { LINQ_WEBHOOK_VERSION, signLinqWebhook } from '~/lib/channel/linq/signature';
import { createChatReplyTransport } from '~/lib/channel/outbound-transport';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { askWriter } from '~/lib/testing/consent-double';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeRadar,
  fakeSilentAnswerComposer,
} from './fakes';
import type { IntakeDeps } from './machine';
import type { OptOutReader } from './opt-out-reader';
import {
  SCRIPTED_START_CONFIRMATION,
  SCRIPTED_STOP_CONFIRMATION,
  scriptedOptOutReader,
} from './scripted-opt-out-reader.fixture';
import { createSession, saveSession } from './session';

/**
 * VIL-832 · a text that reads as "start" re-enrols a number that stopped, once, and its one
 * confirmation reaches the parent however often Linq delivers the text. From anyone else it
 * is a text like any other. Every text here comes in through the signed Linq door and every
 * reply leaves through the real in-chat transport: only `fetch` is a stand-in.
 */
const SECRET = `whsec_${Buffer.alloc(24, 3).toString('base64')}`;
const T0 = Date.parse('2026-11-30T15:00:00.000Z');
const WELCOME = SCRIPTED_START_CONFIRMATION;

let db: TestDb;

beforeAll(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_WEBHOOK_SECRET', SECRET);
  vi.stubEnv('LINQ_FROM_E164', '+15555550100');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await db.exec(
    'truncate table families, users, sms_intake_turn_claims, sms_intake_sessions, channel_messages, consent_records, audit_log cascade',
  );
});

/** A process that lives through `limit` statements and sends, and no further. */
class Life {
  readonly steps: string[] = [];
  ended = false;
  /** Runs once the statement at this index has run. */
  afterStep: { index: number; run: () => Promise<unknown> } | null = null;
  /** Each statement takes longer than the clock's tick. */
  slow = false;
  readonly database: Database;

  constructor(private readonly limit = Number.POSITIVE_INFINITY) {
    this.database = drizzle(this.mortal(db.client) as never, {
      schema,
      casing: 'snake_case',
    }) as unknown as Database;
  }

  step(text: string): void {
    if (this.steps.length >= this.limit) this.ended = true;
    if (this.ended) throw new Error('the process has ended');
    this.steps.push(text);
  }

  private mortal(client: object): object {
    return new Proxy(client, {
      get: (target, key) => {
        const value = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        if (key === 'query' || key === 'exec') {
          return async (text: string, ...rest: unknown[]) => {
            this.step(text);
            const index = this.steps.length - 1;
            const rows = await value.call(target, text, ...rest);
            if (this.afterStep?.index === index) await this.afterStep.run();
            if (this.slow) await new Promise((resolve) => setTimeout(resolve, 5));
            return rows;
          };
        }
        if (key === 'transaction') {
          return (work: (tx: object) => Promise<unknown>) =>
            value.call(target, async (tx: object) => {
              const out = await work(this.mortal(tx));
              this.step('commit');
              return out;
            });
        }
        return value.bind(target);
      },
    });
  }
}

/** `lost` and `taken_409`: Linq has the message, and its answer does not say so. */
type Fault = 'network' | 'lost' | 'taken_409' | 400 | 408 | 409 | 425 | 429 | 500 | 503;

/** Linq: a message posted again under a key it has seen is the message it has. */
class Linq {
  /** The bubbles the parent has. */
  readonly bubbles: string[] = [];
  /** The key of every message POST, in order. */
  readonly keys: Array<string | null> = [];
  readonly faults: Fault[] = [];
  /** Runs once Linq has the message, before it answers. */
  onTaken: (() => Promise<void>) | null = null;
  life: Life | null = null;
  private readonly byKey = new Map<string, string>();

  readonly fetch = async (url: unknown, init?: RequestInit): Promise<Response> => {
    const path = String(url);
    if (!/\/chats\/[^/]+\/messages$/.test(path) || init?.method !== 'POST') {
      return new Response(null, { status: 204 });
    }
    this.life?.step('send');
    const { message } = JSON.parse(String(init.body)) as {
      message: { parts: Array<{ value?: string }>; idempotency_key?: string };
    };
    const key = message.idempotency_key ?? null;
    this.keys.push(key);
    const fault = this.faults.shift();
    if (fault === 'network') throw new TypeError('fetch failed');
    if (typeof fault === 'number')
      return Response.json({ error: { code: 2002 } }, { status: fault });
    const seen = key ? this.byKey.get(key) : undefined;
    const id = seen ?? `out-${randomUUID()}`;
    if (!seen) {
      this.bubbles.push(message.parts.map((part) => part.value ?? '').join(''));
      if (key) this.byKey.set(key, id);
    }
    const taken = this.onTaken;
    this.onTaken = null;
    await taken?.();
    if (fault === 'lost') throw new TypeError('fetch failed');
    if (fault === 'taken_409') return Response.json({ error: { code: 2002 } }, { status: 409 });
    return Response.json({ message: { id } }, { status: 202 });
  };
}

interface Text {
  id: string;
  body: string;
  /** Minutes after T0 the sender sent it. Linq says the same on every delivery. Null: Linq
   * does not say. */
  at: number | null;
  isGroup?: boolean;
}

/** One phone's conversation with Hale, through the door. */
class Phone {
  readonly linq = new Linq();
  readonly enqueued: string[] = [];
  reader: OptOutReader = scriptedOptOutReader;
  readonly chat = `chat-${randomUUID()}`;

  constructor(readonly number: string) {}

  async deliver(text: Text, life: Life = new Life()): Promise<string> {
    this.linq.life = life;
    vi.stubGlobal('fetch', this.linq.fetch);
    const rawBody = JSON.stringify({
      api_version: 'v3',
      webhook_version: LINQ_WEBHOOK_VERSION,
      event_type: 'message.received',
      event_id: `event-${text.id}`,
      data: {
        id: text.id,
        direction: 'inbound',
        sender_handle: { handle: this.number, is_me: false },
        chat: { id: this.chat, is_group: text.isGroup ?? false },
        parts: [{ type: 'text', value: text.body }],
        ...(text.at === null ? {} : { sent_at: new Date(T0 + text.at * 60_000).toISOString() }),
        service: 'iMessage',
      },
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const webhookId = `webhook-${text.id}`;
    const request = new Request(
      `https://app.example.com/api/channels/linq/inbound?version=${LINQ_WEBHOOK_VERSION}`,
      {
        method: 'POST',
        headers: {
          'webhook-id': webhookId,
          'webhook-timestamp': timestamp,
          'webhook-signature': signLinqWebhook({ secret: SECRET, webhookId, timestamp, rawBody }),
        },
        body: rawBody,
      },
    );
    try {
      const response = await handleLinqInboundRequest(request, {
        database: life.database,
        intake: () => this.intake(),
        enqueue: async (job) => {
          life.step('enqueue');
          this.enqueued.push(job.provider_message_id);
        },
        log: { info: () => {}, warn: () => {}, error: () => {} },
        countOutcome: async () => {},
        markRead: async () => ({ status: 'accepted' }),
      });
      const answer = (await response.json()) as { outcome?: string };
      return `${response.status} ${answer.outcome ?? ''}`.trim();
    } catch (err) {
      // withWebhookFailureAlert answers Linq 500, and Linq delivers the text again.
      return `500 ${err instanceof Error ? err.message : ''}`.trim();
    }
  }

  private intake(): IntakeDeps {
    return {
      transport: createChatReplyTransport({ chatId: this.chat }),
      threadMessage: async () => 'thread',
      extractor: new FakeExtractor([{ children: [], postalCode: null }]),
      intentReader: new FakeIntentReader([]),
      radar: fakeRadar,
      answerComposer: fakeSilentAnswerComposer,
      openQuestions: fakeNoOpenQuestions,
      identityAsk: new FakeIdentityAsk(),
      limiter: new FakeRateLimiter(() => Date.now()),
      consent: { read: async () => ({ verdict: 'neither' as const, target: 'none' as const }) },
      consentAsk: askWriter(),
      optOutReader: this.reader,
    };
  }
}

async function holdChannel(
  who: { userId: string; familyId: string },
  number: string,
  at: { verified: number; revoked?: number },
): Promise<void> {
  await db.database.insert(schema.parentChannels).values({
    userId: who.userId,
    familyId: who.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(number),
    phoneE164Hash: phoneBlindIndex(number),
    verifiedAt: new Date(T0 + at.verified * 60_000),
    revokedAt: at.revoked === undefined ? null : new Date(T0 + at.revoked * 60_000),
    createdAt: new Date(T0 + at.verified * 60_000),
  });
}

async function seedParent(
  number: string,
): Promise<{ phone: Phone; familyId: string; userId: string }> {
  const { familyId, parentUserId: userId } = await seedFamily(db.database);
  await holdChannel({ userId, familyId }, number, { verified: -100 });
  return { phone: new Phone(number), familyId, userId };
}

/** A parent whose number said stop, through the door. */
async function seedStopped(
  number = '+15555550101',
): Promise<{ phone: Phone; familyId: string; userId: string }> {
  const parent = await seedParent(number);
  expect(await parent.phone.deliver({ id: 'stop-1', body: 'STOP', at: 0 })).toBe('200 intake');
  parent.phone.linq.bubbles.length = 0;
  parent.phone.linq.keys.length = 0;
  return parent;
}

const START = { id: 'start-1', body: 'START', at: 10 };

async function liveChannels(userId: string): Promise<number> {
  const rows = await db.database
    .select({ id: schema.parentChannels.id })
    .from(schema.parentChannels)
    .where(and(eq(schema.parentChannels.userId, userId), isNull(schema.parentChannels.revokedAt)));
  return rows.length;
}

/** What one start leaves on record for this family. */
async function record(familyId: string, userId: string) {
  const consents = await db.database
    .select({ granted: schema.consentRecords.granted })
    .from(schema.consentRecords)
    .where(eq(schema.consentRecords.userId, userId));
  const out = await db.database
    .select({ id: schema.channelMessages.id })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, familyId),
        eq(schema.channelMessages.direction, 'out'),
        eq(schema.channelMessages.category, 'intake'),
      ),
    );
  const audits = await db.database
    .select({ action: schema.auditLog.actionTaken })
    .from(schema.auditLog)
    .where(eq(schema.auditLog.familyId, familyId));
  const times = (action: string) => audits.filter((row) => row.action === action).length;
  return {
    live: await liveChannels(userId),
    granted: consents.filter((row) => row.granted).length,
    enrolled: times('channel_sms_enrolled'),
    // The stop's own confirmation is one row and one audit row of each count.
    outRows: out.length - 1,
    outAudits: times('sms_intake_outbound') - 1,
  };
}

const ONCE = { live: 1, granted: 1, enrolled: 1, outRows: 1, outAudits: 1 };

async function inboundRows(familyId: string): Promise<string[]> {
  const rows = await db.database
    .select({ id: schema.channelMessages.providerMessageId })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, familyId),
        eq(schema.channelMessages.direction, 'in'),
        eq(schema.channelMessages.category, 'reply'),
      ),
    );
  return rows.map((row) => row.id ?? '');
}

describe('a start from a number that stopped', () => {
  it('re-enrols it and confirms once (positive control)', async () => {
    const { phone, familyId, userId } = await seedStopped();

    expect(await phone.deliver(START)).toBe('200 intake');

    expect(phone.linq.bubbles).toEqual([WELCOME]);
    expect(await record(familyId, userId)).toEqual(ONCE);
  });

  it.each<Fault>(['network', 500, 503, 429, 408, 409, 425])(
    'is finished by the redelivery when its one confirmation failed (%s)',
    async (fault) => {
      const { phone, familyId, userId } = await seedStopped();
      phone.linq.faults.push(fault);

      expect(await phone.deliver(START)).toMatch(/^500/);
      expect(phone.linq.bubbles).toEqual([]);
      expect(await phone.deliver(START)).toBe('200 intake');

      expect(phone.linq.bubbles).toEqual([WELCOME]);
      expect(await record(familyId, userId)).toEqual(ONCE);
    },
  );

  it.each<[Fault, string, string]>([
    ['lost', 'false', 'false'],
    ['lost', 'true', 'false'],
    ['lost', 'true', 'true'],
    ['taken_409', 'false', 'false'],
    ['taken_409', 'true', 'false'],
    ['taken_409', 'true', 'true'],
  ])(
    'whose answer was %s after Linq took it is one bubble, under one key (receipt %s, one key %s)',
    async (fault, receipt, oneKey) => {
      vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', receipt);
      vi.stubEnv('ONE_LINQ_KEY_PER_MESSAGE_ENABLED', oneKey);
      const { phone, familyId, userId } = await seedStopped();
      phone.linq.faults.push(fault);

      expect(await phone.deliver(START)).toMatch(/^500/);
      expect(await phone.deliver(START)).toBe('200 intake');

      expect(phone.linq.bubbles).toEqual([WELCOME]);
      expect(phone.linq.keys).toEqual([expect.any(String), phone.linq.keys[0]]);
      expect(await record(familyId, userId)).toEqual(ONCE);
    },
  );

  it('delivered again while its send is open, and answered 409 there, keeps its row', async () => {
    const { phone, familyId, userId } = await seedStopped();
    let second = '';
    phone.linq.onTaken = async () => {
      phone.linq.faults.push(409);
      second = await phone.deliver(START);
    };

    expect(await phone.deliver(START)).toBe('200 intake');
    expect(second).toMatch(/^500/);
    expect(await phone.deliver(START)).toMatch(/^200/);

    expect(phone.linq.bubbles).toEqual([WELCOME]);
    expect(phone.linq.keys).toEqual([expect.any(String), phone.linq.keys[0]]);
    expect(await record(familyId, userId)).toEqual(ONCE);
  });

  it('takes a key of its own per text', async () => {
    const { phone } = await seedStopped();
    await phone.deliver(START);
    await phone.deliver({ id: 'stop-2', body: 'STOP', at: 20 });
    await phone.deliver({ id: 'start-2', body: 'START', at: 30 });

    const [first, , second] = phone.linq.keys;
    expect(phone.linq.bubbles).toEqual([WELCOME, SCRIPTED_STOP_CONFIRMATION, WELCOME]);
    expect(second).toEqual(expect.any(String));
    expect(second).not.toBe(first);
  });

  it('that died at any statement or at the send is finished by the next delivery', async () => {
    const rehearsal = await seedStopped();
    const healthy = new Life();
    expect(await rehearsal.phone.deliver(START, healthy)).toBe('200 intake');
    expect(healthy.steps).toContain('send');
    const claim = healthy.steps.findIndex((step) => step.includes('sms_intake_turn_claims'));
    const send = healthy.steps.indexOf('send');
    expect(claim).toBeGreaterThan(0);
    expect(send).toBeGreaterThan(claim);
    expect(send).toBeLessThan(healthy.steps.length - 1);

    for (let limit = 0; limit < healthy.steps.length; limit++) {
      await db.exec(
        'truncate table families, users, sms_intake_turn_claims, sms_intake_sessions, channel_messages, consent_records, audit_log cascade',
      );
      const { phone, familyId, userId } = await seedStopped();
      const at = `died at ${limit}: ${healthy.steps[limit]}`;

      await phone.deliver(START, new Life(limit));
      expect(await phone.deliver(START), at).toMatch(/^200/);

      expect(phone.linq.bubbles, at).toEqual([WELCOME]);
      expect(await record(familyId, userId), at).toEqual(ONCE);
      expect(phone.enqueued, at).toEqual([]);
    }
  }, 60_000);

  it('that went through is not repeated when Linq delivers it again', async () => {
    const { phone, familyId, userId } = await seedStopped();
    await phone.deliver(START);

    expect(await phone.deliver(START)).toMatch(/^200/);

    expect(phone.linq.keys).toHaveLength(1);
    expect(phone.enqueued).toEqual([]);
    expect(await inboundRows(familyId)).toEqual([]);
    expect(await record(familyId, userId)).toEqual(ONCE);
  });

  it('delivered again while its send is still open is one bubble and one row', async () => {
    const { phone, familyId, userId } = await seedStopped();
    let second = '';
    phone.linq.onTaken = async () => {
      second = await phone.deliver(START);
    };

    expect(await phone.deliver(START)).toMatch(/^200/);

    expect(second).toMatch(/^200/);
    expect(phone.linq.bubbles).toEqual([WELCOME]);
    expect(await record(familyId, userId)).toEqual(ONCE);
  });

  it('delivered twice at once is one bubble and one row', async () => {
    const { phone, familyId, userId } = await seedStopped();

    const answers = await Promise.all([phone.deliver(START), phone.deliver(START)]);

    expect(answers.map((answer) => answer.slice(0, 3))).toEqual(['200', '200']);
    expect(phone.linq.bubbles).toEqual([WELCOME]);
    expect(await record(familyId, userId)).toEqual(ONCE);
  });

  it('whose confirmation was withheld is on record once and says nothing, however often it comes', async () => {
    const { phone, familyId, userId } = await seedStopped();
    phone.reader = { read: async () => ({ intent: 'start', confirmation: '' }) };
    const withheld = { ...START, body: 'start me again, no words' };

    expect(await phone.deliver(withheld)).toBe('200 intake_unsent');
    expect(await phone.deliver(withheld)).toMatch(/^200/);

    expect(phone.linq.keys).toEqual([]);
    expect(await record(familyId, userId)).toEqual({ ...ONCE, outRows: 0, outAudits: 0 });
  });

  it('whose confirmation Linq refuses for good is on record once and is not sent again', async () => {
    const { phone, familyId, userId } = await seedStopped();
    phone.linq.faults.push(400, 400, 400);

    expect(await phone.deliver(START)).toBe('200 keyword_ack_refused');
    const posts = phone.linq.keys.length;
    expect(await phone.deliver(START)).toMatch(/^200/);

    expect(phone.linq.keys).toHaveLength(posts);
    expect(phone.linq.bubbles).toEqual([]);
    expect(await record(familyId, userId)).toEqual({ ...ONCE, outRows: 0, outAudits: 0 });
  });

  it('does not finish the claim of an onboarding turn that died once it had provisioned', async () => {
    const { phone, familyId, userId } = await seedParent('+15555550110');
    const [consent] = await db.database
      .insert(schema.consentRecords)
      .values({
        userId,
        familyId,
        consentType: 'sms_service_messages',
        granted: true,
        consentScope: 'onboarding',
        policyVersion: '2026-11',
        evidence: { verbatimReply: 'hi', interpretation: 'texted first' },
      })
      .returning({ id: schema.consentRecords.id });
    await db.database
      .update(schema.parentChannels)
      .set({ verifiedAt: new Date(T0 + START.at * 60_000), consentRecordId: consent?.id })
      .where(eq(schema.parentChannels.userId, userId));
    const { id: providerMessageId } = START;
    await db.database
      .insert(schema.smsIntakeTurnClaims)
      .values({ providerMessageId, claimedAt: new Date(T0 + START.at * 60_000) });

    await phone.deliver(START);

    expect(phone.linq.keys).toEqual([]);
    const [claim] = await db.database.select().from(schema.smsIntakeTurnClaims);
    expect(claim?.completedAt).toBeNull();
    expect((await record(familyId, userId)).enrolled).toBe(0);
  });

  it('that comes again and again as new texts re-enrols after each stop (control)', async () => {
    const { phone, userId } = await seedStopped();
    await phone.deliver(START);
    await phone.deliver({ id: 'stop-2', body: 'STOP', at: 20 });
    await phone.deliver({ id: 'start-2', body: 'START', at: 30 });

    expect(await liveChannels(userId)).toBe(1);
    const rows = await db.database
      .select({ revokedAt: schema.parentChannels.revokedAt })
      .from(schema.parentChannels)
      .where(eq(schema.parentChannels.userId, userId));
    expect(rows.filter((row) => row.revokedAt !== null)).toHaveLength(2);
    expect(phone.linq.bubbles).toEqual([WELCOME, SCRIPTED_STOP_CONFIRMATION, WELCOME]);
  });
});

describe('a stop sent after a start stands', () => {
  async function stopped(userId: string) {
    expect(await liveChannels(userId)).toBe(0);
    const ledger = await db.database
      .select({ granted: schema.consentRecords.granted, at: schema.consentRecords.grantedAt })
      .from(schema.consentRecords)
      .where(eq(schema.consentRecords.userId, userId))
      .orderBy(schema.consentRecords.grantedAt);
    expect(ledger.at(-1)?.granted).toBe(false);
  }

  it('when the start’s confirmation failed and Linq delivers the start again after it', async () => {
    const { phone, userId } = await seedStopped();
    phone.linq.faults.push(503);
    expect(await phone.deliver(START)).toMatch(/^500/);
    expect(await phone.deliver({ id: 'stop-2', body: 'STOP', at: 20 })).toBe('200 intake');

    expect(await phone.deliver(START)).toMatch(/^200/);

    await stopped(userId);
    expect(phone.linq.bubbles).toEqual([SCRIPTED_STOP_CONFIRMATION]);
    expect(phone.enqueued).toEqual([]);
  });

  async function openOnboarding(parent: { phone: Phone; familyId: string; userId: string }) {
    const session = await createSession(db.database, {
      phoneE164: parent.phone.number,
      state: 'awaiting_watch_reply',
      sourceCode: null,
    });
    const { familyId, userId } = parent;
    await saveSession(db.database, session, { familyId, userId }, new Date(T0));
  }

  it('when it came from a number already stopped, in an onboarding still open', async () => {
    const parent = await seedStopped();
    const { phone, userId } = parent;
    await openOnboarding(parent);
    await phone.deliver(START, new Life(0));
    await phone.deliver({ id: 'stop-2', body: 'STOP', at: 20 });

    expect(await phone.deliver(START)).toMatch(/^200/);

    await stopped(userId);
    expect(phone.linq.bubbles).toEqual([SCRIPTED_STOP_CONFIRMATION]);
  });

  it.each([
    ['a subscribed', () => seedParent('+15555550111')],
    ['a stopped', () => seedStopped()],
  ])('when %s number’s text was read as a stop, and redelivered as a start', async (of, seed) => {
    const { phone, userId } = await seed();
    const text = { id: 'both-1', body: `that is it then, for ${of} number`, at: 10 };
    const say = (intent: 'stop' | 'start') => ({
      read: async () => ({ intent, confirmation: intent === 'stop' ? 'Stopped.' : WELCOME }),
    });
    phone.reader = say('stop');
    phone.linq.faults.push(503);
    expect(await phone.deliver(text)).toMatch(/^500/);
    phone.reader = say('start');
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);

    expect(await phone.deliver(text)).toMatch(/^200/);

    later.mockRestore();
    await stopped(userId);
    expect(phone.linq.bubbles).toEqual([]);
  });

  it('when it was said on another number of the same person', async () => {
    const { phone, familyId, userId } = await seedStopped();
    await phone.deliver(START, new Life(0));
    await holdChannel({ userId, familyId }, '+15555550109', { verified: 15, revoked: 20 });

    expect(await phone.deliver(START)).toBe('200 ignored');

    expect(await liveChannels(userId)).toBe(0);
    expect(phone.linq.bubbles).toEqual([]);
  });

  it('when it was said on another number of the same person, in another household', async () => {
    const { phone, userId } = await seedStopped();
    await phone.deliver(START, new Life(0));
    const { familyId: other } = await seedFamily(db.database);
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId: other, userId, role: 'primary_parent' });
    const second = '+15555550109';
    await holdChannel({ userId, familyId: other }, second, { verified: -90, revoked: -80 });

    expect(await new Phone(second).deliver({ id: 'stop-2', body: 'STOP', at: 20 })).toBe(
      '200 intake',
    );
    expect(await phone.deliver(START)).toBe('200 ignored');

    expect(await liveChannels(userId)).toBe(0);
    expect(phone.linq.bubbles).toEqual([]);
  });

  it('and a stop of another number before the start does not hold it (positive control)', async () => {
    const { phone, familyId, userId } = await seedStopped();
    await holdChannel({ userId, familyId }, '+15555550109', { verified: 1, revoked: 5 });

    expect(await phone.deliver(START)).toBe('200 intake');

    expect(await liveChannels(userId)).toBe(1);
    expect(phone.linq.bubbles).toEqual([WELCOME]);
  });

  it.each([
    ['', async () => {}],
    [', in an onboarding still open', openOnboarding],
  ])(
    'when the start re-enrols the number between the stop’s look at it and its lock%s',
    async (_where, prepare) => {
      const stop = { id: 'stop-2', body: 'STOP', at: 20 };
      const rehearsal = new Life();
      const rehearsed = await seedStopped();
      await prepare(rehearsed);
      await rehearsed.phone.deliver(stop, rehearsal);
      const lock = rehearsal.steps.findIndex((step) => step.includes('pg_advisory_xact_lock'));
      const look = rehearsal.steps.findLastIndex(
        (step, index) => index < lock && step.includes('from "parent_channels"'),
      );
      expect(look).toBeGreaterThan(0);
      await db.exec(
        'truncate table families, users, sms_intake_turn_claims, sms_intake_sessions, channel_messages, consent_records, audit_log cascade',
      );
      const parent = await seedStopped();
      const { phone, familyId, userId } = parent;
      await prepare(parent);
      const life = new Life();
      let start = '';
      life.afterStep = {
        index: look,
        run: async () => {
          start = await phone.deliver(START);
        },
      };

      expect(await phone.deliver(stop, life)).toBe('200 intake');

      expect(start).toBe('200 intake');
      await stopped(userId);
      expect(phone.linq.bubbles).toEqual([WELCOME, SCRIPTED_STOP_CONFIRMATION]);
      expect(await record(familyId, userId)).toEqual({
        ...ONCE,
        live: 0,
        outRows: 2,
        outAudits: 2,
      });
    },
  );

  it('and the start, delivered again once another start re-enrolled the number, says nothing', async () => {
    const { phone, userId } = await seedStopped();
    phone.linq.faults.push(503);
    await phone.deliver(START);
    await phone.deliver({ id: 'stop-2', body: 'STOP', at: 20 });
    await phone.deliver({ id: 'start-2', body: 'START', at: 30 });

    expect(await phone.deliver(START)).toMatch(/^200/);

    expect(await liveChannels(userId)).toBe(1);
    expect(phone.linq.bubbles).toEqual([SCRIPTED_STOP_CONFIRMATION, WELCOME]);
    expect(phone.enqueued).toEqual([]);
  });

  it.each([
    ['a start that re-enrols', START, 'insert into "sms_intake_turn_claims"'],
    [
      'a stop of a stopped number',
      { id: 'stop-2', body: 'STOP', at: 20 },
      'insert into "consent_records"',
    ],
  ])(
    '%s reads the number’s channels under its lock, before it writes',
    async (_what, text, write) => {
      const { phone } = await seedStopped();
      const life = new Life();

      await phone.deliver(text, life);

      const lock = life.steps.findIndex((step) => step.includes('pg_advisory_xact_lock'));
      const written = life.steps.findIndex((step) => step.startsWith(write));
      expect(lock).toBeGreaterThan(0);
      expect(
        life.steps.slice(lock, written).filter((step) => step.includes('from "parent_channels"'))
          .length,
      ).toBeGreaterThanOrEqual(2);
      expect(life.steps.slice(lock, written)).not.toContain('commit');
    },
  );

  it('when the start went through and Linq delivers it again after it', async () => {
    const { phone, userId } = await seedStopped();
    await phone.deliver(START);
    await phone.deliver({ id: 'stop-2', body: 'STOP', at: 20 });

    expect(await phone.deliver(START)).toMatch(/^200/);

    await stopped(userId);
    expect(phone.linq.bubbles).toEqual([WELCOME, SCRIPTED_STOP_CONFIRMATION]);
  });

  it('when the start had reached the database on no delivery, and the number was still stopped', async () => {
    const { phone, userId } = await seedStopped();
    await phone.deliver(START, new Life(0));
    await phone.deliver({ id: 'stop-2', body: 'STOP', at: 20 });

    expect(await phone.deliver(START)).toMatch(/^200/);

    await stopped(userId);
    expect(phone.linq.bubbles).toEqual([SCRIPTED_STOP_CONFIRMATION]);
  });

  it('when the start had reached the database on no delivery, and a later start did', async () => {
    const { phone, userId } = await seedStopped();
    await phone.deliver(START, new Life(0));
    await phone.deliver({ id: 'start-2', body: 'START', at: 11 });
    await phone.deliver({ id: 'stop-2', body: 'STOP', at: 20 });

    expect(await phone.deliver(START)).toMatch(/^200/);

    await stopped(userId);
    expect(phone.linq.bubbles).toEqual([WELCOME, SCRIPTED_STOP_CONFIRMATION]);
  });

  it.each([
    ['and the start never reached the database', 0],
    ['and the start went through', Number.POSITIVE_INFINITY],
  ])('and a start sent after it re-enrols, %s (positive control)', async (_what, limit) => {
    const { phone, userId } = await seedStopped();
    await phone.deliver(START, new Life(limit));
    await phone.deliver({ id: 'stop-2', body: 'STOP', at: 20 });
    phone.linq.bubbles.length = 0;

    expect(await phone.deliver({ id: 'start-2', body: 'START', at: 21 })).toBe('200 intake');

    expect(await liveChannels(userId)).toBe(1);
    expect(phone.linq.bubbles).toEqual([WELCOME]);
  });

  /** The transaction begins before it waits for the other one, so its own time is no order. */
  it('and each consent row is dated when it is written, after the wait for the number', async () => {
    const { phone, userId } = await seedStopped();
    const slow = () => Object.assign(new Life(), { slow: true });
    await phone.deliver({ id: 'stop-2', body: 'STOP', at: 5 }, slow());
    await phone.deliver(START, slow());
    await phone.deliver({ id: 'stop-3', body: 'STOP', at: 20 }, slow());

    const { rows } = await db.client.query<{ granted: boolean; after: boolean }>(
      `select c.granted, c.granted_at > a.occurred_at as after
         from (select *, row_number() over (order by granted_at) as n
                 from consent_records where user_id = $1) c
         join (select *, row_number() over (order by occurred_at) as n from audit_log
                where action_taken in ('channel_sms_enrolled', 'channel_sms_revoked')) a using (n)
        where n > 1 order by n`,
      [userId],
    );
    expect(rows).toEqual([
      { granted: false, after: true },
      { granted: true, after: true },
      { granted: false, after: true },
    ]);
  });

  it('and a stop from the old number of a parent who changed numbers says nothing about the new one', async () => {
    const { familyId, userId } = await seedParent('+15555550107');
    const oldNumber = '+15555550108';
    await holdChannel({ userId, familyId }, oldNumber, { verified: -300, revoked: -200 });

    await new Phone(oldNumber).deliver({ id: 'stop-2', body: 'STOP', at: 20 });

    expect(await liveChannels(userId)).toBe(1);
    expect(await db.database.select().from(schema.consentRecords)).toEqual([]);
  });
});

describe('a start from a number that is not stopped is a text like any other', () => {
  async function answered(phone: Phone, familyId: string, text: Text): Promise<void> {
    expect(await phone.deliver(text)).toBe('200 handed_off');
    expect(phone.linq.keys).toEqual([]);
    expect(await inboundRows(familyId)).toEqual([text.id]);
    expect(phone.enqueued).toEqual([text.id]);
    expect(await phone.deliver(text)).toMatch(/^200/);
    expect(phone.enqueued).toEqual([text.id]);
  }

  it('from a parent who stopped and came back', async () => {
    const { phone, familyId, userId } = await seedStopped();
    await phone.deliver(START);
    phone.linq.keys.length = 0;

    await answered(phone, familyId, { id: 'start-2', body: 'start', at: 30 });

    expect(await record(familyId, userId)).toEqual(ONCE);
  });

  it('from a parent who never stopped (control: main does this too)', async () => {
    const { phone, familyId, userId } = await seedParent('+15555550102');

    await answered(phone, familyId, { id: 'start-2', body: 'start', at: 30 });

    expect(await liveChannels(userId)).toBe(1);
  });

  it('from a parent who verified the same number again on the web', async () => {
    const { phone, familyId, userId } = await seedParent('+15555550103');
    await db.database
      .update(schema.parentChannels)
      .set({ revokedAt: new Date(T0 - 60_000) })
      .where(eq(schema.parentChannels.userId, userId));
    await holdChannel({ userId, familyId }, phone.number, { verified: -1 });

    await answered(phone, familyId, { id: 'start-2', body: 'start', at: 30 });

    expect(await liveChannels(userId)).toBe(1);
  });

  it('from the new holder of a number its old owner let go of', async () => {
    const number = '+15555550104';
    const old = await seedFamily(db.database, 'Old owner');
    await holdChannel({ userId: old.parentUserId, familyId: old.familyId }, number, {
      verified: -100,
      revoked: -50,
    });
    const { phone, familyId, userId } = await seedParent(number);

    await answered(phone, familyId, { id: 'start-2', body: 'start', at: 30 });

    expect(await liveChannels(userId)).toBe(1);
    expect(await liveChannels(old.parentUserId)).toBe(0);
    expect(await inboundRows(old.familyId)).toEqual([]);
  });

  it.each([false, true])(
    'from a number that stopped, when Linq does not say when it was sent (group: %s)',
    async (isGroup) => {
      const { phone, userId } = await seedStopped();
      const ordinary = await phone.deliver({ id: 'text-1', body: 'hi', at: 30, isGroup });

      expect(await phone.deliver({ id: 'start-2', body: 'START', at: null, isGroup })).toBe(
        ordinary,
      );

      expect(await liveChannels(userId)).toBe(0);
      expect(phone.linq.bubbles).toEqual([]);
    },
  );

  it('and from the old number of a parent who changed numbers it writes nothing', async () => {
    const { familyId, userId } = await seedParent('+15555550105');
    const oldNumber = '+15555550106';
    await holdChannel({ userId, familyId }, oldNumber, { verified: -300, revoked: -200 });
    const phone = new Phone(oldNumber);

    expect(await phone.deliver({ id: 'start-2', body: 'START', at: 30 })).toBe('200 ignored');

    expect(phone.linq.keys).toEqual([]);
    expect(await liveChannels(userId)).toBe(1);
    expect(await inboundRows(familyId)).toEqual([]);
    const consents = await db.database.select().from(schema.consentRecords);
    expect(consents).toEqual([]);
  });

  it.each(['true', 'false'])(
    'in the family group (group onboarding v2 %s)',
    async (groupOnboarding) => {
      vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', groupOnboarding);
      const { phone, familyId, userId } = await seedStopped();
      await phone.deliver(START);
      await db.database
        .update(schema.families)
        .set({ linqGroupChatId: phone.chat })
        .where(eq(schema.families.id, familyId));
      phone.linq.keys.length = 0;
      const text = { id: 'start-2', body: 'start', at: 30, isGroup: true };

      expect(await phone.deliver(text)).toBe('200 handed_off');

      expect(phone.linq.keys).toEqual([]);
      expect(phone.enqueued).toEqual([text.id]);
      expect(await record(familyId, userId)).toEqual(ONCE);
    },
  );

  it.each([
    ['true', 1],
    ['false', 0],
  ])('from a caregiver who stopped and came back (join door %s)', async (joinDoor, replies) => {
    vi.stubEnv('JOIN_DOOR_MODEL_COPY_ENABLED', joinDoor);
    const { phone, familyId, userId } = await seedStopped();
    await phone.deliver(START);
    await db.database
      .update(schema.familyMembers)
      .set({ role: 'grandparent' })
      .where(eq(schema.familyMembers.userId, userId));
    phone.linq.keys.length = 0;
    phone.linq.bubbles.length = 0;

    const ordinary = await phone.deliver({ id: 'text-1', body: 'what is on today?', at: 25 });
    const answer = phone.linq.bubbles.splice(0);
    expect(ordinary).toBe('200 intake');
    expect(answer).toHaveLength(replies);
    expect(await phone.deliver({ id: 'start-2', body: 'start', at: 30 })).toBe(ordinary);

    expect(phone.linq.bubbles).toEqual(answer);
    expect(answer).not.toContain(WELCOME);
    const { live, granted, enrolled } = await record(familyId, userId);
    expect({ live, granted, enrolled }).toEqual({ live: 1, granted: 1, enrolled: 1 });
  });
});
