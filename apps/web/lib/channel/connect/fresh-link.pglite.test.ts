import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mintChannelSigninTokens } from '~/lib/auth/channel-signin';
import { GOOGLE_UNVERIFIED_APP_FACT } from '~/lib/channel/connect/text-connect';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { LinqSendError } from '~/lib/channel/linq/transport';
import { createOutboundTransport, sendLinqChatMessage } from '~/lib/channel/outbound-transport';
import type { SaidLineInput } from '~/lib/channel/voice/said-line';
import { scriptedSaidLine } from '~/lib/channel/voice/scripted-said-line.fixture';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { textFreshConnectorLink } from './fresh-link';

/**
 * A failed connect texts a new link for the provider the parent was already
 * opening. Gmail stays Gmail. The body does not tell them a phrase to type.
 */

const NOW = new Date('2026-09-17T15:00:00.000Z');
const PHONE = '+14165550143';
const APP_KEY = Buffer.alloc(32, 7).toString('base64');

describe('textFreshConnectorLink', () => {
  let db: TestDb;
  let familyId: string;
  let parentUserId: string;
  let transport: FakeTransport;

  beforeEach(async () => {
    vi.stubEnv('APP_ENCRYPTION_KEY', APP_KEY);
    db = await createTestDb();
    const seeded = await seedFamily(db.database);
    familyId = seeded.familyId;
    parentUserId = seeded.parentUserId;
    transport = new FakeTransport();
    await db.database.insert(schema.parentChannels).values({
      userId: parentUserId,
      familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(PHONE),
      phoneE164Hash: phoneBlindIndex(PHONE),
      verifiedAt: new Date('2026-09-01T00:00:00.000Z'),
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.close();
  });

  it('writes the fresh link in the stored language after one off-language turn', async () => {
    await db.database
      .update(schema.families)
      .set({ primaryLanguage: 'en' })
      .where(eq(schema.families.id, familyId));
    await db.database
      .update(schema.users)
      .set({ locale: 'zh', proactiveLanguage: 'fr' })
      .where(eq(schema.users.id, parentUserId));
    await db.database.insert(schema.channelMessages).values({
      familyId,
      parentUserId,
      channel: 'sms',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      body: '今天中文',
    });
    const calls: SaidLineInput[] = [];

    const outcome = await textFreshConnectorLink(
      db.database,
      { familyId, parentUserId, provider: 'gmail', now: NOW },
      {
        transport,
        threadMessage: async () => 'conversation-id',
        saidLine: scriptedSaidLine(calls),
      },
    );

    expect(outcome).toBe('sent');
    expect(calls.map((call) => call.language)).toEqual(['fr']);
  });

  it('texts a Gmail link when the Gmail connect failed, and leaves the old token spent', async () => {
    const [oldLink] = await mintChannelSigninTokens(db.database, {
      userId: parentUserId,
      familyId,
      count: 1,
      now: NOW,
    });
    if (!oldLink) throw new Error('expected a token');

    const outcome = await textFreshConnectorLink(
      db.database,
      { familyId, parentUserId, provider: 'gmail', now: NOW },
      {
        transport,
        threadMessage: async () => 'conversation-id',
        saidLine: scriptedSaidLine(),
      },
    );

    expect(outcome).toBe('sent');
    expect(transport.sent).toHaveLength(1);
    const body = transport.sent[0]?.body ?? '';
    expect(body).toContain('to=gmail');
    // The caution reached the line writer as a fact; the writer, not code, words it.
    expect(body).toContain(`googleCaution: ${JSON.stringify(GOOGLE_UNVERIFIED_APP_FACT)}`);
    expect(body).not.toMatch(/connect my calendar/i);
    expect(body).not.toContain('to=gcal');
    const [spent] = await db.database
      .select({ consumedAt: schema.channelSigninTokens.consumedAt })
      .from(schema.channelSigninTokens)
      .where(eq(schema.channelSigninTokens.id, oldLink.tokenId));
    expect(spent?.consumedAt).not.toBeNull();
  });

  it('texts the link into their own 1:1 chat when their last message was in the family group', async () => {
    const GROUP = 'chat-family-group';
    const PERSONAL = 'chat-parent-direct';
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: GROUP })
      .where(eq(schema.families.id, familyId));
    for (const [chatId, at] of [
      [PERSONAL, new Date('2026-09-17T14:00:00.000Z')],
      [GROUP, new Date('2026-09-17T14:30:00.000Z')],
    ] as const) {
      await db.database.insert(schema.channelMessages).values({
        familyId,
        parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        providerMessageId: `in-${chatId}`,
        providerChatId: chatId,
        status: 'delivered',
        body: 'hi',
        inGroup: chatId === GROUP,
        sentAt: at,
        createdAt: at,
      });
    }
    const imessage: Array<{ chatId: string; body: string }> = [];

    const outcome = await textFreshConnectorLink(
      db.database,
      { familyId, parentUserId, provider: 'gcal', now: NOW },
      {
        transport,
        imessage: async (input) => {
          imessage.push(input);
          return { providerMessageId: 'out-1' };
        },
        threadMessage: async () => 'conversation-id',
        saidLine: scriptedSaidLine(),
      },
    );

    expect(outcome).toBe('sent');
    expect(imessage.map((send) => send.chatId)).toEqual([PERSONAL]);
    expect(imessage[0]?.body).toContain('to=gcal');
    expect(transport.sent).toEqual([]);
  });

  it('a co-parent who has only talked in the group is not texted into a chat Hale only sent to', async () => {
    const GROUP = 'chat-family-group';
    const OPENED = 'chat-hale-opened';
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: GROUP })
      .where(eq(schema.families.id, familyId));
    await db.database.insert(schema.channelMessages).values([
      {
        familyId,
        parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        providerMessageId: 'in-group',
        providerChatId: GROUP,
        status: 'delivered',
        body: "I'm his dad",
        inGroup: true,
        sentAt: new Date('2026-09-17T14:00:00.000Z'),
        createdAt: new Date('2026-09-17T14:00:00.000Z'),
      },
      {
        familyId,
        parentUserId,
        channel: 'imessage',
        direction: 'out',
        category: 'reply',
        templateKey: 'linq:connect_link_1to1',
        providerMessageId: 'out-opened',
        providerChatId: OPENED,
        status: 'sent',
        sentAt: new Date('2026-09-17T14:01:00.000Z'),
        createdAt: new Date('2026-09-17T14:01:00.000Z'),
      },
    ]);
    const imessage: Array<{ chatId: string; body: string }> = [];

    const outcome = await textFreshConnectorLink(
      db.database,
      { familyId, parentUserId, provider: 'gcal', now: NOW },
      {
        transport,
        imessage: async (input) => {
          imessage.push(input);
          return { providerMessageId: 'out-1' };
        },
        threadMessage: async () => 'conversation-id',
        saidLine: scriptedSaidLine(),
      },
    );

    expect(outcome).toBe('no_chat');
    expect(imessage).toEqual([]);
    expect(transport.sent).toEqual([]);
  });

  // VIL-721. Every onboarding text is the model's: one it cannot write is not sent, and
  // a human hears about it.
  it('sends nothing and pages #ops when the model cannot write the one-link text', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', 'https://hooks.slack.com/services/test');
    const posted: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        posted.push(String(init?.body ?? ''));
        return new Response('ok', { status: 200 });
      }),
    );

    const outcome = await textFreshConnectorLink(
      db.database,
      { familyId, parentUserId, provider: 'google', now: NOW },
      {
        transport,
        threadMessage: async () => 'conversation-id',
        saidLine: { write: async () => null },
      },
    );

    expect(outcome).toBe('mint_failed');
    expect(transport.sent).toEqual([]);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain('site connector_link_unwritten.');
    expect(posted[0]).toContain('reason write_failed.');
    expect(posted[0]).not.toContain(familyId);
    vi.unstubAllGlobals();
  });

  it('sends a one-link text the model did write, once, and pages nobody', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', 'https://hooks.slack.com/services/test');
    const posted: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        posted.push(String(init?.body ?? ''));
        return new Response('ok', { status: 200 });
      }),
    );

    const outcome = await textFreshConnectorLink(
      db.database,
      { familyId, parentUserId, provider: 'google', now: NOW },
      {
        transport,
        threadMessage: async () => 'conversation-id',
        saidLine: scriptedSaidLine(),
      },
    );

    expect(outcome).toBe('sent');
    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]?.body).toContain('to=google');
    expect(posted).toEqual([]);
    vi.unstubAllGlobals();
  });

  it('names link_omitted when a new chat would only take the words, never sent', async () => {
    const refusing = {
      sent: [] as string[],
      async send(input: { to: string; body: string }) {
        if (/https?:\/\//.test(input.body)) {
          throw new LinqSendError('link_on_new_chat', 400, true);
        }
        refusing.sent.push(input.body);
        return { providerMessageId: 'plain-1' };
      },
    };

    const outcome = await textFreshConnectorLink(
      db.database,
      { familyId, parentUserId, provider: 'gcal', now: NOW },
      {
        transport: refusing as unknown as FakeTransport,
        threadMessage: async () => 'conversation-id',
        saidLine: scriptedSaidLine(),
      },
    );

    expect(outcome).toBe('link_omitted');
    expect(refusing.sent).toHaveLength(1);
    expect(refusing.sent[0]).not.toMatch(/https?:\/\//);
  });
});

describe('a per-provider fresh link on the send receipt', () => {
  const CHAT = '8f392755-6865-4b18-880a-227f9d8b458f';
  let db: TestDb;
  let familyId: string;
  let parentUserId: string;

  beforeEach(async () => {
    vi.stubEnv('APP_ENCRYPTION_KEY', APP_KEY);
    vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', 'true');
    vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
    vi.stubEnv('LINQ_FROM_E164', '+14165550100');
    vi.stubEnv('VERCEL_ENV', 'development');
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', '');
    db = await createTestDb();
    const seeded = await seedFamily(db.database);
    familyId = seeded.familyId;
    parentUserId = seeded.parentUserId;
    await db.database.insert(schema.parentChannels).values({
      userId: parentUserId,
      familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(PHONE),
      phoneE164Hash: phoneBlindIndex(PHONE),
      verifiedAt: new Date('2026-09-01T00:00:00.000Z'),
    });
    await db.database.insert(schema.channelMessages).values({
      familyId,
      parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      providerMessageId: 'in-1',
      providerChatId: CHAT,
      status: 'delivered',
      body: 'hi',
      inGroup: false,
      sentAt: NOW,
      createdAt: NOW,
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await db.close();
  });

  /** Linq over a stubbed fetch. `answers` are used in order, and the last one repeats. */
  function linq(...answers: Array<'ok' | 'dies' | number>) {
    const keys: string[] = [];
    const bodies: string[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        message: { idempotency_key: string; parts: Array<{ value: string }> };
      };
      const answer = answers[Math.min(keys.length, answers.length - 1)];
      keys.push(body.message.idempotency_key);
      bodies.push(body.message.parts[0]?.value ?? '');
      if (answer === 'dies') return new Promise<Response>(() => {});
      if (typeof answer === 'number') {
        return Response.json({ error: { code: answer } }, { status: answer });
      }
      return Response.json({ message: { id: `accepted-${keys.length}` } }, { status: 200 });
    }) as unknown as typeof fetch;
    const text = (provider: 'gcal' | 'gmail' | 'both') =>
      textFreshConnectorLink(
        db.database,
        { familyId, parentUserId, provider, now: NOW },
        {
          transport: createOutboundTransport({ fetch: fetchImpl }),
          imessage: ({ chatId, body, sendKey }) =>
            sendLinqChatMessage({ chatId, text: body, sendKey, fetch: fetchImpl }),
          threadMessage: async () => 'conversation-id',
          saidLine: scriptedSaidLine(),
        },
      );
    return { keys, bodies, text };
  }

  async function links() {
    return db.database
      .select({
        status: schema.channelMessages.status,
        errorCode: schema.channelMessages.errorCode,
        sentAt: schema.channelMessages.sentAt,
        providerMessageId: schema.channelMessages.providerMessageId,
      })
      .from(schema.channelMessages)
      .where(
        and(
          eq(schema.channelMessages.direction, 'out'),
          eq(schema.channelMessages.templateKey, 'connector:fresh_link'),
        ),
      )
      .orderBy(schema.channelMessages.createdAt);
  }

  for (const provider of ['gcal', 'gmail', 'both'] as const) {
    it(`a process that dies mid-send leaves nothing sent, and the next ask sends once (${provider})`, async () => {
      const dying = linq('dies');
      void dying.text(provider);
      await vi.waitFor(() => expect(dying.keys).toHaveLength(1));
      expect(await links()).toEqual([
        { status: 'failed', errorCode: 'send_in_flight', sentAt: null, providerMessageId: null },
      ]);

      const next = linq('ok');
      await expect(next.text(provider)).resolves.toBe('sent');
      expect(next.keys).toHaveLength(1);
      expect((await links()).filter((row) => row.providerMessageId !== null)).toEqual([
        { status: 'sent', errorCode: null, sentAt: NOW, providerMessageId: 'accepted-1' },
      ]);
    });
  }

  for (const status of [503, 409]) {
    it(`an unclear answer (${status}) is one post, no second text, and a page`, async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const wire = linq(status, 'ok');
      await expect(wire.text('gcal')).resolves.toBe('send_failed');
      expect(wire.keys).toHaveLength(1);
      expect(await links()).toEqual([
        {
          status: 'failed',
          errorCode: `unconfirmed:${status}`,
          sentAt: null,
          providerMessageId: null,
        },
      ]);
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ page: 'google_connect_text_unsent', failure: 'unconfirmed' }),
        expect.any(String),
      );
    });
  }

  it('a parent who stopped while it was written gets no text', async () => {
    const wire = linq('ok');
    const outcome = await textFreshConnectorLink(
      db.database,
      { familyId, parentUserId, provider: 'gcal', now: NOW },
      {
        transport: new FakeTransport(),
        imessage: async () => {
          throw new Error('must not send');
        },
        threadMessage: async () => 'conversation-id',
        saidLine: {
          write: async (input) => {
            const written = await scriptedSaidLine().write(input);
            if (input.purpose.includes('link')) {
              await db.database
                .update(schema.families)
                .set({ scheduledDeletionAt: NOW })
                .where(eq(schema.families.id, familyId));
            }
            return written;
          },
        },
      },
    );
    expect(outcome).toBe('gated');
    expect(wire.keys).toEqual([]);
    expect(await links()).toMatchObject([{ status: 'failed', errorCode: 'erasure_scheduled' }]);
  });

  it('control: an ordinary fresh link records sent on accept, with its audit row', async () => {
    const wire = linq('ok');
    await expect(wire.text('gmail')).resolves.toBe('sent');
    expect(wire.keys).toHaveLength(1);
    expect(wire.bodies[0]).toContain('to=gmail');
    expect(await links()).toEqual([
      { status: 'sent', errorCode: null, sentAt: NOW, providerMessageId: 'accepted-1' },
    ]);
    const audits = await db.database
      .select({ audience: schema.auditLog.audience })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'sms_reply_sent'));
    expect(audits).toEqual([{ audience: parentUserId }]);
  });

  it('with the flag off a fresh link is as it was: claimed as sent', async () => {
    vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', '');
    const dying = linq('dies');
    void dying.text('gcal');
    await vi.waitFor(() => expect(dying.keys).toHaveLength(1));
    expect(await links()).toMatchObject([{ status: 'sent', providerMessageId: null }]);
  });
});
