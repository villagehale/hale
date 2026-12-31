import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LINQ_MALFORMED_CHAT_PAGE,
  LinqSendError,
  addLinqParticipant,
  createLinqChat,
  createLinqPhoneTransport,
  createLinqTextTransport,
  editLinqMessage,
  leaveLinqChat,
  listLinqChatsPage,
  listLinqParticipantHandles,
  localityFromLocationPayload,
  markLinqChatRead,
  reactToLinqMessage,
  readLinqChatPage,
  readListedDirectChatId,
  removeLinqParticipant,
  requestLinqLocation,
  retrieveLinqLocation,
  sendLinqChatMessage,
  sendLinqEffect,
  sendLinqExperience,
  sendLinqParts,
  sendLinqPoll,
  setupLinqContactCard,
  shareLinqContactCard,
  startLinqTyping,
  stopLinqTyping,
  updateLinqGroupChat,
} from './transport';

const CHAT = '8f392755-6865-4b18-880a-227f9d8b458f';
const API_KEY = 'linq_test_key_not_a_secret';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('sendLinqChatMessage', () => {
  it('names a missing API key and does not call the network', async () => {
    vi.stubEnv('LINQ_API_KEY', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(sendLinqChatMessage({ chatId: CHAT, text: 'hi' })).rejects.toMatchObject({
      code: 'not_configured',
      permanent: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts a text part into the existing chat and reads message.id', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ chat_id: CHAT, message: { id: 'msg-out-1' } }, { status: 201 }),
    );

    const sent = await sendLinqChatMessage({
      chatId: CHAT,
      text: 'Thursday works',
      fetch: fetchMock,
    });

    expect(sent).toEqual({ providerMessageId: 'msg-out-1' });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    if (!init) throw new Error('expected a fetch init');
    expect(url).toBe(`https://api.linqapp.com/api/partner/v3/chats/${CHAT}/messages`);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${API_KEY}`);
    expect(JSON.parse(String(init.body))).toEqual({
      message: {
        idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
        parts: [{ type: 'text', value: 'Thursday works' }],
      },
    });
  });

  it('classifies a 4xx as permanent and a 5xx as retryable, without echoing the body', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const refused = vi.fn(async () =>
      Response.json(
        { error: { status: 404, code: 2001, message: 'chat gone: Thursday works' } },
        { status: 404 },
      ),
    );
    await expect(
      sendLinqChatMessage({ chatId: CHAT, text: 'Thursday works', fetch: refused }),
    ).rejects.toMatchObject({ code: '2001', httpStatus: 404, permanent: true });

    const down = vi.fn(async () => Response.json({ error: { code: 3006 } }, { status: 500 }));
    const error = await sendLinqChatMessage({
      chatId: CHAT,
      text: 'Thursday works',
      fetch: down,
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(LinqSendError);
    expect(error).toMatchObject({ code: '3006', permanent: false });
    expect((error as Error).message).not.toContain('Thursday');
  });

  it('threads the bubble under the inbound message', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = jsonFetch(201, { message: { id: 'msg-out-2' } });

    const sent = await sendLinqChatMessage({
      chatId: CHAT,
      text: 'Thursday works',
      replyTo: { messageId: 'msg-in-1' },
      fetch: fetchMock,
    });

    expect(sent).toEqual({ providerMessageId: 'msg-out-2' });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      message: {
        idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
        parts: [{ type: 'text', value: 'Thursday works' }],
        reply_to: { message_id: 'msg-in-1' },
      },
    });
  });

  it('sends the answer plain when Linq refuses the thread target', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bodies: unknown[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        return Response.json(
          { error: { status: 400, code: 4001, message: 'reply_to: Thursday works' } },
          { status: 400 },
        );
      }
      return Response.json({ message: { id: 'msg-plain' } }, { status: 201 });
    });

    const sent = await sendLinqChatMessage({
      chatId: CHAT,
      text: 'Thursday works',
      replyTo: { messageId: 'msg-in-1' },
      fetch: fetchMock,
    });

    expect(sent).toEqual({ providerMessageId: 'msg-plain' });
    expect(bodies).toEqual([
      {
        message: {
          idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
          parts: [{ type: 'text', value: 'Thursday works' }],
          reply_to: { message_id: 'msg-in-1' },
        },
      },
      {
        message: {
          idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
          parts: [{ type: 'text', value: 'Thursday works' }],
        },
      },
    ]);
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls[0])).not.toContain('Thursday');
    expect(JSON.stringify(warn.mock.calls[0])).not.toContain(CHAT);
    warn.mockRestore();
  });

  it('puts one mention on the text part', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = jsonFetch(201, { message: { id: 'msg-out-mention' } });

    const sent = await sendLinqChatMessage({
      chatId: CHAT,
      text: 'Swim is at 4.',
      mention: '+14155551234',
      fetch: fetchMock,
    });

    expect(sent).toEqual({ providerMessageId: 'msg-out-mention' });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      message: {
        idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
        parts: [{ type: 'text', value: 'Swim is at 4.', mention: '+14155551234' }],
      },
    });
  });

  it('sends the answer without a mention when Linq refuses the handle', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bodies: unknown[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        return Response.json({ error: { status: 400, code: 2023 } }, { status: 400 });
      }
      return Response.json({ message: { id: 'msg-plain' } }, { status: 201 });
    });

    const sent = await sendLinqChatMessage({
      chatId: CHAT,
      text: 'Swim is at 4.',
      mention: '+14155551234',
      fetch: fetchMock,
    });

    expect(sent).toEqual({ providerMessageId: 'msg-plain' });
    expect(bodies).toEqual([
      {
        message: {
          idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
          parts: [{ type: 'text', value: 'Swim is at 4.', mention: '+14155551234' }],
        },
      },
      {
        message: {
          idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
          parts: [{ type: 'text', value: 'Swim is at 4.' }],
        },
      },
    ]);
    expect(JSON.stringify(warn.mock.calls[0])).not.toContain('+14155551234');
    expect(JSON.stringify(warn.mock.calls[0])).not.toContain(CHAT);
    warn.mockRestore();
  });

  it('keeps a valid mention when only the thread target is refused', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bodies: Array<{ message: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        return Response.json({ error: { status: 400, code: 4001 } }, { status: 400 });
      }
      return Response.json({ message: { id: 'msg-unthreaded' } }, { status: 201 });
    });

    const sent = await sendLinqChatMessage({
      chatId: CHAT,
      text: 'Swim is at 4.',
      replyTo: { messageId: 'msg-in-1' },
      mention: '+14155551234',
      fetch: fetchMock,
    });

    expect(sent).toEqual({ providerMessageId: 'msg-unthreaded' });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.message.reply_to).toBeUndefined();
    expect(bodies[1]?.message.parts).toEqual([
      { type: 'text', value: 'Swim is at 4.', mention: '+14155551234' },
    ]);
    warn.mockRestore();
  });

  it('does not drop a retryable refusal just because a thread target was set', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const down = vi.fn(async () => Response.json({ error: { code: 3006 } }, { status: 500 }));
    await expect(
      sendLinqChatMessage({
        chatId: CHAT,
        text: 'Thursday works',
        replyTo: { messageId: 'msg-in-1' },
        fetch: down,
      }),
    ).rejects.toMatchObject({ code: '3006', permanent: false });
    expect(down).toHaveBeenCalledOnce();
  });
});

describe('createLinqTextTransport', () => {
  it('attaches the mention the resolver named', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = jsonFetch(201, { message: { id: 'msg-ack' } });
    const transport = createLinqTextTransport({
      chatId: CHAT,
      mentionFor: async () => '+14155551234',
      fetch: fetchMock,
    });

    await transport.send({ to: '+12025559876', body: 'Swim is at 4.' });

    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      message: {
        idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
        parts: [{ type: 'text', value: 'Swim is at 4.', mention: '+14155551234' }],
      },
    });
  });

  it('threads the within-turn reply under the inbound message', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = jsonFetch(201, { message: { id: 'msg-ack' } });
    const transport = createLinqTextTransport({
      chatId: CHAT,
      replyToMessageId: 'msg-in-9',
      fetch: fetchMock,
    });

    const sent = await transport.send({ to: '+12025559876', body: 'Done' });

    expect(sent).toEqual({
      providerMessageId: 'msg-ack',
      transport: 'imessage',
      chatId: CHAT,
    });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      message: {
        idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
        parts: [{ type: 'text', value: 'Done' }],
        reply_to: { message_id: 'msg-in-9' },
      },
    });
  });

  it('sends a plain bubble when the turn has no reply target', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = jsonFetch(201, { message: { id: 'msg-ack' } });
    const transport = createLinqTextTransport({ chatId: CHAT, fetch: fetchMock });
    await transport.send({ to: '+12025559876', body: 'Hey, it is Hale.' });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      message: {
        idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
        parts: [{ type: 'text', value: 'Hey, it is Hale.' }],
      },
    });
  });

  it('refuses media by name and a turn that arrived without a chat id', async () => {
    const transport = createLinqTextTransport({ chatId: CHAT });
    await expect(
      transport.send({
        to: '+12025559876',
        body: 'card',
        mediaUrls: ['https://example.com/a.vcf'],
      }),
    ).rejects.toMatchObject({ code: 'media_unsupported', permanent: true });

    const unbound = createLinqTextTransport({ chatId: null });
    await expect(unbound.send({ to: '+12025559876', body: 'hi' })).rejects.toMatchObject({
      code: 'missing_chat_id',
    });
  });
});

function jsonFetch(status: number, body: unknown) {
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json(body, { status }),
  );
}

describe('listLinqParticipantHandles', () => {
  it('reads every member but Hale from the documented GET /chats/{id} shape', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = jsonFetch(200, {
      id: CHAT,
      is_group: true,
      handles: [
        { id: 'h-0', handle: '+14165550100', is_me: true, service: 'iMessage' },
        { id: 'h-1', handle: '+14165550101', is_me: false, service: 'iMessage' },
        { id: 'h-2', handle: '+14165550102', is_me: false, service: 'iMessage' },
      ],
    });
    expect(await listLinqParticipantHandles({ chatId: CHAT, fetch: fetchMock })).toEqual({
      status: 'ok',
      handles: ['+14165550101', '+14165550102'],
      isGroup: true,
      joinedAt: new Map([
        ['+14165550101', null],
        ['+14165550102', null],
      ]),
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://api.linqapp.com/api/partner/v3/chats/${CHAT}`,
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('GET');
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBeUndefined();
  });

  it('says when the chat is not a group, and when the payload does not say', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const oneToOne = jsonFetch(200, {
      id: CHAT,
      is_group: false,
      handles: [
        { handle: '+14165550100', is_me: true },
        { handle: '+14165550101', is_me: false },
      ],
    });
    expect(await listLinqParticipantHandles({ chatId: CHAT, fetch: oneToOne })).toEqual({
      status: 'ok',
      handles: ['+14165550101'],
      isGroup: false,
      joinedAt: new Map([['+14165550101', null]]),
    });
    const unsaid = jsonFetch(200, { id: CHAT, handles: [{ handle: '+14165550101' }] });
    expect(await listLinqParticipantHandles({ chatId: CHAT, fetch: unsaid })).toEqual({
      status: 'ok',
      handles: ['+14165550101'],
      isGroup: null,
      joinedAt: new Map([['+14165550101', null]]),
    });
  });

  it('names a refusal with its Linq code and does not throw', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const refused = jsonFetch(404, { error: { code: 2001, message: 'missing chat' } });
    expect(await listLinqParticipantHandles({ chatId: CHAT, fetch: refused })).toEqual({
      status: 'refused',
      code: '2001',
      httpStatus: 404,
      permanent: true,
    });
  });

  it('names a missing API key and does not call the network', async () => {
    vi.stubEnv('LINQ_API_KEY', '');
    const fetchMock = vi.fn();
    expect(await listLinqParticipantHandles({ chatId: CHAT, fetch: fetchMock })).toEqual({
      status: 'not_configured',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('names a network failure as unreachable', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await listLinqParticipantHandles({ chatId: CHAT, fetch: down })).toEqual({
      status: 'unreachable',
      reason: 'network',
    });
  });
});

describe('markLinqChatRead', () => {
  it('posts the chat read endpoint and names a missing key', async () => {
    vi.stubEnv('LINQ_API_KEY', '');
    const fetchMock = vi.fn();
    expect(await markLinqChatRead({ chatId: CHAT, fetch: fetchMock })).toEqual({
      status: 'not_configured',
    });
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const calls: Array<{ url: string; method: string; body: string | undefined }> = [];
    const fetchOk = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? '',
        body: init?.body === undefined ? undefined : String(init.body),
      });
      return new Response(null, { status: 204 });
    });
    expect(await markLinqChatRead({ chatId: CHAT, fetch: fetchOk })).toEqual({
      status: 'accepted',
    });
    expect(calls).toEqual([
      {
        url: `https://api.linqapp.com/api/partner/v3/chats/${CHAT}/read`,
        method: 'POST',
        body: undefined,
      },
    ]);
  });

  it('names a refusal and does not throw', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const refused = jsonFetch(404, { error: { code: 2001, message: 'missing chat' } });
    expect(await markLinqChatRead({ chatId: CHAT, fetch: refused })).toEqual({
      status: 'refused',
      code: '2001',
      httpStatus: 404,
      permanent: true,
    });
  });
});

describe('Linq human-feel helpers', () => {
  it('starts and stops typing without a body, and names a missing key', async () => {
    vi.stubEnv('LINQ_API_KEY', '');
    const fetchMock = vi.fn();
    expect(await startLinqTyping({ chatId: CHAT, fetch: fetchMock })).toEqual({
      status: 'not_configured',
    });
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const calls: Array<{ url: string; method: string; body: string | undefined }> = [];
    const fetchOk = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? '',
        body: init?.body === undefined ? undefined : String(init.body),
      });
      return new Response(null, { status: 204 });
    });
    expect(await startLinqTyping({ chatId: CHAT, fetch: fetchOk })).toEqual({ status: 'accepted' });
    expect(await stopLinqTyping({ chatId: CHAT, fetch: fetchOk })).toEqual({ status: 'accepted' });
    expect(calls).toEqual([
      {
        url: `https://api.linqapp.com/api/partner/v3/chats/${CHAT}/typing`,
        method: 'POST',
        body: undefined,
      },
      {
        url: `https://api.linqapp.com/api/partner/v3/chats/${CHAT}/typing`,
        method: 'DELETE',
        body: undefined,
      },
    ]);
  });

  it('sends a media part, a sole link preview, and a reply-to target', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = jsonFetch(201, { message: { id: 'msg-media' } });
    await sendLinqParts({
      chatId: CHAT,
      parts: [{ type: 'media', url: 'https://example.com/photo.jpg' }],
      replyTo: { messageId: 'msg-in-1', partIndex: 0 },
      fetch: fetchMock,
    });
    const init = fetchMock.mock.calls[0]?.[1];
    expect(JSON.parse(String(init?.body))).toEqual({
      message: {
        idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
        parts: [{ type: 'media', url: 'https://example.com/photo.jpg' }],
        reply_to: { message_id: 'msg-in-1', part_index: 0 },
      },
    });

    const link = jsonFetch(201, { message: { id: 'msg-link' } });
    await sendLinqParts({
      chatId: CHAT,
      parts: [{ type: 'link', value: 'https://example.com/camp' }],
      fetch: link,
    });
    expect(JSON.parse(String(link.mock.calls[0]?.[1]?.body))).toEqual({
      message: {
        idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
        parts: [{ type: 'link', value: 'https://example.com/camp' }],
      },
    });

    await expect(
      sendLinqParts({
        chatId: CHAT,
        parts: [
          { type: 'text', value: 'see' },
          { type: 'link', value: 'https://example.com/camp' },
        ],
        fetch: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: 'link_not_alone', permanent: true });
  });

  it('VIL-474: sends text decorations on the wire and plain text without them', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const value = 'Swim moved to 4:30 at the Y';
    const start = value.indexOf('4:30');
    const fetchMock = jsonFetch(201, { message: { id: 'msg-bold' } });
    await sendLinqChatMessage({
      chatId: CHAT,
      text: value,
      decorations: [
        { range: [start, start + 4], style: 'bold' },
        { range: [0, 4], animation: 'big' },
      ],
      fetch: fetchMock,
    });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      message: {
        idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
        parts: [
          {
            type: 'text',
            value,
            text_decorations: [
              { range: [start, start + 4], style: 'bold' },
              { range: [0, 4], animation: 'big' },
            ],
          },
        ],
      },
    });

    const plain = jsonFetch(201, { message: { id: 'msg-plain' } });
    await sendLinqChatMessage({
      chatId: CHAT,
      text: value,
      decorations: [],
      fetch: plain,
    });
    expect(JSON.parse(String(plain.mock.calls[0]?.[1]?.body))).toEqual({
      message: {
        idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
        parts: [{ type: 'text', value }],
      },
    });
  });

  it('VIL-474: the text transport carries the writer’s decorations through', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = jsonFetch(201, { message: { id: 'msg-t' } });
    const transport = createLinqTextTransport({
      chatId: CHAT,
      fetch: fetchMock,
    });
    await transport.send({
      to: '+15550000000',
      body: 'Pickup at 3',
      decorations: [{ range: [10, 11], style: 'bold' }],
    });
    const sent = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(sent.message.parts[0].text_decorations).toEqual([{ range: [10, 11], style: 'bold' }]);
  });

  it('VIL-474: refuses a bad decoration before Linq sees it', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const bad: unknown[] = [
      [{ range: [0, 99], style: 'bold' }],
      [{ range: [2, 2], style: 'bold' }],
      [{ range: [0, 2], style: 'bold', animation: 'big' }],
      [{ range: [0, 2] }],
      [{ range: [0, 2], style: 'sparkle' }],
      [
        { range: [0, 3], animation: 'shake' },
        { range: [2, 4], style: 'bold' },
      ],
    ];
    for (const decorations of bad) {
      const fetchMock = vi.fn();
      await expect(
        sendLinqParts({
          chatId: CHAT,
          parts: [{ type: 'text', value: 'hello', decorations } as never],
          fetch: fetchMock,
        }),
      ).rejects.toMatchObject({ code: 'invalid_decoration', permanent: true });
      expect(fetchMock).not.toHaveBeenCalled();
    }
    // Styles may stack on the same characters.
    const ok = jsonFetch(201, { message: { id: 'msg-stack' } });
    await sendLinqParts({
      chatId: CHAT,
      parts: [
        {
          type: 'text',
          value: 'hello',
          decorations: [
            { range: [0, 5], style: 'bold' },
            { range: [0, 5], style: 'italic' },
          ],
        },
      ],
      fetch: ok,
    });
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it('VIL-479: patches one text part and refuses an empty edit before Linq sees it', async () => {
    vi.stubEnv('LINQ_API_KEY', '');
    const offline = vi.fn();
    await expect(
      editLinqMessage({
        messageId: 'msg-out-1',
        text: 'Swim is at 5.',
        partIndex: 0,
        fetch: offline,
      }),
    ).rejects.toMatchObject({ code: 'not_configured', permanent: true });
    expect(offline).not.toHaveBeenCalled();

    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const refused = vi.fn();
    await expect(
      editLinqMessage({ messageId: 'msg-out-1', text: '', partIndex: 0, fetch: refused }),
    ).rejects.toMatchObject({ code: 'invalid_edit', permanent: true });
    await expect(
      editLinqMessage({
        messageId: 'msg-out-1',
        text: 'x'.repeat(10_001),
        partIndex: 0,
        fetch: refused,
      }),
    ).rejects.toMatchObject({ code: 'invalid_edit', permanent: true });
    await expect(
      editLinqMessage({ messageId: '', text: 'Swim is at 5.', fetch: refused }),
    ).rejects.toMatchObject({ code: 'invalid_edit', permanent: true });
    await expect(
      editLinqMessage({
        messageId: 'msg-out-1',
        text: 'Swim is at 5.',
        partIndex: -1,
        fetch: refused,
      }),
    ).rejects.toMatchObject({ code: 'invalid_edit', permanent: true });
    expect(refused).not.toHaveBeenCalled();

    const fetchMock = jsonFetch(200, { id: 'msg-out-1' });
    const edited = await editLinqMessage({
      messageId: 'msg-out-1',
      text: 'Swim is at 5.',
      partIndex: 0,
      fetch: fetchMock,
    });
    expect(edited).toEqual({ providerMessageId: 'msg-out-1' });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.linqapp.com/api/partner/v3/messages/msg-out-1');
    expect(init?.method).toBe('PATCH');
    expect(JSON.parse(String(init?.body))).toEqual({ text: 'Swim is at 5.', part_index: 0 });

    const nested = jsonFetch(200, { message: { id: 'msg-out-2' } });
    const fromNested = await editLinqMessage({
      messageId: 'msg-out-2',
      text: 'Swim is at 5.',
      fetch: nested,
    });
    expect(fromNested.providerMessageId).toBe('msg-out-2');
    expect(JSON.parse(String(nested.mock.calls[0]?.[1]?.body))).toEqual({
      text: 'Swim is at 5.',
      part_index: 0,
    });

    const denied = jsonFetch(400, { error: { code: 2019 } });
    await expect(
      editLinqMessage({ messageId: 'msg-out-1', text: 'Swim is at 5.', fetch: denied }),
    ).rejects.toMatchObject({ code: '2019', httpStatus: 400, permanent: true });
  });

  it('adds a tapback and refuses a custom reaction with no emoji', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = jsonFetch(202, { status: 'accepted' });
    await reactToLinqMessage({
      messageId: 'msg-in-1',
      operation: 'add',
      type: 'love',
      fetch: fetchMock,
    });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.linqapp.com/api/partner/v3/messages/msg-in-1/reactions');
    expect(JSON.parse(String(init?.body))).toEqual({ operation: 'add', type: 'love' });

    await expect(
      reactToLinqMessage({
        messageId: 'msg-in-1',
        operation: 'add',
        type: 'custom',
        fetch: vi.fn(),
      }),
    ).rejects.toBeInstanceOf(LinqSendError);
  });

  it('shares a contact card only when called, and posts no body', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 200 }),
    );
    await shareLinqContactCard({ chatId: CHAT, fetch: fetchMock });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`https://api.linqapp.com/api/partner/v3/chats/${CHAT}/share_contact_card`);
    expect(init?.method).toBe('POST');
    expect(init?.body).toBeUndefined();
  });

  it('treats a 2xx share body with success false as a no-op', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = vi.fn(async () => Response.json({ success: false, error: { code: 2012 } }));
    await expect(shareLinqContactCard({ chatId: CHAT, fetch: fetchMock })).rejects.toMatchObject({
      code: '2012',
    });
  });

  it('does not treat a setup body without is_active as a live card', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = vi.fn(async () => Response.json({}, { status: 201 }));
    const setup = await setupLinqContactCard({
      phoneNumber: '+15555550100',
      firstName: 'Hale',
      imageUrl: 'https://app.villagehale.com/email-logo.png',
      fetch: fetchMock,
    });
    expect(setup).toMatchObject({ status: 'refused', code: 'card_inactive' });
  });
});

describe('Linq group, card, poll, and effect helpers', () => {
  it('creates a group chat without a link in the first text', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      Response.json(
        { chat: { id: 'group-chat-1', message: { id: 'msg-created' } } },
        { status: 201 },
      ),
    );
    const created = await createLinqChat({
      from: '+15555550100',
      to: ['+14165550101', '+14165550102'],
      text: "This thread is your kids' year — both of you, and me.",
      fetch: fetchMock,
    });
    expect(created).toEqual({ chatId: 'group-chat-1', providerMessageId: 'msg-created' });
    const init = fetchMock.mock.calls[0]?.[1];
    expect(JSON.parse(String(init?.body))).toEqual({
      from: '+15555550100',
      to: ['+14165550101', '+14165550102'],
      message: {
        parts: [{ type: 'text', value: "This thread is your kids' year — both of you, and me." }],
      },
    });
    await expect(
      createLinqChat({
        from: '+15555550100',
        to: ['+14165550101'],
        text: 'see https://app.villagehale.com',
        fetch: fetchMock,
      }),
    ).rejects.toMatchObject({ code: 'invalid_parts' });
  });

  it('adds and removes a participant', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({}, { status: 200 }),
    );
    await addLinqParticipant({ chatId: CHAT, handle: '+14165550102', fetch: fetchMock });
    await removeLinqParticipant({ chatId: CHAT, handle: '+14165550102', fetch: fetchMock });
    const add = fetchMock.mock.calls[0];
    const remove = fetchMock.mock.calls[1];
    expect(add?.[0]).toBe(`https://api.linqapp.com/api/partner/v3/chats/${CHAT}/participants`);
    expect(add?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(add?.[1]?.body))).toEqual({ handle: '+14165550102' });
    expect(remove?.[1]?.method).toBe('DELETE');
    expect(JSON.parse(String(remove?.[1]?.body))).toEqual({ handle: '+14165550102' });
  });

  it('leaves a group with POST /chats/{id}/leave and no body', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ status: 'accepted' }, { status: 200 }),
    );
    expect(await leaveLinqChat({ chatId: CHAT, fetch: fetchMock })).toEqual({ status: 'accepted' });
    const call = fetchMock.mock.calls[0];
    expect(call?.[0]).toBe(`https://api.linqapp.com/api/partner/v3/chats/${CHAT}/leave`);
    expect(call?.[1]?.method).toBe('POST');
  });

  it('names the Hale card and patches when Linq says one is already active', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
      if (String(url).includes('/contact_card?')) {
        return Response.json({ is_active: true }, { status: 200 });
      }
      return Response.json({ error: { status: 409, code: 2014 } }, { status: 409 });
    });
    const setup = await setupLinqContactCard({
      phoneNumber: '+15555550100',
      firstName: 'Hale',
      imageUrl: 'https://app.villagehale.com/email-logo.png',
      fetch: fetchMock,
    });
    expect(setup).toEqual({ status: 'accepted' });
    const created = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(created).toEqual({
      first_name: 'Hale',
      phone_number: '+15555550100',
      image_url: 'https://app.villagehale.com/email-logo.png',
    });
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('PATCH');
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      first_name: 'Hale',
      image_url: 'https://app.villagehale.com/email-logo.png',
    });
  });

  it('patches on HTTP 409 even when the body code is not 2014', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
      if (String(url).includes('/contact_card?')) {
        return Response.json({ is_active: true, phone_number: '+15555550100' }, { status: 200 });
      }
      return Response.json({ error: { status: 409, code: 2013 } }, { status: 409 });
    });
    const setup = await setupLinqContactCard({
      phoneNumber: '+15555550100',
      firstName: 'Hale',
      imageUrl: 'https://app.villagehale.com/email-logo.png',
      fetch: fetchMock,
    });
    expect(setup).toEqual({ status: 'accepted' });
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('PATCH');
  });

  it('calls create again when setup returns 2022', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    let posts = 0;
    const fetchMock = vi.fn(async () => {
      posts += 1;
      if (posts === 1) return Response.json({ error: { code: 2022 } }, { status: 500 });
      return Response.json({ is_active: true, phone_number: '+15555550100' }, { status: 201 });
    });
    const setup = await setupLinqContactCard({
      phoneNumber: '+15555550100',
      firstName: 'Hale',
      imageUrl: 'https://app.villagehale.com/email-logo.png',
      fetch: fetchMock,
    });
    expect(setup).toEqual({ status: 'accepted' });
    expect(posts).toBe(2);
  });

  it('sends a poll and a screen effect', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { poll?: unknown; message?: unknown };
      if (body.poll) {
        return Response.json(
          {
            message_id: 'poll-1',
            poll: {
              options: [
                { option_id: 'o1', text: 'Soccer' },
                { option_id: 'o2', text: 'Swim' },
              ],
            },
          },
          { status: 202 },
        );
      }
      return Response.json({ message: { id: 'effect-1' } }, { status: 201 });
    });
    const poll = await sendLinqPoll({
      chatId: CHAT,
      options: ['Soccer', 'Swim'],
      idempotencyKey: 'poll:fam:1',
      fetch: fetchMock,
    });
    expect(poll.messageId).toBe('poll-1');
    expect(poll.options).toEqual([
      { optionId: 'o1', text: 'Soccer' },
      { optionId: 'o2', text: 'Swim' },
    ]);
    const effect = await sendLinqEffect({
      chatId: CHAT,
      text: 'nice',
      effect: { type: 'screen', name: 'confetti' },
      fetch: fetchMock,
    });
    expect(effect.providerMessageId).toBe('effect-1');
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      message: {
        idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
        parts: [{ type: 'text', value: 'nice' }],
        effect: { type: 'screen', name: 'confetti' },
      },
    });
    const named = await updateLinqGroupChat({
      chatId: CHAT,
      displayName: "Kids' year",
      iconUrl: 'https://app.villagehale.com/email-logo.png',
      fetch: fetchMock,
    });
    expect(named.status).toBe('accepted');
  });
});

describe('Linq location request', () => {
  it('posts the native location-request card and does not send a message part', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ success: true }, { status: 200 }),
    );
    const result = await requestLinqLocation({ chatId: CHAT, fetch: fetchMock });
    expect(result).toEqual({ status: 'accepted' });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`https://api.linqapp.com/api/partner/v3/chats/${CHAT}/location/request`);
    expect(init?.method).toBe('POST');
    expect(init?.body).toBeUndefined();
  });

  it('names a group refusal and a missing key', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const refused = vi.fn(async () =>
      Response.json({ error: { status: 409, code: 2016, message: 'group' } }, { status: 409 }),
    );
    await expect(requestLinqLocation({ chatId: CHAT, fetch: refused })).resolves.toMatchObject({
      status: 'refused',
      code: '2016',
    });
    vi.stubEnv('LINQ_API_KEY', '');
    const fetchMock = vi.fn();
    await expect(requestLinqLocation({ chatId: CHAT, fetch: fetchMock })).resolves.toMatchObject({
      status: 'not_configured',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns the city and drops the street', () => {
    expect(
      localityFromLocationPayload({
        data: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: { type: 'Point', coordinates: [-79.38, 43.65] },
              properties: {
                address: '1 King Street West',
                locality: ' Toronto ',
              },
            },
          ],
        },
      }),
    ).toBe('Toronto');
    expect(
      localityFromLocationPayload({
        features: [{ properties: { address: '1 King Street West' } }],
      }),
    ).toBeNull();
  });

  it('reads locality from the retrieve call and does not return coordinates', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({
        data: {
          features: [
            {
              geometry: { type: 'Point', coordinates: [-79.38, 43.65] },
              properties: { address: '1 King Street West', locality: 'Toronto' },
            },
          ],
        },
      }),
    );
    const read = await retrieveLinqLocation({ chatId: CHAT, fetch: fetchMock });
    expect(read).toEqual({ status: 'locality', locality: 'Toronto' });
    expect(JSON.stringify(read)).not.toContain('King');
    expect(JSON.stringify(read)).not.toContain('-79');
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('GET');
  });
});

const FROM = '+16462352164';
const TO = '+14165550100';

describe('createLinqPhoneTransport', () => {
  it("names a new-chat send to Linq only when the caller owns the send's key", async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    vi.stubEnv('LINQ_FROM_E164', FROM);
    const posted: Array<{ message: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)));
      return Response.json(
        { chat: { id: 'chat-now', message: { id: 'msg-new-chat' } } },
        { status: 201 },
      );
    });
    const transport = createLinqPhoneTransport({ fetch: fetchMock });

    await transport.send({ to: TO, body: 'First wording', sendKey: 'duty:one' });
    await transport.send({ to: TO, body: 'Second wording', sendKey: 'duty:one' });
    await transport.send({ to: TO, body: 'Another send', sendKey: 'duty:two' });
    await transport.send({ to: TO, body: 'No key' });

    const keys = posted.map((body) => body.message.idempotency_key);
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toMatch(/^[0-9a-f]{64}$/);
    expect(keys[2]).not.toBe(keys[0]);
    expect(posted[3]?.message).not.toHaveProperty('idempotency_key');
  });

  /**
   * A later answer to an ask goes into the chat the ask was made in, threaded under the
   * message given — but only while that chat is still this parent's 1:1 on this line, read
   * the way a link send finds its chat (GET /chats by Hale's line and the parent's number).
   * A chat that moved, none at all, or a lookup that failed, sends as any other text does:
   * unthreaded, to `to`.
   */
  describe("replyIn: a later answer, in the ask's thread", () => {
    function linq(stored: string | null, posted: unknown[] = []) {
      return vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const href = String(url);
        if (href.includes('/chats?')) {
          return Response.json({ chats: stored ? [{ id: stored, is_group: false }] : [] });
        }
        posted.push({ href, body: JSON.parse(String(init?.body)) });
        if (href.endsWith('/v3/chats')) {
          return Response.json(
            { chat: { id: 'chat-now', message: { id: 'msg-new-chat' } } },
            { status: 201 },
          );
        }
        return Response.json({ message: { id: 'msg-threaded' } }, { status: 201 });
      });
    }

    it("posts into that chat with reply_to after checking it is still this parent's 1:1 on this line", async () => {
      vi.stubEnv('LINQ_API_KEY', API_KEY);
      vi.stubEnv('LINQ_FROM_E164', FROM);
      const posted: unknown[] = [];
      const fetchMock = linq('c1', posted);
      const transport = createLinqPhoneTransport({ fetch: fetchMock });

      const sent = await transport.send({
        to: TO,
        body: 'Tiny Gym runs Sundays 9:30. https://example.test/gym',
        replyIn: { chatId: 'c1', messageId: 'm1' },
      });

      expect(sent).toEqual({
        providerMessageId: 'msg-threaded',
        transport: 'imessage',
        chatId: 'c1',
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const lookup = String(fetchMock.mock.calls[0]?.[0]);
      expect(lookup).toContain('/chats?');
      expect(lookup).toContain(encodeURIComponent(FROM));
      expect(lookup).toContain(encodeURIComponent(TO));
      expect(posted).toEqual([
        {
          href: 'https://api.linqapp.com/api/partner/v3/chats/c1/messages',
          body: {
            message: {
              idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
              parts: [
                { type: 'text', value: 'Tiny Gym runs Sundays 9:30. https://example.test/gym' },
              ],
              reply_to: { message_id: 'm1' },
            },
          },
        },
      ]);
    });

    it("never replies in a chat that is no longer this parent's 1:1 on this line, and says so", async () => {
      vi.stubEnv('LINQ_API_KEY', API_KEY);
      vi.stubEnv('LINQ_FROM_E164', FROM);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const posted: Array<{ href: string; body: unknown }> = [];
      const transport = createLinqPhoneTransport({ fetch: linq('c2', posted) });

      const sent = await transport.send({
        to: TO,
        body: 'Tiny Gym runs Sundays 9:30.',
        replyIn: { chatId: 'c1', messageId: 'm1' },
      });

      expect(sent).toEqual({
        providerMessageId: 'msg-new-chat',
        transport: 'imessage',
        chatId: 'chat-now',
      });
      expect(posted).toEqual([
        {
          href: 'https://api.linqapp.com/api/partner/v3/chats',
          body: {
            from: FROM,
            to: [TO],
            message: { parts: [{ type: 'text', value: 'Tiny Gym runs Sundays 9:30.' }] },
          },
        },
      ]);
      expect(JSON.stringify(posted)).not.toContain('reply_to');
      expect(warn).toHaveBeenCalledWith({ reason: 'chat_moved' }, expect.any(String));
    });

    it.each([
      ['throws', 'network', () => Promise.reject(new TypeError('fetch failed'))],
      [
        'is refused',
        '503',
        () =>
          Promise.resolve(
            Response.json({ error: { status: 503, code: 503, message: 'down' } }, { status: 503 }),
          ),
      ],
    ])(
      'a 1:1 lookup that %s still delivers the answer, once, unthreaded, and names why',
      async (_, code, lookup) => {
        vi.stubEnv('LINQ_API_KEY', API_KEY);
        vi.stubEnv('LINQ_FROM_E164', FROM);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const posted: Array<{ href: string; body: unknown }> = [];
        const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
          const href = String(url);
          if (href.includes('/chats?')) return lookup();
          posted.push({ href, body: JSON.parse(String(init?.body)) });
          return Response.json(
            { chat: { id: 'chat-now', message: { id: 'msg-new-chat' } } },
            { status: 201 },
          );
        });
        const transport = createLinqPhoneTransport({ fetch: fetchMock });

        const sent = await transport.send({
          to: TO,
          body: 'Tiny Gym runs Sundays 9:30.',
          replyIn: { chatId: 'c1', messageId: 'm1' },
        });

        expect(sent).toEqual({
          providerMessageId: 'msg-new-chat',
          transport: 'imessage',
          chatId: 'chat-now',
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(posted).toEqual([
          {
            href: 'https://api.linqapp.com/api/partner/v3/chats',
            body: {
              from: FROM,
              to: [TO],
              message: { parts: [{ type: 'text', value: 'Tiny Gym runs Sundays 9:30.' }] },
            },
          },
        ]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith({ reason: 'lookup_failed', code }, expect.any(String));
      },
    );

    it('a parent with no 1:1 on this line gets a link answer refused as any link send is', async () => {
      vi.stubEnv('LINQ_API_KEY', API_KEY);
      vi.stubEnv('LINQ_FROM_E164', FROM);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const posted: unknown[] = [];
      const transport = createLinqPhoneTransport({ fetch: linq(null, posted) });

      await expect(
        transport.send({
          to: TO,
          body: 'Tiny Gym runs Sundays 9:30. https://example.test/gym',
          replyIn: { chatId: 'c1', messageId: 'm1' },
        }),
      ).rejects.toMatchObject({ code: 'link_on_new_chat', permanent: true });
      expect(posted).toEqual([]);
      expect(warn).toHaveBeenCalledWith({ reason: 'no_direct_chat' }, expect.any(String));
    });

    it('a thread target Linq refuses is resent plain, in the SAME chat', async () => {
      vi.stubEnv('LINQ_API_KEY', API_KEY);
      vi.stubEnv('LINQ_FROM_E164', FROM);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const urls: string[] = [];
      const bodies: unknown[] = [];
      const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).includes('/chats?')) {
          return Response.json({ chats: [{ id: 'c1', is_group: false }] });
        }
        urls.push(String(url));
        bodies.push(JSON.parse(String(init?.body)));
        if (bodies.length === 1) {
          return Response.json(
            { error: { status: 400, code: 4001, message: 'reply_to: unknown message' } },
            { status: 400 },
          );
        }
        return Response.json({ message: { id: 'msg-plain' } }, { status: 201 });
      });
      const transport = createLinqPhoneTransport({ fetch: fetchMock });

      const sent = await transport.send({
        to: TO,
        body: 'Tiny Gym runs Sundays 9:30.',
        replyIn: { chatId: 'c1', messageId: 'm1' },
      });

      expect(sent).toEqual({ providerMessageId: 'msg-plain', transport: 'imessage', chatId: 'c1' });
      expect(urls).toEqual([
        'https://api.linqapp.com/api/partner/v3/chats/c1/messages',
        'https://api.linqapp.com/api/partner/v3/chats/c1/messages',
      ]);
      expect(bodies[1]).toEqual({
        message: {
          idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
          parts: [{ type: 'text', value: 'Tiny Gym runs Sundays 9:30.' }],
        },
      });
    });

    it('refuses media on a threaded answer rather than dropping it', async () => {
      vi.stubEnv('LINQ_API_KEY', API_KEY);
      vi.stubEnv('LINQ_FROM_E164', FROM);
      const fetchMock = vi.fn();
      const transport = createLinqPhoneTransport({ fetch: fetchMock });

      await expect(
        transport.send({
          to: TO,
          body: 'card',
          mediaUrls: ['https://example.test/card.vcf'],
          replyIn: { chatId: 'c1', messageId: 'm1' },
        }),
      ).rejects.toMatchObject({ code: 'invalid_parts', permanent: true });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('names a missing Hale line and does not call the network', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    vi.stubEnv('LINQ_FROM_E164', '');
    const fetchMock = vi.fn();
    const transport = createLinqPhoneTransport({ fetch: fetchMock });

    await expect(transport.send({ to: TO, body: 'Thursday works' })).rejects.toMatchObject({
      code: 'not_configured',
      permanent: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts plain text to POST /chats and leaves the service chain to Linq', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    vi.stubEnv('LINQ_FROM_E164', FROM);
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ chat: { id: CHAT, message: { id: 'msg-phone-1' } } }, { status: 201 }),
    );
    const transport = createLinqPhoneTransport({ fetch: fetchMock });

    const sent = await transport.send({ to: TO, body: 'Thursday works' });

    expect(sent).toEqual({
      providerMessageId: 'msg-phone-1',
      transport: 'imessage',
      chatId: CHAT,
    });
    const init = fetchMock.mock.calls[0]?.[1];
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.linqapp.com/api/partner/v3/chats');
    expect(JSON.parse(String(init?.body))).toEqual({
      from: FROM,
      to: [TO],
      message: { parts: [{ type: 'text', value: 'Thursday works' }] },
    });
  });

  it('refuses an empty media list instead of dropping the attachment', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    vi.stubEnv('LINQ_FROM_E164', FROM);
    const fetchMock = vi.fn();
    const transport = createLinqPhoneTransport({ fetch: fetchMock });

    await expect(transport.send({ to: TO, body: 'card', mediaUrls: [] })).rejects.toMatchObject({
      code: 'invalid_parts',
      permanent: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a link into an existing 1:1 and refuses one that would open a new chat', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    vi.stubEnv('LINQ_FROM_E164', FROM);
    const body = 'the week is here https://app.villagehale.com/week';
    const listed = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
      if (String(url).includes('/chats?')) {
        return Response.json({
          chats: [
            { id: 'group-1', is_group: true },
            { id: CHAT, is_group: false },
          ],
        });
      }
      return Response.json({ message: { id: 'msg-link' } }, { status: 202 });
    });
    const transport = createLinqPhoneTransport({ fetch: listed });

    const sent = await transport.send({ to: TO, body });

    expect(sent).toEqual({
      providerMessageId: 'msg-link',
      transport: 'imessage',
      chatId: CHAT,
    });
    expect(String(listed.mock.calls[0]?.[0])).toContain('/chats?');
    expect(String(listed.mock.calls[0]?.[0])).toContain(encodeURIComponent(FROM));
    expect(String(listed.mock.calls[0]?.[0])).toContain(encodeURIComponent(TO));
    expect(listed.mock.calls[1]?.[0]).toBe(
      `https://api.linqapp.com/api/partner/v3/chats/${CHAT}/messages`,
    );
    expect(JSON.parse(String(listed.mock.calls[1]?.[1]?.body))).toEqual({
      message: {
        idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
        parts: [{ type: 'text', value: body }],
      },
    });

    const empty = vi.fn(async () => Response.json({ chats: [] }));
    await expect(
      createLinqPhoneTransport({ fetch: empty }).send({ to: TO, body }),
    ).rejects.toMatchObject({ code: 'link_on_new_chat', permanent: true });
    expect(empty).toHaveBeenCalledOnce();
  });

  it('lit, a URL joined to its sentence goes out as its own phone send', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    vi.stubEnv('LINQ_FROM_E164', FROM);
    vi.stubEnv('URL_OWN_BUBBLE_ENABLED', 'true');
    const posted: string[] = [];
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      if (href.includes('/chats?')) {
        return Response.json({ chats: [{ id: CHAT, is_group: false }] });
      }
      if (href.endsWith('/chats') && init?.method === 'POST') {
        const payload = JSON.parse(String(init.body)) as { message?: { parts?: Array<{ value?: string }> } };
        posted.push(payload.message?.parts?.[0]?.value ?? '');
        return Response.json(
          { chat: { id: CHAT, message: { id: `msg-${posted.length}` } } },
          { status: 202 },
        );
      }
      const payload = JSON.parse(String(init?.body)) as { message?: { parts?: Array<{ value?: string }> } };
      posted.push(payload.message?.parts?.[0]?.value ?? '');
      return Response.json({ message: { id: `msg-${posted.length}` } }, { status: 202 });
    });
    const sent = await createLinqPhoneTransport({ fetch: fetchMock }).send({
      to: TO,
      body: 'See https://example.com/x\nReply STOP to opt out.',
      sendKey: 'turn-1',
    });
    expect(sent.providerMessageId).toBe('msg-1');
    expect(posted).toEqual(['See', 'https://example.com/x', 'Reply STOP to opt out.']);
  });

  it('attaches media on an existing 1:1 and names a new chat that cannot take it', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    vi.stubEnv('LINQ_FROM_E164', FROM);
    const media = 'https://www.villagehale.com/hale.vcf';
    const listed = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
      if (String(url).includes('/chats?')) return Response.json({ chats: [{ id: CHAT }] });
      return Response.json({ message: { id: 'msg-card' } }, { status: 202 });
    });

    const sent = await createLinqPhoneTransport({ fetch: listed }).send({
      to: TO,
      body: 'save this',
      mediaUrls: [media],
    });

    expect(sent.providerMessageId).toBe('msg-card');
    expect(JSON.parse(String(listed.mock.calls[1]?.[1]?.body))).toEqual({
      message: {
        idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/),
        parts: [
          { type: 'text', value: 'save this' },
          { type: 'media', url: media },
        ],
      },
    });

    const empty = vi.fn(async () => Response.json({ chats: [] }));
    await expect(
      createLinqPhoneTransport({ fetch: empty }).send({
        to: TO,
        body: 'save this',
        mediaUrls: [media],
      }),
    ).rejects.toMatchObject({ code: 'media_on_new_chat', permanent: true });
  });

  it('reads a direct chat id and skips groups', () => {
    expect(
      readListedDirectChatId({
        chats: [
          { id: 'group-1', is_group: true },
          { id: '', is_group: false },
          { id: CHAT, is_group: false },
        ],
      }),
    ).toBe(CHAT);
    expect(readListedDirectChatId({ chats: [] })).toBeNull();
    expect(readListedDirectChatId(null)).toBeNull();
  });
});

describe('listLinqChatsPage', () => {
  const PAGE = {
    chats: [
      {
        id: CHAT,
        is_group: false,
        service: 'iMessage',
        display_name: 'Avery Example',
        handles: [{ handle: '+447700900123', is_me: false }],
      },
      { id: 'chat-b', is_group: true, service: 'RCS', handles: [] },
      { id: 'chat-c', is_group: false, service: 'carrier-pigeon' },
    ],
    next_cursor: 'c2',
  };

  it('reads one page with GET /chats, a Bearer key, no body, and no line filter', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = jsonFetch(200, PAGE);

    const page = await listLinqChatsPage({ limit: 100, cursor: 'c1', fetch: fetchMock });

    expect(page).toEqual({
      chats: [
        { id: CHAT, isGroup: false, service: 'iMessage' },
        { id: 'chat-b', isGroup: true, service: 'RCS' },
        { id: 'chat-c', isGroup: false, service: 'other' },
      ],
      nextCursor: 'c2',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    if (!init) throw new Error('expected a fetch init');
    expect(url).toBe('https://api.linqapp.com/api/partner/v3/chats?limit=100&cursor=c1');
    const params = new URL(String(url)).searchParams;
    expect(params.has('from')).toBe(false);
    expect(params.has('to')).toBe(false);
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${API_KEY}`);
    expect(init.body).toBeUndefined();
  });

  it('leaves the cursor off the first page', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = jsonFetch(200, { chats: [], next_cursor: null });

    await expect(listLinqChatsPage({ limit: 100, fetch: fetchMock })).resolves.toEqual({
      chats: [],
      nextCursor: null,
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.linqapp.com/api/partner/v3/chats?limit=100',
    );
  });

  it('names a missing key without calling the network', async () => {
    vi.stubEnv('LINQ_API_KEY', '');
    const fetchMock = jsonFetch(200, PAGE);

    await expect(listLinqChatsPage({ limit: 100, fetch: fetchMock })).rejects.toMatchObject({
      code: 'not_configured',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws a refusal with its code and a malformed 2xx as its own code', async () => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    await expect(
      listLinqChatsPage({ limit: 100, fetch: jsonFetch(403, { error: { code: 1003 } }) }),
    ).rejects.toMatchObject({ code: '1003', httpStatus: 403, permanent: true });
    await expect(
      listLinqChatsPage({ limit: 100, fetch: jsonFetch(200, { chats: 'nope' }) }),
    ).rejects.toMatchObject({ code: LINQ_MALFORMED_CHAT_PAGE, httpStatus: 200 });
  });
});

describe('readLinqChatPage', () => {
  it('keeps id, group flag and service only, dropping handles and names', () => {
    const page = readLinqChatPage({
      chats: [
        {
          id: CHAT,
          is_group: true,
          service: 'SMS',
          display_name: 'Avery Example',
          handles: [{ handle: '+447700900123' }],
        },
      ],
      next_cursor: '',
    });

    expect(page).toEqual({
      chats: [{ id: CHAT, isGroup: true, service: 'SMS' }],
      nextCursor: null,
    });
    expect(JSON.stringify(page)).not.toContain('7700900123');
    expect(JSON.stringify(page)).not.toContain('Avery');
  });

  it('is null when chats is not an array or a chat has no id', () => {
    expect(readLinqChatPage({ chats: { id: CHAT } })).toBeNull();
    expect(readLinqChatPage(null)).toBeNull();
    expect(readLinqChatPage({ chats: [{ is_group: false }] })).toBeNull();
  });
});

/**
 * VIL-683 · THE SEND SEAM. Every text that reaches a parent is a Linq text part, an edit or
 * a poll option, and each passes here. A garbled one is a permanent, named refusal before
 * any fetch, so every caller's existing refusal handling records it and nothing goes out.
 */
describe('a garbled text never reaches a parent', () => {
  const GARBLED = 'Natation prรฉscolaire sam. 9h00';
  const sent = () =>
    vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ chat_id: CHAT, message: { id: 'msg-out-1' } }, { status: 201 }),
    );

  it.each([
    [
      'a chat message',
      (f: typeof fetch) => sendLinqChatMessage({ chatId: CHAT, text: GARBLED, fetch: f }),
    ],
    [
      'message parts',
      (f: typeof fetch) =>
        sendLinqParts({ chatId: CHAT, parts: [{ type: 'text', value: GARBLED }], fetch: f }),
    ],
    [
      'an effect',
      (f: typeof fetch) =>
        sendLinqEffect({
          chatId: CHAT,
          text: GARBLED,
          effect: { type: 'bubble', name: 'gentle' },
          fetch: f,
        }),
    ],
    [
      'a new chat',
      (f: typeof fetch) => createLinqChat({ from: FROM, to: [TO], text: GARBLED, fetch: f }),
    ],
    [
      'an edit',
      (f: typeof fetch) => editLinqMessage({ messageId: 'msg-out-1', text: GARBLED, fetch: f }),
    ],
    [
      'a poll option',
      (f: typeof fetch) => sendLinqPoll({ chatId: CHAT, options: ['Saturday', GARBLED], fetch: f }),
    ],
    [
      'a reply turn',
      (f: typeof fetch) =>
        createLinqTextTransport({ chatId: CHAT, fetch: f }).send({ to: '', body: GARBLED }),
    ],
    [
      'an experience card title',
      (f: typeof fetch) =>
        sendLinqExperience({
          chatId: CHAT,
          experience: {
            name: 'link',
            action: 'open',
            params: { url: 'https://example.test/plan', title: GARBLED },
          },
          fetch: f,
        }),
    ],
    [
      'a replacement character',
      (f: typeof fetch) => sendLinqChatMessage({ chatId: CHAT, text: 'Swim Sat�rday', fetch: f }),
    ],
  ])('refuses %s, permanently and by name, before any fetch', async (_name, send) => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = sent();
    const error = await send(fetchMock as unknown as typeof fetch).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(LinqSendError);
    expect(error).toMatchObject({ code: 'garbled_text', permanent: true });
    expect(fetchMock).not.toHaveBeenCalled();
    // Logged by name, never with the words.
    expect(JSON.stringify(warn.mock.calls)).toContain('garbled_text');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('Natation');
    warn.mockRestore();
  });

  it.each([
    ['French', 'Natation préscolaire samedi à 9 h, « c’est noté ».'],
    ['Chinese', '周六上午九点的游泳课已经报名成功。'],
    ['Arabic', 'درس السباحة يوم السبت الساعة 9، تم التسجيل.'],
    ['emoji', 'See you Saturday 🏊‍♀️👨‍👩‍👧 🇨🇦'],
    ['CJK punctuation', '「周六」上午九点，好的！（确认）'],
  ])('sends honest %s text (positive control)', async (_name, text) => {
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = sent();
    await expect(sendLinqChatMessage({ chatId: CHAT, text, fetch: fetchMock })).resolves.toEqual({
      providerMessageId: 'msg-out-1',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
