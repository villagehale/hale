import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { sendLinqAppCard } from './app-card';
import { type LinqFault, fakeLinq, linqTimeout } from './one-linq-key.fixture';

/** VIL-749 · a page goes to the parent once: its card, or its link, under one Linq key. */

const URL = 'https://villagehale.com/e/abc123';
const CHAT = 'chat-card';

let db: TestDb;
let who: { familyId: string; parentUserId: string };

beforeAll(async () => {
  db = await createTestDb();
}, 120_000);

beforeEach(async () => {
  for (const name of ['VERCEL_ENV', 'PREVIEW_CAPTURE_TRANSPORT', 'LINQ_VOICE_MEMOS_ENABLED']) {
    vi.stubEnv(name, '');
  }
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_EXPERIENCES_ENABLED', 'true');
  vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', 'true');
  vi.stubEnv('ONE_LINQ_KEY_PER_MESSAGE_ENABLED', 'true');
  const { familyId, parentUserId } = await seedFamily(db.database, 'Card');
  who = { familyId, parentUserId };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function send(
  linq: { fetch: typeof fetch },
  over: Partial<Parameters<typeof sendLinqAppCard>[0]> = {},
) {
  return sendLinqAppCard({
    channel: 'imessage',
    chatId: CHAT,
    card: { url: URL, fallbackText: 'Story time' },
    isGroup: false,
    database: db.database,
    ...who,
    now: new Date('2026-11-30T15:00:00Z'),
    fetch: linq.fetch,
    ...over,
  });
}

function brokenDatabase() {
  return {
    insert: () => ({
      values: () => {
        throw new Error('the database is gone');
      },
    }),
  };
}

async function rows() {
  return db.database
    .select({
      templateKey: schema.channelMessages.templateKey,
      status: schema.channelMessages.status,
      errorCode: schema.channelMessages.errorCode,
    })
    .from(schema.channelMessages)
    .where(eq(schema.channelMessages.familyId, who.familyId));
}

async function unsentAudits() {
  const all = await db.database
    .select({
      actionTaken: schema.auditLog.actionTaken,
      audience: schema.auditLog.audience,
      after: schema.auditLog.after,
    })
    .from(schema.auditLog)
    .where(eq(schema.auditLog.familyId, who.familyId));
  return all.filter((row) => row.actionTaken === 'parent_send_unsent');
}

const UNCLEAR: Array<[string, (landed: boolean) => LinqFault]> = [
  ['a timeout', linqTimeout],
  ['a dropped connection', (landed) => ({ drop: 'network', landed })],
  ['a 503', (landed) => ({ status: 503, landed })],
  ['a 409', (landed) => ({ status: 409, code: 2018, landed })],
  ['a 429', (landed) => ({ status: 429, landed })],
];

describe('an experience card under one Linq key', () => {
  it('positive control: one card, one POST, no link', async () => {
    const linq = fakeLinq();

    expect((await send(linq)).status).toBe('card');

    expect(linq.posts).toEqual([{ key: expect.any(String), text: URL, card: true }]);
    expect(await rows()).toEqual([
      { templateKey: 'linq:experience_card', status: 'sent', errorCode: null },
    ]);
  });

  for (const landed of [true, false]) {
    it.each(UNCLEAR)(
      `%s, ${landed ? 'taken' : 'not taken'}: the link keeps the card's key, the page once`,
      async (_name, fault) => {
        const linq = fakeLinq([fault(landed)]);

        const sent = await send(linq);

        expect(sent).toMatchObject({ status: 'fallback', link: { status: 'sent' } });
        expect(linq.posts).toHaveLength(2);
        expect(new Set(linq.keys()).size).toBe(1);
        expect(linq.bubbles).toEqual([URL]);
        expect(await unsentAudits()).toEqual([]);
      },
    );
  }

  it.each([400, 403, 404, 422])(
    'a %i, remembered by Linq: the link takes its own key and lands once',
    async (status) => {
      const linq = fakeLinq([{ status, landed: false }], { remembersRefusals: true });

      const sent = await send(linq);

      expect(sent).toMatchObject({ status: 'fallback', link: { status: 'sent' } });
      expect(linq.posts).toHaveLength(2);
      expect(new Set(linq.keys()).size).toBe(2);
      expect(linq.bubbles).toEqual([URL]);
    },
  );

  it('an unclear card, then an unclear link: it ends as unconfirmed, audited and paged', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const linq = fakeLinq([linqTimeout(true), { status: 503, landed: false }]);

    const sent = await send(linq);

    expect(sent).toMatchObject({ status: 'fallback', link: { status: 'not_sent' } });
    expect(linq.posts).toHaveLength(2);
    expect(new Set(linq.keys()).size).toBe(1);
    expect(await rows()).toEqual([
      { templateKey: 'linq:experience_card', status: 'failed', errorCode: 'unconfirmed:http_503' },
    ]);
    expect(await unsentAudits()).toEqual([
      {
        actionTaken: 'parent_send_unsent',
        audience: who.parentUserId,
        after: { surface: 'one_to_one', failure: 'not_confirmed' },
      },
    ]);
    expect(error.mock.calls.map(([line]) => line?.page)).toContain('parent_send_unsent');
  });

  it('an unclear card, then a link refused for certain: it ends as unconfirmed too', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const linq = fakeLinq([linqTimeout(true), { status: 400, landed: false, beforeKey: true }]);

    const sent = await send(linq);

    expect(sent).toMatchObject({ status: 'fallback', link: { status: 'not_sent' } });
    expect(linq.bubbles).toEqual([URL]);
    expect(await rows()).toEqual([
      { templateKey: 'linq:experience_card', status: 'failed', errorCode: 'unconfirmed:http_400' },
    ]);
    expect(await unsentAudits()).toHaveLength(1);
  });

  it('refused as a card and as a link: nothing may have landed, so nothing is unconfirmed', async () => {
    const refused = { status: 400, landed: false };
    const linq = fakeLinq([refused, refused]);

    expect((await send(linq)).status).toBe('fallback');

    expect(linq.bubbles).toEqual([]);
    expect(await rows()).toEqual([]);
    expect(await unsentAudits()).toEqual([]);
  });

  it('accepted, then its ledger row fails: no link follows the card', async () => {
    const linq = fakeLinq();
    const broken = brokenDatabase();

    await expect(send(linq, { database: broken as never })).rejects.toThrow('the database is gone');

    expect(linq.bubbles).toEqual([URL]);
  });

  it('two pages are two sends: their keys are never shared, so neither drops the other', async () => {
    const linq = fakeLinq();

    await send(linq);
    await send(linq, { card: { url: `${URL}d`, fallbackText: 'Swim' } });

    expect(new Set(linq.keys()).size).toBe(2);
    expect(linq.bubbles).toEqual([URL, `${URL}d`]);
  });

  it('with the flag off, as main: the link follows an unclear card under a key of its own', async () => {
    vi.stubEnv('ONE_LINQ_KEY_PER_MESSAGE_ENABLED', 'false');
    const linq = fakeLinq([linqTimeout(true)]);

    await send(linq);

    expect(new Set(linq.keys()).size).toBe(2);
    expect(linq.bubbles).toEqual([URL, URL]);
  });

  it('with the flag off, as main: a card whose ledger row fails is followed by a link', async () => {
    vi.stubEnv('ONE_LINQ_KEY_PER_MESSAGE_ENABLED', 'false');
    const linq = fakeLinq();
    const broken = brokenDatabase();

    await send(linq, { database: broken as never });

    expect(linq.bubbles).toEqual([URL, URL]);
  });
});
