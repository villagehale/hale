import { createHash } from 'node:crypto';
import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type LinqFault, fakeLinq, linqTimeout } from '~/lib/channel/linq/one-linq-key.fixture';
import { createLinqTextTransport } from '~/lib/channel/linq/transport';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { fakeNoOpenQuestions } from './fakes';
import { type IntakeDeps, handleInboundSms } from './machine';
import { createSession, loadOpenSession, saveSession } from './session';

/**
 * VIL-749 · onboarding lifts a link out of its text and sends it once, after it: the link
 * card, or the bare link where the card cannot go. Both are one message. The real machine,
 * DDL and Linq door, only `fetch` stubbed.
 */

const FLAG = 'ONE_LINQ_KEY_PER_MESSAGE_ENABLED';
const NOW = new Date('2026-11-30T15:00:00Z');
const PROSE = 'Here is the page for it';
const URL = 'https://villagehale.com/e/abc123';

let db: TestDb;
let texts = 0;

beforeAll(async () => {
  db = await createTestDb();
}, 120_000);

beforeEach(() => {
  for (const name of ['VERCEL_ENV', 'PREVIEW_CAPTURE_TRANSPORT', 'LINQ_STICKERS_ENABLED']) {
    vi.stubEnv(name, '');
  }
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_FROM_E164', '+14375550100');
  vi.stubEnv('OPS_SLACK_WEBHOOK_URL', '');
  vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', 'true');
  vi.stubEnv(FLAG, 'true');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await db.exec('truncate table sms_intake_sessions, families, users cascade');
});

/** A parent mid-ladder asks something, and the answer carries one link. */
async function answerWithLink(
  linq: ReturnType<typeof fakeLinq>,
  replyToMessageId?: string,
  isGroup = false,
) {
  texts += 1;
  vi.stubGlobal('fetch', linq.fetch);
  const phone = `+1437555${String(110 + texts).padStart(4, '0')}`;
  const { familyId, parentUserId } = await seedFamily(db.database, 'Link');
  const created = await createSession(db.database, {
    phoneE164: phone,
    state: 'awaiting_ladder',
    sourceCode: null,
  });
  await saveSession(
    db.database,
    created,
    {
      state: 'awaiting_ladder',
      familyId,
      userId: parentUserId,
      ladderNext: 'name_reply',
      transcript: [{ direction: 'out', body: 'hello', providerId: 'out-0', at: NOW.toISOString() }],
    },
    NOW,
  );
  expect(await loadOpenSession(db.database, phone)).toMatchObject({ familyId });
  const outcome = await handleInboundSms(
    db.database,
    {
      from: phone,
      body: `what is that, text ${texts}`,
      providerId: `in-${texts}`,
      receivedAt: NOW,
      transport: 'imessage',
      chatId: 'chat-1to1',
      isGroup,
    },
    {
      transport: createLinqTextTransport({
        chatId: 'chat-1to1',
        fetch: linq.fetch,
        ...(replyToMessageId ? { replyToMessageId } : {}),
      }),
      threadMessage: async () => 'conversation',
      openQuestions: fakeNoOpenQuestions,
      limiter: new FakeRateLimiter(() => NOW.getTime()),
      optOutReader: { read: async () => ({ intent: 'none', confirmation: '', language: 'en' }) },
      optOutHold: { hold: async () => {}, settled: async () => {} },
      answerComposer: {
        compose: async () => ({ status: 'answered', body: `${PROSE} ${URL}` }),
      },
      now: NOW,
    } as unknown as IntakeDeps,
  );
  expect(outcome.status).toBe('ladder_advanced');
  const [text] = await db.database
    .select({ id: schema.channelMessages.id })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, familyId),
        eq(schema.channelMessages.direction, 'out'),
        eq(schema.channelMessages.category, 'intake'),
      ),
    );
  const key = (part: string) =>
    createHash('sha256').update(`${text?.id}:link${part}`).digest('hex');
  return { familyId, parentUserId, key };
}

const links = (linq: ReturnType<typeof fakeLinq>) => linq.posts.filter((post) => post.text === URL);

/** The text's own POST is accepted before the link's faults begin. */
const ACCEPTED: LinqFault = { status: 201, landed: true, accept: true };

const UNCLEAR: Array<[string, (landed: boolean) => LinqFault]> = [
  ['a timeout', linqTimeout],
  ['a dropped connection', (landed) => ({ drop: 'network', landed })],
  ['a 503', (landed) => ({ status: 503, landed })],
  ['a 409', (landed) => ({ status: 409, landed })],
];

describe("onboarding's link", () => {
  it('positive control: the card is one POST and one bubble', async () => {
    const linq = fakeLinq();
    const { key } = await answerWithLink(linq);
    expect(links(linq).map((post) => post.key)).toEqual([key('')]);
    expect(linq.bubbles).toEqual([PROSE, URL]);
  });

  for (const landed of [true, false]) {
    it.each(UNCLEAR)(
      `%s on the card, ${landed ? 'taken' : 'not taken'}: the bare link keeps its key, one bubble`,
      async (_name, fault) => {
        const linq = fakeLinq([ACCEPTED, fault(landed)]);
        const { key } = await answerWithLink(linq);
        expect(links(linq).map((post) => post.key)).toEqual([key(''), key('')]);
        expect(linq.bubbles).toEqual([PROSE, URL]);
      },
    );
  }

  it.each(UNCLEAR)(
    '%s on the card, taken, then the bare link is refused its thread: it keeps the key, one bubble',
    async (_name, fault) => {
      const linq = fakeLinq([
        ACCEPTED,
        fault(true),
        { status: 400, landed: false, beforeKey: true },
      ]);
      const { key } = await answerWithLink(linq, 'in-thread');
      expect(links(linq).map((post) => post.key)).toEqual([key(''), key(''), key('')]);
      expect(linq.bubbles).toEqual([PROSE, URL]);
    },
  );

  it('refused as a card, remembered by Linq: the bare link takes its own key and lands', async () => {
    const linq = fakeLinq([ACCEPTED, { status: 400, landed: false }], { remembersRefusals: true });
    const { key } = await answerWithLink(linq);
    expect(links(linq).map((post) => post.key)).toEqual([key(''), key(':text')]);
    expect(linq.bubbles).toEqual([PROSE, URL]);
  });

  it('unclear as a card and as a bare link: it ends unconfirmed, audited and paged', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const linq = fakeLinq([ACCEPTED, linqTimeout(true), { status: 503, landed: false }]);
    const { familyId, parentUserId, key } = await answerWithLink(linq);
    expect(links(linq).map((post) => post.key)).toEqual([key(''), key('')]);
    const rows = await db.database
      .select({
        templateKey: schema.channelMessages.templateKey,
        status: schema.channelMessages.status,
        errorCode: schema.channelMessages.errorCode,
      })
      .from(schema.channelMessages)
      .where(
        and(
          eq(schema.channelMessages.familyId, familyId),
          eq(schema.channelMessages.status, 'failed'),
        ),
      );
    expect(rows).toEqual([
      { templateKey: 'linq:link_text', status: 'failed', errorCode: 'unconfirmed:http_503' },
    ]);
    const audits = await db.database
      .select({ audience: schema.auditLog.audience, after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.familyId, familyId),
          eq(schema.auditLog.actionTaken, 'parent_send_unsent'),
        ),
      );
    expect(audits).toEqual([
      { audience: parentUserId, after: { surface: 'one_to_one', failure: 'not_confirmed' } },
    ]);
    expect(error.mock.calls.map(([line]) => line?.page)).toContain('parent_send_unsent');
  });

  it('unclear in the group: the row that says so is the family’s, not one parent’s', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'false');
    const linq = fakeLinq([ACCEPTED, linqTimeout(true), { status: 503, landed: false }]);
    const { familyId } = await answerWithLink(linq, undefined, true);
    const audits = await db.database
      .select({ audience: schema.auditLog.audience, after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.familyId, familyId),
          eq(schema.auditLog.actionTaken, 'parent_send_unsent'),
        ),
      );
    expect(audits).toEqual([
      { audience: null, after: { surface: 'group_line', failure: 'not_confirmed' } },
    ]);
  });

  it('with the flag off, as main: a bare link refused its thread moves to a key of its own', async () => {
    vi.stubEnv(FLAG, 'false');
    const linq = fakeLinq([
      ACCEPTED,
      linqTimeout(true),
      { status: 400, landed: false, beforeKey: true },
    ]);
    await answerWithLink(linq, 'in-thread');
    expect(new Set(links(linq).map((post) => post.key)).size).toBe(3);
    expect(linq.bubbles).toEqual([PROSE, URL, URL]);
  });

  it('with the flag off, as main: an unclear card is followed by a second copy of the link', async () => {
    vi.stubEnv(FLAG, 'false');
    const linq = fakeLinq([ACCEPTED, linqTimeout(true)]);
    await answerWithLink(linq);
    expect(new Set(links(linq).map((post) => post.key)).size).toBe(2);
    expect(linq.bubbles).toEqual([PROSE, URL, URL]);
  });
});
