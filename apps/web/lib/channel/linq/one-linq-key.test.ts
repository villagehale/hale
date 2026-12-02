import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { oneLinqKeyPerMessage } from './config';
import { sendLinkOnce } from './link-preview';
import { type LinqFault, fakeLinq, linqTimeout } from './one-linq-key.fixture';
import {
  LinqSendError,
  createLinqPhoneTransport,
  createLinqTextTransport,
  sendLinqChatMessage,
} from './transport';

/**
 * VIL-749 · one text, one Linq key, whatever form it goes in. The real transport with only
 * `fetch` stubbed, by a stand-in Linq that answers a key it already took with the message it
 * has and puts nothing more on the phone.
 */

const FLAG = 'ONE_LINQ_KEY_PER_MESSAGE_ENABLED';
const RECEIPT = 'PARENT_SEND_RECEIPT_ENABLED';
const CHAT = 'chat-one-key';
const HANDLE = '+14375550101';
const TEXT = 'Saturday works';

const key = (name: string) => createHash('sha256').update(name).digest('hex');

beforeEach(() => {
  for (const name of ['VERCEL_ENV', 'PREVIEW_CAPTURE_TRANSPORT', 'PROACTIVE_CADENCE']) {
    vi.stubEnv(name, '');
  }
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_FROM_E164', '+14375550100');
  vi.stubEnv(RECEIPT, 'true');
  vi.stubEnv(FLAG, 'true');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function threaded(linq: { fetch: typeof fetch }, over: object = {}) {
  return sendLinqChatMessage({
    chatId: CHAT,
    text: TEXT,
    replyTo: { messageId: 'in-1' },
    sendKey: 'reply',
    fetch: linq.fetch,
    ...over,
  });
}

const LANDED_OR_NOT = [
  ['Linq took it', true],
  ['Linq did not take it', false],
] as const;

describe('ONE_LINQ_KEY_PER_MESSAGE_ENABLED', () => {
  it('is on only for the exact value true, and only with the receipt on', () => {
    expect(oneLinqKeyPerMessage()).toBe(true);
    for (const value of ['', 'TRUE', 'true\n', ' true', '1', 'on', 'false']) {
      vi.stubEnv(FLAG, value);
      expect(oneLinqKeyPerMessage()).toBe(false);
    }
    vi.stubEnv(FLAG, 'true');
    vi.stubEnv(RECEIPT, 'false');
    expect(oneLinqKeyPerMessage()).toBe(false);
  });
});

describe('a refused thread target', () => {
  it.each([400, 401, 403, 404, 422])(
    'a %i, remembered by Linq: the plain form takes its own key and lands once',
    async (status) => {
      const linq = fakeLinq([{ status, landed: false }], { remembersRefusals: true });

      await threaded(linq);

      expect(linq.keys()).toEqual([key('reply'), key('reply:plain')]);
      expect(linq.bubbles).toEqual([TEXT]);
      expect(linq.posts[1]?.replyTo).toBeUndefined();
    },
  );

  for (const status of [408, 409, 418, 425]) {
    it.each(LANDED_OR_NOT)(
      `a ${status} and %s: the plain form keeps the key, one bubble`,
      async (_name, landed) => {
        const linq = fakeLinq([{ status, landed }]);

        await threaded(linq);

        expect(linq.keys()).toEqual([key('reply'), key('reply')]);
        expect(linq.bubbles).toEqual([TEXT]);
      },
    );
  }

  it('a send with no key of its own still resends under the one it minted', async () => {
    const linq = fakeLinq([{ status: 409, landed: true }]);

    await threaded(linq, { sendKey: undefined });

    const [first, second] = linq.keys();
    expect(linq.posts).toHaveLength(2);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toBe(first);
    expect(linq.bubbles).toEqual([TEXT]);
  });

  it.each([
    ['a 429', { status: 429, landed: false }],
    ['a 503', { status: 503, landed: true }],
    ['a timeout', linqTimeout(true)],
    ['a dropped connection', { drop: 'network', landed: true }],
    ['an accept with no message id', { status: 201, landed: true, noId: true }],
  ] as Array<[string, LinqFault]>)('%s is one POST and throws', async (_name, fault) => {
    const linq = fakeLinq([fault]);

    await expect(threaded(linq)).rejects.toBeInstanceOf(LinqSendError);

    expect(linq.keys()).toEqual([key('reply')]);
  });

  it('an unclear try stays the failure when the plain form is then refused', async () => {
    const linq = fakeLinq([
      { status: 409, landed: true },
      { status: 400, landed: false, beforeKey: true },
    ]);

    await expect(threaded(linq)).rejects.toMatchObject({ httpStatus: 409 });

    expect(linq.keys()).toEqual([key('reply'), key('reply')]);
    expect(linq.bubbles).toEqual([TEXT]);
  });

  it('a caller that retries the key itself is not resent plain after a 409', async () => {
    const linq = fakeLinq([{ status: 409, landed: true }]);

    await expect(threaded(linq, { plainResendOnlyIfRefused: true })).rejects.toMatchObject({
      httpStatus: 409,
    });

    expect(linq.keys()).toEqual([key('reply')]);
  });
});

describe('a key Linq may already hold', () => {
  const REFUSED = { status: 400, landed: false };

  it('is kept by every form, whatever Linq answers', async () => {
    const linq = fakeLinq([{ ...REFUSED, code: 1004 }, REFUSED]);

    await threaded(linq, { mention: HANDLE, keyMayBeTaken: true });

    expect(linq.keys()).toEqual([key('reply'), key('reply'), key('reply')]);
    expect(linq.bubbles).toEqual([TEXT]);
  });

  it('with the flag off, as main: the plain form takes its own key', async () => {
    vi.stubEnv(FLAG, 'false');
    const linq = fakeLinq([REFUSED]);

    await threaded(linq, { keyMayBeTaken: true });

    expect(linq.keys()).toEqual([key('reply'), key('reply:plain')]);
  });
});

describe('a refused mention', () => {
  // Linq documents 2023 (a mention in a 1:1) and 2015 (no longer in the chat) as HTTP 409.
  for (const code of [2023, 2015]) {
    it.each(LANDED_OR_NOT)(
      `a 409 ${code} and %s: the unmentioned form keeps the key, one bubble`,
      async (_name, landed) => {
        const linq = fakeLinq([{ status: 409, code, landed }]);

        await threaded(linq, { mention: HANDLE });

        expect(linq.keys()).toEqual([key('reply'), key('reply')]);
        expect(linq.bubbles).toEqual([TEXT]);
        expect(linq.posts[1]?.mention).toBeUndefined();
        expect(linq.posts[1]?.replyTo).toBe('in-1');
      },
    );
  }

  it.each([
    [400, 1004],
    [422, 1004],
  ])(
    'a %i %i, remembered by Linq: the unmentioned form takes its own key',
    async (status, code) => {
      const linq = fakeLinq([{ status, code, landed: false }], { remembersRefusals: true });

      await threaded(linq, { mention: HANDLE });

      expect(linq.keys()).toEqual([key('reply'), key('reply:unmentioned')]);
      expect(linq.bubbles).toEqual([TEXT]);
    },
  );

  it('a refused mention, then a refused thread target: three forms, three keys, one bubble', async () => {
    const linq = fakeLinq(
      [
        { status: 400, code: 1004, landed: false },
        { status: 400, landed: false },
      ],
      { remembersRefusals: true },
    );

    await threaded(linq, { mention: HANDLE });

    expect(linq.keys()).toEqual([key('reply'), key('reply:unmentioned'), key('reply:plain')]);
    expect(linq.bubbles).toEqual([TEXT]);
  });

  it('an unclear mention, then a refused thread target: one key to the end, one bubble', async () => {
    const linq = fakeLinq([
      { status: 409, code: 2023, landed: true },
      { status: 400, landed: false, beforeKey: true },
    ]);

    await threaded(linq, { mention: HANDLE });

    expect(linq.keys()).toEqual([key('reply'), key('reply'), key('reply')]);
    expect(linq.bubbles).toEqual([TEXT]);
  });

  it('an unclear mention with no thread target, then a refusal: the unclear answer stands', async () => {
    const linq = fakeLinq([
      { status: 409, code: 2023, landed: true },
      { status: 400, landed: false, beforeKey: true },
    ]);

    await expect(threaded(linq, { mention: HANDLE, replyTo: undefined })).rejects.toMatchObject({
      httpStatus: 409,
    });

    expect(linq.keys()).toEqual([key('reply'), key('reply')]);
    expect(linq.bubbles).toEqual([TEXT]);
  });

  it('a caller that retries the key itself is not resent unmentioned after a 409', async () => {
    const linq = fakeLinq([{ status: 409, code: 2023, landed: true }]);

    await expect(
      threaded(linq, { mention: HANDLE, plainResendOnlyIfRefused: true }),
    ).rejects.toMatchObject({ httpStatus: 409 });

    expect(linq.keys()).toEqual([key('reply')]);
  });
});

describe('with the flag off, as main', () => {
  beforeEach(() => vi.stubEnv(FLAG, 'false'));

  it('a 409 is one POST with the receipt on, and a second key with it off', async () => {
    const on = fakeLinq([{ status: 409, landed: true }]);
    await expect(threaded(on)).rejects.toMatchObject({ httpStatus: 409 });
    expect(on.keys()).toEqual([key('reply')]);

    vi.stubEnv(RECEIPT, 'false');
    const off = fakeLinq([{ status: 409, landed: true }]);
    await threaded(off);
    expect(off.keys()).toEqual([key('reply'), key('reply:plain')]);
    expect(off.bubbles).toEqual([TEXT, TEXT]);
  });

  it('a 409 for a mention loses the reply with the receipt on', async () => {
    const linq = fakeLinq([{ status: 409, code: 2023, landed: false }]);
    await expect(threaded(linq, { mention: HANDLE })).rejects.toMatchObject({ code: '2023' });
    expect(linq.bubbles).toEqual([]);
  });

  it('a certain refusal still resends plain under its own key', async () => {
    const linq = fakeLinq([{ status: 400, landed: false }]);
    await threaded(linq);
    expect(linq.keys()).toEqual([key('reply'), key('reply:plain')]);
    expect(linq.bubbles).toEqual([TEXT]);
  });
});

describe('the in-chat transport of a Linq turn', () => {
  const chat = (linq: { fetch: typeof fetch }) =>
    createLinqTextTransport({ chatId: CHAT, replyToMessageId: 'in-1', fetch: linq.fetch });
  const send = (linq: { fetch: typeof fetch }) =>
    chat(linq).send({ to: HANDLE, body: TEXT, sendKey: 'claim-row' });

  it.each([
    ['a 503', { status: 503, landed: true }],
    ['a timeout', linqTimeout(true)],
  ] as Array<[string, LinqFault]>)(
    "carries the caller's key, so a retry after %s is one bubble",
    async (_name, fault) => {
      const linq = fakeLinq([fault]);
      await expect(send(linq)).rejects.toBeInstanceOf(LinqSendError);
      await send(linq);
      expect(linq.keys()).toEqual([key('claim-row'), key('claim-row')]);
      expect(linq.bubbles).toEqual([TEXT]);
    },
  );

  it('refused, then a retry that lands: one bubble', async () => {
    const refused = { status: 403, landed: false };
    const linq = fakeLinq([refused, refused]);
    await expect(send(linq)).rejects.toMatchObject({ httpStatus: 403 });
    await send(linq);
    expect(linq.bubbles).toEqual([TEXT]);
  });

  it('with the flag off it drops the key, as main: the retry is a second bubble', async () => {
    vi.stubEnv(FLAG, 'false');
    const linq = fakeLinq([{ status: 503, landed: true }]);
    await expect(send(linq)).rejects.toBeInstanceOf(LinqSendError);
    await send(linq);
    expect(new Set(linq.keys()).size).toBe(2);
    expect(linq.bubbles).toEqual([TEXT, TEXT]);
  });

  const URL = 'https://hale.example/connect?t=abc';
  const link = (linq: { fetch: typeof fetch }, over: object = {}) => {
    const database = { insert: () => ({ values: () => ({ returning: async () => [] }) }) };
    return sendLinkOnce({
      transport: chat(linq),
      to: HANDLE,
      channel: 'imessage',
      chatId: CHAT,
      url: URL,
      database: database as never,
      familyId: 'family',
      parentUserId: 'parent',
      now: new Date('2026-11-30T15:00:00Z'),
      sendKey: 'row:link',
      fetch: linq.fetch,
      ...over,
    });
  };

  it('a link card Linq may have taken is not followed by a second copy of the link', async () => {
    const linq = fakeLinq([linqTimeout(true)]);
    expect((await link(linq)).status).toBe('text');
    expect(linq.keys()).toEqual([key('row:link'), key('row:link')]);
    expect(linq.bubbles).toEqual([URL]);
  });

  it.each([
    ['true', [URL]],
    ['false', [URL, URL]],
  ])(
    'a link Linq may have from an earlier try, refused as a card (flag %s): the text keeps its key',
    async (flag, bubbles) => {
      vi.stubEnv(FLAG, flag);
      const refused = { status: 400, landed: false, beforeKey: true as const };
      const linq = fakeLinq([{ status: 201, landed: true, accept: true }, refused]);
      await link(linq);
      await link(linq, flag === 'true' ? { keyMayBeTaken: true } : {});
      expect(linq.bubbles).toEqual(bubbles);
    },
  );
});

describe('a later answer in its own thread, through the phone door', () => {
  it('keeps the key across the thread target and the plain form', async () => {
    const linq = fakeLinq([{ status: 409, landed: true }], { directChat: CHAT });
    const sent = await createLinqPhoneTransport({ fetch: linq.fetch }).send({
      to: HANDLE,
      body: TEXT,
      sendKey: 'late',
      replyIn: { chatId: CHAT, messageId: 'in-1' },
    });
    expect(sent.chatId).toBe(CHAT);
    expect(linq.keys()).toEqual([key('late'), key('late')]);
    expect(linq.bubbles).toEqual([TEXT]);
  });
});
