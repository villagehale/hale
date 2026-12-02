import { randomUUID } from 'node:crypto';
import { type Database, schema } from '@hale/db';
import { and, asc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChannelMessageReceivedJob } from '~/lib/channel/inbound-route';
import { resolveNoteConversation } from '~/lib/coach/conversation';
import { channelSmsNoteKey } from '~/lib/coach/note-key';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { calendarOffersIdle } from '~/lib/integrations/calendar-offer-read';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { createInboundBurst } from './burst';
import type { ReplySent, ReplyTransport } from './reply-route';
import { type ChannelRouterDeps, routeChannelMessage } from './route';
import { darkSideTurn } from './side-turn.fixture';
import { channelRouterDeps } from './wiring';

/**
 * A process can end between any two statements of a turn: a deploy, a timeout, memory, an
 * unhandled rejection somewhere else in it (VIL-821). The queue hands the job to another
 * one. Whatever was already written, that one must answer the parent, once, with their
 * words in the thread once. Each turn here runs the production wiring and dies at one of
 * its writes: from there on none of its statements and none of its sends goes through.
 */
const REPLY = 'Swim is Thursday at 4.';
const READS = /^(select|with)\b/i;

let db: TestDb;

beforeAll(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('LINQ_MESSAGE_EDIT_ENABLED', 'true');
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
  vi.unstubAllEnvs();
});

/** A process that lives through `statements` statements and no further. */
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

  alive(): void {
    if (this.ended) throw new Error('the process has ended');
  }
}

/** Linq: a message sent again under a key it has seen is the message it has. */
class Linq {
  readonly sent: string[] = [];
  private readonly byKey = new Map<string, ReplySent>();

  from(life: Life): ReplyTransport {
    return {
      send: async ({ route, body, sendKey }) => {
        life.alive();
        const seen = sendKey ? this.byKey.get(sendKey) : undefined;
        if (seen) return seen;
        this.sent.push(body);
        const accepted = { providerMessageId: `out-${randomUUID()}`, channel: route.channel };
        if (sendKey) this.byKey.set(sendKey, accepted);
        return accepted;
      },
    };
  }
}

/** The production router on this process's database. The models are the only stand-ins. */
function routerOn(life: Life, linq: Linq): ChannelRouterDeps {
  const { database } = life;
  return {
    ...channelRouterDeps(database),
    transport: linq.from(life),
    coach: {
      respond: async () => ({
        reply: REPLY,
        planOffer: null,
        activityPromise: null,
        spotWatch: null,
      }),
    },
    offDomain: { consider: async () => ({ status: 'in_domain', fallback: null }) },
    replyResolver: { read: async () => ({ status: 'unresolved', reason: 'no_target' }) },
    calendarOffers: calendarOffersIdle,
    burst: createInboundBurst(database, {
      enabled: () => true,
      reader: {
        read: async ({ messages }) => ({ status: 'read', groups: [messages.map((m) => m.ref)] }),
      },
      now: () => new Date(),
      sleep: async () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
    }),
    sideTurn: darkSideTurn(),
    apology: { compose: async () => ({ status: 'composed', reply: 'sorry' }) },
    limiter: new FakeRateLimiter(() => Date.now()),
    log: { info: () => {}, warn: () => {}, error: () => {} },
  };
}

let parents = 0;

/** A verified parent, and the job of the first of the texts that just arrived from them. */
async function textsFrom(bodies: readonly string[]) {
  parents += 1;
  const phone = `+1416555${String(parents).padStart(4, '0')}`;
  const { familyId, parentUserId } = await seedFamily(db.database, `Parent ${parents}`);
  await db.database.insert(schema.parentChannels).values({
    familyId,
    userId: parentUserId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(),
  });
  const arrived = Date.now() - 6_000;
  const jobs: ChannelMessageReceivedJob[] = [];
  for (const [index, body] of bodies.entries()) {
    const at = new Date(arrived + index * 700);
    const providerMessageId = `in-${randomUUID()}`;
    const [row] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId,
        parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        providerMessageId,
        providerChatId: `chat-${parents}`,
        status: 'delivered',
        body,
        inGroup: false,
        createdAt: at,
      })
      .returning({ id: schema.channelMessages.id });
    if (!row) throw new Error('no inbound row');
    jobs.push({
      family_id: familyId,
      parent_user_id: parentUserId,
      channel_message_id: row.id,
      provider_message_id: providerMessageId,
      received_at: at.toISOString(),
      in_group: false,
    });
  }
  return jobs[0] as ChannelMessageReceivedJob;
}

async function run(life: Life, linq: Linq, job: ChannelMessageReceivedJob): Promise<string> {
  try {
    return (await routeChannelMessage(routerOn(life, linq), job)).status;
  } catch (err) {
    return `ended: ${err instanceof Error ? err.message : 'unknown'}`;
  }
}

async function answeredRows(job: ChannelMessageReceivedJob): Promise<number> {
  const rows = await db.database
    .select({ id: schema.auditLog.id })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.actionTaken, 'sms_turn_answered'),
        eq(schema.auditLog.targetId, job.channel_message_id),
      ),
    );
  return rows.length;
}

async function thread(job: ChannelMessageReceivedJob): Promise<string[]> {
  const conversationId = await resolveNoteConversation(
    job.family_id,
    channelSmsNoteKey(job.parent_user_id),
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

describe('a turn whose process ends at any of its writes is answered by the next one', () => {
  it.each([
    ['one text', ['is swim on thursday?']],
    ['two texts read as one', ['is swim on thursday?', 'at 4?']],
  ])('%s', { timeout: 120_000 }, async (_name, bodies) => {
    const whole = new Life();
    const linq = new Linq();
    expect(await run(whole, linq, await textsFrom(bodies))).toBe('agent_replied');
    expect(linq.sent).toEqual([REPLY]);
    const writes = whole.statements.flatMap((text, at) => (READS.test(text) ? [] : [at]));
    expect(writes.length).toBeGreaterThan(5);

    const wrong: unknown[] = [];
    for (const at of writes) {
      const job = await textsFrom(bodies);
      const phone = new Linq();
      const first = await run(new Life(at), phone, job);
      const unclaimed = phone.sent.length === 1 && (await answeredRows(job)) === 0;
      const second = await run(new Life(), phone, job);

      const result = {
        diedAt: whole.statements[at]?.replace(/\s+/g, ' ').slice(0, 80),
        first,
        second: second === 'already_answered' ? 'agent_replied' : second,
        replies: phone.sent.length,
        answeredRows: await answeredRows(job),
        thread: await thread(job),
      };
      // VIL-898: the reply's key is the inbound's, so the next process's send is the
      // one Linq already took. A gap with no ledger row (`unclaimed`) is still one text.
      void unclaimed;
      const replies = 1;
      const right = { second: 'agent_replied', replies, answeredRows: 1, thread: bodies };
      if (JSON.stringify({ ...result, ...right }) !== JSON.stringify(result)) wrong.push(result);
    }
    expect(wrong).toEqual([]);
  });
});
