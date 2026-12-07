import { createHash } from 'node:crypto';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type LinqFault, fakeLinq, linqTimeout } from '~/lib/channel/linq/one-linq-key.fixture';
import { createLinqPhoneTransport, sendLinqChatMessage } from '~/lib/channel/linq/transport';
import { settleStrandedParentSends } from '~/lib/channel/parent-send';
import { AUDIT_LOG_AUDIENCE_ENABLED_ENV } from '~/lib/privacy/audit-audience';
import { assembleFamilyExport } from '~/lib/rights/export';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import {
  IDENTITY_ASK_TEMPLATE_KEYS,
  PARENT_NAME_ASK_TEMPLATE_KEY,
  PARENT_NAME_CONFIRM_TEMPLATE_KEY,
} from './asked';
import {
  decideParentCallName,
  deliverParentCallNameLine,
  handleParentCallNameReply,
  holdGoogleGivenName,
  loadParentCallName,
  maybeSendParentCallName,
  parentNameConfirmPending,
  releaseGoogleGivenName,
} from './parent-call-name';

/**
 * VIL-749 · the name ask has one Linq key for its parent. Real columns and DDL, the real
 * Linq door, only `fetch` stubbed. A find decides the ask the way the sweep does: read the
 * state, and send only what it still owes.
 */

const FLAG = 'ONE_LINQ_KEY_PER_MESSAGE_ENABLED';
const NOW = new Date('2026-11-30T15:00:00Z');
const LATER = new Date('2026-12-07T15:00:00Z');
const PHONE = '+14375550101';

let db: TestDb;
let who: { familyId: string; parentUserId: string };
let threaded: string[];

beforeAll(async () => {
  db = await createTestDb();
}, 120_000);

beforeEach(async () => {
  for (const name of ['VERCEL_ENV', 'PREVIEW_CAPTURE_TRANSPORT']) vi.stubEnv(name, '');
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_FROM_E164', '+14375550100');
  vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', 'true');
  vi.stubEnv(FLAG, 'true');
  const { familyId, parentUserId } = await seedFamily(db.database, 'Name ask');
  who = { familyId, parentUserId };
  await db.database
    .update(schema.users)
    .set({ name: null })
    .where(eq(schema.users.id, parentUserId));
  threaded = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const key = (undelivered = 0) =>
  createHash('sha256')
    .update(`${who.familyId}:parent_name_ask:${who.familyId}:${who.parentUserId}:${undelivered}`)
    .digest('hex');

/** One find's name ask, exactly as the sweep runs it. Returns what it decided. */
async function find(linq: { fetch: typeof fetch }, body: string, now = NOW) {
  const decision = decideParentCallName({
    ...(await loadParentCallName(db.database, who)),
    isWin: true,
  });
  if (decision.kind === 'none') return decision.reason;
  await deliverParentCallNameLine(
    db.database,
    { ...who, to: PHONE, now, body, templateKey: decision.templateKey },
    {
      transport: createLinqPhoneTransport({ fetch: linq.fetch }),
      threadMessage: async (_db, input) => {
        threaded.push(input.body);
        return 'conversation';
      },
    },
  );
  return decision.kind;
}

async function rows() {
  return db.database
    .select({
      id: schema.channelMessages.id,
      templateKey: schema.channelMessages.templateKey,
      status: schema.channelMessages.status,
      errorCode: schema.channelMessages.errorCode,
    })
    .from(schema.channelMessages)
    .where(eq(schema.channelMessages.familyId, who.familyId));
}

async function audits(action: string) {
  const all = await db.database
    .select({
      actor: schema.auditLog.actor,
      actionTaken: schema.auditLog.actionTaken,
      audience: schema.auditLog.audience,
      after: schema.auditLog.after,
    })
    .from(schema.auditLog)
    .where(eq(schema.auditLog.familyId, who.familyId));
  return all.filter((row) => row.actionTaken === action);
}

const UNCLEAR: Array<[string, LinqFault]> = [
  ['a timeout', linqTimeout(true)],
  ['a dropped connection', { drop: 'network', landed: true }],
  ['a 503', { status: 503, landed: true }],
  ['a 409', { status: 409, landed: true }],
  ['a 408', { status: 408, landed: true }],
  ['a 425', { status: 425, landed: true }],
];

describe('the name ask after a find', () => {
  it('positive control: one ask, one row, its audit row and the thread, and never asked again', async () => {
    const linq = fakeLinq();

    expect(await find(linq, 'first words')).toBe('ask');
    expect(await find(linq, 'new words', LATER)).toBe('already_asked');

    expect(linq.keys()).toEqual([key()]);
    expect(linq.bubbles).toEqual(['first words']);
    expect(await rows()).toEqual([
      expect.objectContaining({ templateKey: PARENT_NAME_ASK_TEMPLATE_KEY, status: 'sent' }),
    ]);
    expect(await audits('parent_name_asked')).toEqual([
      {
        actor: 'system',
        actionTaken: 'parent_name_asked',
        audience: who.parentUserId,
        after: { templateKey: PARENT_NAME_ASK_TEMPLATE_KEY, origin: 'find' },
      },
    ]);
    expect(threaded).toEqual(['first words']);
  });

  it.each(UNCLEAR)(
    'unclear (%s): it ends unconfirmed and paged, and no later find asks again',
    async (_n, fault) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const linq = fakeLinq([fault]);

      await find(linq, 'first words');

      expect(await find(linq, 'new words', LATER)).toBe('already_asked');
      expect(linq.keys()).toEqual([key()]);
      expect(linq.bubbles).toEqual(['first words']);
      const [row] = await rows();
      expect(row?.status).toBe('failed');
      expect(row?.errorCode).toMatch(/^unconfirmed:/);
      expect(await audits('parent_name_asked')).toEqual([]);
      expect(await audits('parent_send_unsent')).toHaveLength(1);
      expect(error.mock.calls.map(([line]) => line?.page)).toContain('parent_send_unsent');
      expect(threaded).toEqual([]);
    },
  );

  it('an unconfirmed confirm is not awaiting a reply: a later yes writes no name', async () => {
    await holdGoogleGivenName(db.database, {
      familyId: who.familyId,
      userId: who.parentUserId,
      givenName: 'Robin',
    });
    const linq = fakeLinq([linqTimeout(true)]);

    expect(await find(linq, 'can I call you that?')).toBe('confirm');

    expect(await parentNameConfirmPending(db.database, who)).toBe(false);
    const read = vi.fn();
    expect(await handleParentCallNameReply(db.database, { ...who, body: 'yes' }, { read })).toEqual(
      { status: 'declined' },
    );
    expect(read).not.toHaveBeenCalled();
    const [user] = await db.database
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, who.parentUserId));
    expect(user?.name).toBeNull();
  });

  it('positive control: an accepted confirm is awaiting a reply', async () => {
    await holdGoogleGivenName(db.database, {
      familyId: who.familyId,
      userId: who.parentUserId,
      givenName: 'Robin',
    });

    expect(await find(fakeLinq(), 'can I call you that?')).toBe('confirm');

    expect((await rows())[0]?.templateKey).toBe(PARENT_NAME_CONFIRM_TEMPLATE_KEY);
    expect(await parentNameConfirmPending(db.database, who)).toBe(true);
  });

  it.each([400, 403, 404, 422])(
    'refused (%i): the next find asks once, under a new key',
    async (status) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const linq = fakeLinq([{ status, landed: false }], { remembersRefusals: true });

      expect(await find(linq, 'first words')).toBe('ask');
      expect(await find(linq, 'new words', LATER)).toBe('ask');
      expect(await find(linq, 'third words', LATER)).toBe('already_asked');

      expect(linq.posts).toHaveLength(2);
      expect(linq.keys()[0]).toBe(key());
      expect(linq.keys()[1]).not.toBe(key());
      expect(linq.bubbles).toEqual(['new words']);
    },
  );

  const hold = () =>
    holdGoogleGivenName(db.database, {
      familyId: who.familyId,
      userId: who.parentUserId,
      givenName: 'Robin',
    });

  it('the open ask refused, then the confirm sent: the row is the confirm, and a yes names them', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const linq = fakeLinq([{ status: 403, landed: false }]);
    expect(await find(linq, 'what should I call you?')).toBe('ask');
    await hold();

    expect(await find(linq, 'can I call you Robin?', LATER)).toBe('confirm');

    expect(await rows()).toEqual([
      expect.objectContaining({ templateKey: PARENT_NAME_CONFIRM_TEMPLATE_KEY, status: 'sent' }),
    ]);
    const read = async () => ({
      reply: 'Robin it is.',
      parentName: null,
      nameConfirmed: true,
      parentRole: null,
    });
    expect(await handleParentCallNameReply(db.database, { ...who, body: 'yes' }, { read })).toEqual(
      { status: 'answered', reply: 'Robin it is.' },
    );
    const [user] = await db.database
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, who.parentUserId));
    expect(user?.name).toBe('Robin');
  });

  it('the confirm refused, then the open ask sent: the row is the open ask, which the capture reads', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await hold();
    const linq = fakeLinq([{ status: 403, landed: false }]);
    expect(await find(linq, 'can I call you Robin?')).toBe('confirm');
    await releaseGoogleGivenName(db.database, {
      familyId: who.familyId,
      userId: who.parentUserId,
      reason: 'replaced',
    });

    expect(await find(linq, 'what should I call you?', LATER)).toBe('ask');

    const asked = await rows();
    expect(asked).toEqual([
      expect.objectContaining({ templateKey: PARENT_NAME_ASK_TEMPLATE_KEY, status: 'sent' }),
    ]);
    expect(IDENTITY_ASK_TEMPLATE_KEYS).toContain(asked[0]?.templateKey);
    expect(await parentNameConfirmPending(db.database, who)).toBe(false);
  });

  it('the open ask refused, then a confirm that never left Hale: the row still says what was refused', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const linq = fakeLinq([{ status: 403, landed: false }]);
    await find(linq, 'what should I call you?');
    await hold();
    vi.stubEnv('LINQ_API_KEY', '');

    await find(linq, 'can I call you Robin?', LATER);

    expect(await rows()).toEqual([
      expect.objectContaining({
        templateKey: PARENT_NAME_ASK_TEMPLATE_KEY,
        errorCode: 'http_403',
      }),
    ]);
  });

  it('accepted, then the process dies before its row: never asked again, and settled in a page', async () => {
    const linq = fakeLinq();
    const dying = vi.spyOn(db.database, 'transaction').mockRejectedValue(new Error('died'));
    await expect(find(linq, 'first words')).rejects.toThrow('died');
    dying.mockRestore();

    expect(await find(linq, 'new words', LATER)).toBe('already_asked');
    expect(linq.bubbles).toEqual(['first words']);

    // createdAt is the database's own clock, not the test's; pin it so the 24h
    // stranded window is measured from NOW and not from whenever CI runs.
    await db.database.update(schema.channelMessages).set({ createdAt: NOW });
    const pages: unknown[] = [];
    const settled = await settleStrandedParentSends(db.database, {
      now: LATER,
      pager: {
        async page(page) {
          pages.push(page);
          return 'paged';
        },
      },
      groupTemplateKeys: [],
      parentTemplateKeys: [PARENT_NAME_ASK_TEMPLATE_KEY, PARENT_NAME_CONFIRM_TEMPLATE_KEY],
    });
    expect(settled).toBe(1);
    expect(pages).toEqual([
      {
        site: 'parent_send_unsent',
        facts: { surface: 'one_to_one', reason: 'not_confirmed' },
        count: 1,
      },
    ]);
    expect(await find(linq, 'third words', LATER)).toBe('already_asked');
  });

  it('taken by Linq and never delivered by the carrier: asked again, as main, under its own key', async () => {
    const linq = fakeLinq();
    await find(linq, 'first words');
    const [row] = await rows();
    await db.database
      .update(schema.channelMessages)
      .set({ status: 'failed', errorCode: '4001' })
      .where(eq(schema.channelMessages.id, row?.id ?? ''));

    expect(await find(linq, 'new words', LATER)).toBe('ask');

    expect(linq.keys()).toEqual([key(), key(1)]);
    expect(linq.bubbles).toEqual(['first words', 'new words']);
  });

  it('with the flag off, as main: an unclear ask is asked again as a second bubble', async () => {
    vi.stubEnv(FLAG, 'false');
    const linq = fakeLinq([linqTimeout(true)]);

    await expect(find(linq, 'first words')).rejects.toThrow('timeout');
    expect(await find(linq, 'new words', LATER)).toBe('ask');

    expect(linq.bubbles).toEqual(['first words', 'new words']);
  });
});

describe('whose copy of the record has it', () => {
  const said = async (actorUserId: string) =>
    (await assembleFamilyExport(db.database, who.familyId, { actorUserId })).trail.map(
      (entry) => entry.summary,
    );

  async function otherAdult() {
    const [user] = await db.database
      .insert(schema.users)
      .values({ externalAuthId: `sms:${who.familyId}:other`, name: 'Other' })
      .returning({ id: schema.users.id });
    const userId = user?.id ?? '';
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId: who.familyId, userId, role: 'co_parent' });
    return userId;
  }

  it.each([
    ['accepted', undefined, 'first words', 'Hale asked what to call you'],
    ['refused', { status: 403, landed: false }, 'first words', 'Hale could not send a text'],
    ['unclear', linqTimeout(true), 'first words', 'Hale could not send a text'],
    [
      'garbled',
      undefined,
      'first \uFFFD\uFFFD words',
      'Hale held back a message that came out garbled',
    ],
  ] as Array<[string, LinqFault | undefined, string, string]>)(
    "%s: the asked parent's own copy has it, and the other adult's has nothing of it",
    async (_n, fault, body, sentence) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.stubEnv(AUDIT_LOG_AUDIENCE_ENABLED_ENV, 'true');
      const other = await otherAdult();

      await find(fakeLinq(fault ? [fault] : []), body);

      expect(await said(who.parentUserId)).toEqual([sentence]);
      // The control: a family row, which the other adult's copy does show.
      expect(await said(other)).toEqual(['you exported a copy of your data']);
    },
  );
});

describe('the name ask in onboarding', () => {
  const ask = (linq: { fetch: typeof fetch }) =>
    maybeSendParentCallName(db.database, { ...who, isWin: true, language: null }, async () => {
      await sendLinqChatMessage({ chatId: 'chat-1to1', text: 'first words', fetch: linq.fetch });
      return true;
    });

  it.each(UNCLEAR)('unclear (%s): no later find asks again, and it pages', async (_n, fault) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const linq = fakeLinq([fault]);

    await expect(ask(linq)).rejects.toThrow('linq send failed');

    expect(await find(linq, 'new words', LATER)).toBe('already_asked');
    expect(linq.bubbles).toEqual(['first words']);
    expect(await audits('parent_send_unsent')).toHaveLength(1);
    expect(await parentNameConfirmPending(db.database, who)).toBe(false);
    expect(error.mock.calls.map(([line]) => line?.page)).toContain('parent_send_unsent');
  });

  it('a find refused earlier, then unclear in onboarding: it ends, and no later find asks again', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const linq = fakeLinq([{ status: 403, landed: false }, linqTimeout(true)]);
    expect(await find(linq, 'find words')).toBe('ask');
    await expect(ask(linq)).rejects.toThrow('linq send failed');

    expect(await find(linq, 'third words', LATER)).toBe('already_asked');

    expect(linq.bubbles).toEqual(['first words']);
    expect(linq.posts).toHaveLength(2);
    expect(await rows()).toEqual([
      expect.objectContaining({ status: 'failed', errorCode: 'unconfirmed:timeout' }),
    ]);
    const failures = (await audits('parent_send_unsent')).map(
      (row) => (row.after as { failure: string }).failure,
    );
    expect(failures.sort()).toEqual(['not_confirmed', 'send_refused']);
    expect(error.mock.calls.map(([line]) => line?.page)).toContain('parent_send_unsent');
  });

  it('refused: the next find asks once', async () => {
    const linq = fakeLinq([{ status: 400, landed: false }]);

    await expect(ask(linq)).rejects.toThrow('linq send failed');

    expect(await find(linq, 'new words', LATER)).toBe('ask');
    expect(linq.bubbles).toEqual(['new words']);
  });

  it('with the flag off, as main: an unclear ask leaves the next find to ask again', async () => {
    vi.stubEnv(FLAG, 'false');
    const linq = fakeLinq([linqTimeout(true)]);

    await expect(ask(linq)).rejects.toThrow('linq send failed');

    expect(await find(linq, 'new words', LATER)).toBe('ask');
    expect(linq.bubbles).toEqual(['first words', 'new words']);
  });
});
