import { describe, expect, it, vi } from 'vitest';
import { parseLinqWebhook } from './payload';

/** The 2026-02-03 message.received shape from Linq's public event guide.
 * Handles are the documentation examples, not a live line. */
function received(overrides: Record<string, unknown> = {}) {
  return {
    api_version: 'v3',
    webhook_version: '2026-02-03',
    event_type: 'message.received',
    event_id: '2915e81c-5068-4796-ace2-21d2c94ad298',
    created_at: '2026-02-05T19:31:13.736Z',
    trace_id: 'trace-fixture',
    partner_id: 'partner_fixture',
    data: {
      chat: {
        id: '8f392755-6865-4b18-880a-227f9d8b458f',
        is_group: false,
        owner_handle: { handle: '+12025551234', is_me: true },
      },
      id: '89e3566e-1d13-49e5-a8ee-48490d5bfeb7',
      direction: 'inbound',
      sender_handle: { handle: '+12025559876', is_me: false, service: 'iMessage' },
      parts: [{ type: 'text', value: 'Hello!' }],
      sent_at: '2026-02-05T19:31:13.074Z',
      service: 'iMessage',
    },
    ...overrides,
  };
}

const FALLBACK = new Date('2026-09-23T12:00:00.000Z');

describe('parseLinqWebhook', () => {
  it('reads the 2026-02-03 sender, chat, and text', () => {
    const parsed = parseLinqWebhook(received(), FALLBACK);
    expect(parsed).toEqual({
      kind: 'message',
      message: {
        messageId: '89e3566e-1d13-49e5-a8ee-48490d5bfeb7',
        chatId: '8f392755-6865-4b18-880a-227f9d8b458f',
        senderHandle: '+12025559876',
        text: 'Hello!',
        mediaCount: 0,
        media: [],
        receivedAt: new Date('2026-02-05T19:31:13.074Z'),
        sentAt: new Date('2026-02-05T19:31:13.074Z'),
        otherHandles: [],
        isGroup: false,
        mentions: [],
        service: 'iMessage',
      },
    });
  });

  it.each([
    ['no sent_at', undefined],
    ['a sent_at that is not a time', 'soon'],
  ])("says Linq gave no sent time when the payload has %s, and takes Hale's", (_label, sentAt) => {
    const base = received();
    const parsed = parseLinqWebhook({ ...base, data: { ...base.data, sent_at: sentAt } }, FALLBACK);
    expect(parsed).toMatchObject({ message: { sentAt: null, receivedAt: FALLBACK } });
  });

  /**
   * Linq relays green-bubble chats on the same line, so the service is what says whether a
   * chat is iMessage. A value this code does not know is `other`, and a payload that said
   * nothing says nothing.
   */
  it('reads the service that carried the text, and says nothing when Linq did not', () => {
    const service = (value: unknown) => {
      const body = received();
      if (value === undefined) Reflect.deleteProperty(body.data, 'service');
      else (body.data as { service: unknown }).service = value;
      const parsed = parseLinqWebhook(body, FALLBACK);
      if (parsed.kind !== 'message') throw new Error('not a message');
      return parsed.message;
    };

    expect(service('SMS').service).toBe('SMS');
    expect(service('RCS').service).toBe('RCS');
    expect(service('iMessage').service).toBe('iMessage');
    expect(service('Pigeon').service).toBe('other');
    expect(service(undefined)).not.toHaveProperty('service');
    expect(service(7)).not.toHaveProperty('service');
  });

  /**
   * A payload with no `is_group` is routed as a 1:1 text, as it always was. It is not
   * RECORDED as one: Linq did not say, and "did not say" must reach the router as that,
   * not as a no.
   */
  it('keeps what Linq said about the group, and says nothing when Linq did not', () => {
    const unsaid = received();
    (unsaid.data.chat as { is_group?: boolean }).is_group = undefined;
    const missing = received();
    Reflect.deleteProperty(missing.data.chat, 'is_group');
    const group = received();
    (group.data.chat as { is_group: boolean }).is_group = true;

    for (const body of [unsaid, missing]) {
      const parsed = parseLinqWebhook(body, FALLBACK);
      expect(parsed.kind).toBe('message');
      if (parsed.kind !== 'message') throw new Error('not a message');
      expect(parsed.message.isGroup).toBeUndefined();
    }
    const said = parseLinqWebhook(received(), FALLBACK);
    expect(said.kind === 'message' && said.message.isGroup).toBe(false);
    const parsedGroup = parseLinqWebhook(group, FALLBACK);
    expect(parsedGroup.kind === 'group' && parsedGroup.message.isGroup).toBe(true);
  });

  it('stores one sentence when a group post repeats the same text part', () => {
    const body = received();
    (body.data as { chat: { is_group: boolean } }).chat.is_group = true;
    const data = body.data as { parts: unknown[] };
    data.parts = [
      { type: 'text', value: 'what should we do this weekend?' },
      { type: 'text', value: 'what should we do this weekend?' },
    ];
    const parsed = parseLinqWebhook(body, FALLBACK);
    expect(parsed.kind).toBe('group');
    if (parsed.kind !== 'group') return;
    expect(parsed.message.text).toBe('what should we do this weekend?');
  });

  it('reads iMessage mentions on a text part, including is_me', () => {
    const body = received();
    (body.data as { chat: { is_group: boolean } }).chat.is_group = true;
    const data = body.data as { parts: unknown[] };
    data.parts = [
      {
        type: 'text',
        value: 'Kevin Dana one of you confirm the address?',
        mentions: [
          { handle: '+14155551234', is_me: false, range: [0, 5] },
          { handle: '+14155559876', is_me: true, range: [6, 10] },
        ],
      },
    ];
    const parsed = parseLinqWebhook(body, FALLBACK);
    expect(parsed.kind).toBe('group');
    if (parsed.kind !== 'group') return;
    expect(parsed.message.mentions).toEqual([
      { handle: '+14155551234', isMe: false },
      { handle: '+14155559876', isMe: true },
    ]);
    expect(parsed.message.text).toBe('Kevin Dana one of you confirm the address?');
  });

  it('treats a null mentions field as nobody named', () => {
    const body = received();
    const data = body.data as { parts: unknown[] };
    data.parts = [{ type: 'text', value: 'plain', mentions: null }];
    const parsed = parseLinqWebhook(body, FALLBACK);
    expect(parsed.kind).toBe('message');
    if (parsed.kind !== 'message') return;
    expect(parsed.message.mentions).toEqual([]);
  });

  it('keeps a link part as media while GROUP_LINK_CARDS_ENABLED is off', () => {
    const body = received();
    const data = body.data as { parts: unknown[] };
    data.parts = [{ type: 'link', value: 'https://park.example/camp' }];
    const parsed = parseLinqWebhook(body, FALLBACK);
    expect(parsed.kind).toBe('message');
    if (parsed.kind !== 'message') return;
    expect(parsed.message.text).toBe('');
    expect(parsed.message.mediaCount).toBe(1);
  });

  it('lifts a link part into text when GROUP_LINK_CARDS_ENABLED is on', () => {
    vi.stubEnv('GROUP_LINK_CARDS_ENABLED', 'true');
    const body = received();
    const data = body.data as { parts: unknown[] };
    data.parts = [{ type: 'link', value: 'https://park.example/camp' }];
    const parsed = parseLinqWebhook(body, FALLBACK);
    vi.unstubAllEnvs();
    expect(parsed.kind).toBe('message');
    if (parsed.kind !== 'message') return;
    expect(parsed.message.text).toBe('https://park.example/camp');
    expect(parsed.message.mediaCount).toBe(0);
  });

  it('counts a media part and keeps the text beside it', () => {
    const body = received();
    const data = body.data as { parts: unknown[] };
    data.parts = [
      { type: 'text', value: 'see this' },
      { type: 'media', id: 'att-1' },
    ];
    const parsed = parseLinqWebhook(body, FALLBACK);
    expect(parsed.kind).toBe('message');
    if (parsed.kind !== 'message') return;
    expect(parsed.message.text).toBe('see this');
    expect(parsed.message.mediaCount).toBe(1);
    expect(parsed.message.media).toEqual([{ kind: 'file', url: null, mime: null }]);
  });

  it('classifies an image url and a video, and drops a non-https url', () => {
    const body = received();
    const data = body.data as { parts: unknown[] };
    data.parts = [
      { type: 'media', url: 'https://cdn.example/flyer.jpg', mime_type: 'image/jpeg' },
      { type: 'media', url: 'https://cdn.example/clip.mp4', mime_type: 'video/mp4' },
      { type: 'media', url: 'http://cdn.example/plain.png', mime_type: 'image/png' },
    ];
    const parsed = parseLinqWebhook(body, FALLBACK);
    expect(parsed.kind).toBe('message');
    if (parsed.kind !== 'message') return;
    expect(parsed.message.media).toEqual([
      { kind: 'image', url: 'https://cdn.example/flyer.jpg', mime: 'image/jpeg' },
      { kind: 'video', url: 'https://cdn.example/clip.mp4', mime: 'video/mp4' },
      { kind: 'image', url: null, mime: 'image/png' },
    ]);
  });

  it('classifies a .vcf as a contact card rather than a generic file', () => {
    const body = received();
    const data = body.data as { parts: unknown[] };
    data.parts = [
      { type: 'text', value: 'my mom' },
      {
        type: 'media',
        url: 'https://cdn.example/Jane.vcf',
        mime_type: 'text/vcard',
        filename: 'Jane.vcf',
      },
    ];
    const parsed = parseLinqWebhook(body, FALLBACK);
    expect(parsed.kind).toBe('message');
    if (parsed.kind !== 'message') return;
    expect(parsed.message.text).toBe('my mom');
    expect(parsed.message.media).toEqual([
      { kind: 'contact', url: 'https://cdn.example/Jane.vcf', mime: 'text/vcard' },
    ]);
  });

  it('names a group, an outbound echo, another event, and the old payload version', () => {
    const group = received();
    (group.data as { chat: { is_group: boolean; handles?: unknown[] } }).chat.is_group = true;
    (group.data.chat as unknown as { handles: unknown[] }).handles = [
      { handle: '+12025559876', is_me: false },
      { handle: '+12025550100', is_me: false },
      { handle: '+12025551234', is_me: true },
    ];
    const parsedGroup = parseLinqWebhook(group, FALLBACK);
    expect(parsedGroup.kind).toBe('group');
    if (parsedGroup.kind === 'group') {
      expect(parsedGroup.message.otherHandles).toEqual(['+12025559876', '+12025550100']);
    }

    const outbound = received();
    (outbound.data as { direction: string }).direction = 'outbound';
    expect(parseLinqWebhook(outbound, FALLBACK)).toEqual({ kind: 'ignored', reason: 'outbound' });

    expect(parseLinqWebhook({ ...received(), event_type: 'message.sent' }, FALLBACK)).toEqual({
      kind: 'ignored',
      reason: 'not_message_received',
    });

    expect(parseLinqWebhook({ ...received(), event_type: 'message.delivered' }, FALLBACK)).toEqual({
      kind: 'receipt',
      receipt: {
        event: 'message.delivered',
        messageId: '89e3566e-1d13-49e5-a8ee-48490d5bfeb7',
        rawStatus: 'delivered',
        errorCode: null,
      },
    });

    const failed = {
      ...received(),
      event_type: 'message.failed',
      data: { message_id: 'fail-1', code: 4001, reason: 'Delivery failed' },
    };
    expect(parseLinqWebhook(failed, FALLBACK)).toEqual({
      kind: 'receipt',
      receipt: {
        event: 'message.failed',
        messageId: 'fail-1',
        rawStatus: 'failed',
        errorCode: '4001',
      },
    });

    const edited = {
      ...received(),
      event_type: 'message.edited',
      data: {
        id: '89e3566e-1d13-49e5-a8ee-48490d5bfeb7',
        direction: 'outbound',
        chat: { id: '8f392755-6865-4b18-880a-227f9d8b458f' },
        sender_handle: { handle: '+12025550123', is_me: true },
        part: { index: 0, text: 'Swim is at 5.' },
        edited_at: '2026-03-05T02:12:46.487Z',
      },
    };
    // Dark (LINQ_MESSAGE_EDIT_ENABLED unset): an edit is the ignored event it was before VIL-479.
    expect(parseLinqWebhook(edited, FALLBACK)).toEqual({
      kind: 'ignored',
      reason: 'not_message_received',
    });
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('LINQ_MESSAGE_EDIT_ENABLED', 'true');
    expect(parseLinqWebhook({ ...received(), event_type: 'message.edited' }, FALLBACK)).toEqual({
      kind: 'ignored',
      reason: 'malformed',
    });
    expect(parseLinqWebhook(edited, FALLBACK)).toEqual({
      kind: 'edit',
      edit: {
        messageId: '89e3566e-1d13-49e5-a8ee-48490d5bfeb7',
        chatId: '8f392755-6865-4b18-880a-227f9d8b458f',
        partIndex: 0,
        text: 'Swim is at 5.',
        editedAt: new Date('2026-03-05T02:12:46.487Z'),
        direction: 'outbound',
        isFromMe: true,
      },
    });
    vi.unstubAllEnvs();

    expect(parseLinqWebhook({ ...received(), event_type: 'message.read' }, FALLBACK)).toEqual({
      kind: 'receipt',
      receipt: {
        event: 'message.read',
        messageId: '89e3566e-1d13-49e5-a8ee-48490d5bfeb7',
        rawStatus: 'read',
        errorCode: null,
      },
    });

    expect(parseLinqWebhook({ ...received(), webhook_version: '2025-01-01' }, FALLBACK)).toEqual({
      kind: 'ignored',
      reason: 'unsupported_version',
    });

    expect(
      parseLinqWebhook(
        {
          ...received(),
          event_type: 'reaction.added',
          data: {
            chat_id: '8f392755-6865-4b18-880a-227f9d8b458f',
            message_id: '89e3566e-1d13-49e5-a8ee-48490d5bfeb7',
            reaction_type: 'like',
            is_from_me: false,
          },
        },
        FALLBACK,
      ),
    ).toEqual({
      kind: 'signal',
      signal: {
        event: 'reaction.added',
        chatId: '8f392755-6865-4b18-880a-227f9d8b458f',
        messageId: '89e3566e-1d13-49e5-a8ee-48490d5bfeb7',
        reactionType: 'like',
        optionId: null,
        senderHandle: null,
        participantHandle: null,
        actorHandle: null,
        isFromMe: false,
        participantIsMe: false,
        handles: [],
        isGroup: null,
      },
    });

    const added = parseLinqWebhook(
      {
        ...received(),
        event_type: 'participant.added',
        data: {
          chat_id: '8f392755-6865-4b18-880a-227f9d8b458f',
          handle: '+14165550199',
          participant: {
            handle: '+14165550199',
            is_me: false,
            service: 'iMessage',
            status: 'active',
          },
        },
      },
      FALLBACK,
    );
    expect(added).toMatchObject({
      kind: 'signal',
      signal: {
        event: 'participant.added',
        participantHandle: '+14165550199',
        isFromMe: false,
      },
    });

    expect(
      parseLinqWebhook(
        {
          ...received(),
          event_type: 'chat.typing_indicator.started',
          data: {
            chat_id: '8f392755-6865-4b18-880a-227f9d8b458f',
          },
        },
        FALLBACK,
      ).kind,
    ).toBe('signal');

    const vote = parseLinqWebhook(
      {
        ...received(),
        event_type: 'poll.vote.added',
        data: {
          chat: { id: '8f392755-6865-4b18-880a-227f9d8b458f' },
          message_id: 'poll-msg',
          option_id: 'opt-1',
          sender_handle: { handle: '+12025559876', is_me: false },
        },
      },
      FALLBACK,
    );
    expect(vote).toMatchObject({
      kind: 'signal',
      signal: { event: 'poll.vote.added', optionId: 'opt-1', senderHandle: '+12025559876' },
    });
  });

  it('reads Hale being added to a group as an is_me participant.added', () => {
    const added = parseLinqWebhook(
      {
        ...received(),
        event_type: 'participant.added',
        data: {
          chat_id: 'chat-family-group',
          handle: '+14165550100',
          participant: {
            id: 'handle-hale',
            handle: '+14165550100',
            is_me: true,
            service: 'iMessage',
            status: 'active',
          },
          added_at: '2026-10-06T12:00:00.000Z',
        },
      },
      FALLBACK,
    );
    expect(added).toEqual({
      kind: 'signal',
      signal: {
        event: 'participant.added',
        chatId: 'chat-family-group',
        messageId: null,
        reactionType: null,
        optionId: null,
        senderHandle: null,
        participantHandle: '+14165550100',
        actorHandle: null,
        isFromMe: true,
        participantIsMe: true,
        handles: [],
        isGroup: null,
      },
    });
  });

  it('reads chat.created as a signal carrying the group flag and every member but Hale', () => {
    const created = parseLinqWebhook(
      {
        ...received(),
        event_type: 'chat.created',
        data: {
          id: 'chat-family-group',
          display_name: 'Family',
          service: 'iMessage',
          handles: [
            { id: 'h-0', handle: '+14165550100', is_me: true, service: 'iMessage' },
            { id: 'h-1', handle: '+14165550101', is_me: false, service: 'iMessage' },
            { id: 'h-2', handle: '+14165550102', is_me: false, service: 'iMessage' },
            { id: 'h-3', is_me: false },
          ],
          is_group: true,
          created_at: '2026-10-06T12:00:00.000Z',
          updated_at: '2026-10-06T12:00:00.000Z',
        },
      },
      FALLBACK,
    );
    expect(created).toEqual({
      kind: 'signal',
      signal: {
        event: 'chat.created',
        chatId: 'chat-family-group',
        messageId: null,
        reactionType: null,
        optionId: null,
        senderHandle: null,
        participantHandle: null,
        actorHandle: null,
        isFromMe: false,
        participantIsMe: false,
        handles: ['+14165550101', '+14165550102'],
        isGroup: true,
      },
    });

    const direct = parseLinqWebhook(
      {
        ...received(),
        event_type: 'chat.created',
        data: {
          id: 'chat-direct',
          handles: [
            { handle: '+14165550100', is_me: true },
            { handle: '+14165550101', is_me: false },
          ],
          is_group: false,
        },
      },
      FALLBACK,
    );
    expect(direct).toMatchObject({
      kind: 'signal',
      signal: { event: 'chat.created', chatId: 'chat-direct', isGroup: false },
    });
  });

  it('reads a location-share lifecycle event and drops anything that is not a handle', () => {
    const started = parseLinqWebhook(
      {
        webhook_version: '2026-02-03',
        event_type: 'location.sharing.started',
        event_id: 'evt-loc-1',
        data: {
          chat_id: '8f392755-6865-4b18-880a-227f9d8b458f',
          shared_by: '+12025559876',
          began_at: '2026-09-30T12:00:00.000Z',
          address: '1 King St',
        },
      },
      FALLBACK,
    );
    expect(started).toEqual({
      kind: 'location',
      location: {
        event: 'location.sharing.started',
        chatId: '8f392755-6865-4b18-880a-227f9d8b458f',
        sharedBy: '+12025559876',
        beganAt: '2026-09-30T12:00:00.000Z',
        eventId: 'evt-loc-1',
      },
    });
    expect(JSON.stringify(started)).not.toContain('King');
    expect(
      parseLinqWebhook(
        {
          webhook_version: '2026-02-03',
          event_type: 'location.sharing.stopped',
          data: { chat_id: 'chat-1' },
        },
        FALLBACK,
      ),
    ).toEqual({ kind: 'ignored', reason: 'malformed' });
  });
});
