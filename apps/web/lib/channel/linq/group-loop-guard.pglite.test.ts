import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import type { OpsPage } from '~/lib/monitoring/failure-page';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import {
  GROUP_LOOP_GUARD_CAP_DEFAULT,
  type GroupLoopGuardVerdict,
  checkGroupLoopGuard,
  checkGroupLoopGuardSignal,
  countGroupReplies,
  groupLoopGuardCap,
  groupSpeakerOf,
  noteGroupLoopGuardTrip,
  noteGroupLoopGuardUnread,
} from './group-loop-guard';

/**
 * VIL-728, VIL-767 · the loop guard against the real migrated schema. Hale's "replies" here
 * are the count the door adds after each unseated turn; the guard reads only who spoke and
 * how much Hale answered, so no model and no message text is involved anywhere in this file.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const HALE = '+14165550100';
const MEI = '+14165550111';
const TOM = '+14165550112';
const ADA = '+14165550121';
const BOT = '+14165550199';
const NEWCOMER = '+14165550188';
const OTHER_PARENT = '+14165550177';
const CHAT = 'chat-loop-guard';
const NOW = new Date('2026-11-20T15:00:00.000Z');

let db: TestDb;
let clock = NOW;

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  clock = NOW;
  vi.setSystemTime(clock);
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv('LINQ_FROM_E164', HALE);
  vi.stubEnv('GROUP_LOOP_GUARD_ENABLED', 'true');
  vi.stubEnv('GROUP_LOOP_GUARD_CAP', '');
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  process.env.APP_ENCRYPTION_KEY = KEY;
  await db.exec(
    'truncate table linq_group_loop_guards, linq_shared_group_people, linq_multi_family_joins, linq_multi_family_members, linq_group_members, linq_group_rosters, audit_log, channel_messages, families, users cascade',
  );
});

function tick(ms = 3_000): Date {
  clock = new Date(clock.getTime() + ms);
  vi.setSystemTime(clock);
  return clock;
}

async function seedParent(
  phone: string,
  name: string,
  options: { familyId?: string; revoked?: boolean; role?: 'co_parent' | 'nanny' } = {},
): Promise<{ familyId: string; userId: string }> {
  let familyId = options.familyId;
  if (!familyId) {
    const [family] = await db.database
      .insert(schema.families)
      .values({ displayName: name, provinceOrState: 'ON' })
      .returning({ id: schema.families.id });
    familyId = family?.id as string;
  }
  const [user] = await db.database
    .insert(schema.users)
    .values({ externalAuthId: `imessage:${name}`, name })
    .returning({ id: schema.users.id });
  const userId = user?.id as string;
  await db.database.insert(schema.familyMembers).values({
    familyId,
    userId,
    role: options.role ?? (options.familyId ? 'co_parent' : 'primary_parent'),
  });
  await db.database.insert(schema.parentChannels).values({
    userId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: NOW,
    ...(options.revoked ? { revokedAt: NOW } : {}),
  });
  return { familyId, userId };
}

function guard(senderHandle: string, chatId = CHAT): Promise<GroupLoopGuardVerdict> {
  return checkGroupLoopGuard(db.database, { chatId, senderHandle, now: clock });
}

function signal(senderHandle: string, chatId = CHAT): Promise<GroupLoopGuardVerdict> {
  return checkGroupLoopGuardSignal(db.database, { chatId, senderHandle, now: clock });
}

async function holdsChat(owner: { familyId: string }, chatId = CHAT): Promise<void> {
  await db.database
    .update(schema.families)
    .set({ linqGroupChatId: chatId })
    .where(eq(schema.families.id, owner.familyId));
}

/** A household with both parents' group: the family holds the chat. */
async function seedHome() {
  const mei = await seedParent(MEI, 'Mei');
  await holdsChat(mei);
  return mei;
}

async function seat(owner: { familyId: string }, userId: string, phone: string, removed = false) {
  await db.database.insert(schema.linqGroupMembers).values({
    familyId: owner.familyId,
    chatId: CHAT,
    userId,
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    role: 'other_family',
    ...(removed ? { removedAt: NOW } : {}),
  });
}

/** Hale answers the turn this verdict let through, with `replies` messages. */
async function haleAnswers(verdict: GroupLoopGuardVerdict, replies = 1): Promise<void> {
  if (verdict.verdict !== 'open' || !verdict.run) throw new Error('nothing to count onto');
  await countGroupReplies(db.database, { chatId: CHAT, run: verdict.run, replies, now: clock });
}

async function guardRows() {
  return db.database.select().from(schema.linqGroupLoopGuards);
}

/**
 * The echo bot: it answers every Hale line `everyMs` later, and Hale answers every bot line
 * the guard lets through. Returns how many times Hale answered and what the guard said.
 */
async function echoBot(
  botTurns: number,
  everyMs = 1_000,
): Promise<{ haleAnswered: number; verdicts: GroupLoopGuardVerdict[] }> {
  let haleAnswered = 0;
  const verdicts: GroupLoopGuardVerdict[] = [];
  for (let turn = 0; turn < botTurns; turn += 1) {
    tick(everyMs);
    const verdict = await guard(BOT);
    verdicts.push(verdict);
    if (verdict.verdict !== 'open') continue;
    tick();
    await haleAnswers(verdict);
    haleAnswered += 1;
  }
  return { haleAnswered, verdicts };
}

/** A run at the cap: the next unseated message takes the chat quiet. */
async function runAtCap(): Promise<void> {
  tick();
  await haleAnswers(await guard(BOT), GROUP_LOOP_GUARD_CAP_DEFAULT);
}

describe('groupLoopGuardCap', () => {
  it('is the default when unset or blank', () => {
    expect(groupLoopGuardCap({})).toBe(GROUP_LOOP_GUARD_CAP_DEFAULT);
    expect(groupLoopGuardCap({ GROUP_LOOP_GUARD_CAP: '' })).toBe(GROUP_LOOP_GUARD_CAP_DEFAULT);
    expect(groupLoopGuardCap({ GROUP_LOOP_GUARD_CAP: '  ' })).toBe(GROUP_LOOP_GUARD_CAP_DEFAULT);
    expect(GROUP_LOOP_GUARD_CAP_DEFAULT).toBe(5);
  });

  it('takes a whole number from 1 to 50', () => {
    expect(groupLoopGuardCap({ GROUP_LOOP_GUARD_CAP: '1' })).toBe(1);
    expect(groupLoopGuardCap({ GROUP_LOOP_GUARD_CAP: '7' })).toBe(7);
    expect(groupLoopGuardCap({ GROUP_LOOP_GUARD_CAP: ' 7\n' })).toBe(7);
    expect(groupLoopGuardCap({ GROUP_LOOP_GUARD_CAP: '50' })).toBe(50);
  });

  it('is the default for anything else', () => {
    for (const raw of ['0', '51', '-3', '5.5', '05', '1e1', '0x10', 'five']) {
      expect(groupLoopGuardCap({ GROUP_LOOP_GUARD_CAP: raw })).toBe(GROUP_LOOP_GUARD_CAP_DEFAULT);
    }
  });
});

describe('groupSpeakerOf', () => {
  const speaker = (handle: string, chatId = CHAT) => groupSpeakerOf(db.database, chatId, handle);

  it('is a person for a parent or co-parent of the family that holds this chat', async () => {
    const mei = await seedHome();
    await seedParent(TOM, 'Tom', { familyId: mei.familyId });
    expect(await speaker(MEI)).toBe('person');
    expect(await speaker(TOM)).toBe('person');
  });

  it('is unseated for a verified parent whose family does not hold this chat', async () => {
    await seedHome();
    await seedParent(OTHER_PARENT, 'Other');
    expect(await speaker(OTHER_PARENT)).toBe('unseated');
  });

  it('is unseated for an unknown number, an Apple ID email, and Hale’s own line', async () => {
    await seedHome();
    expect(await speaker(BOT)).toBe('unseated');
    expect(await speaker('helper@example.com')).toBe('unseated');
    expect(await speaker(HALE)).toBe('unseated');
  });

  it('is unseated for a revoked channel, the predicate the household door answers by', async () => {
    const mei = await seedParent(MEI, 'Mei', { revoked: true });
    await holdsChat(mei);
    expect(await speaker(MEI)).toBe('unseated');
  });

  it('is a person with a live seat in this chat, and not with a removed one or another chat’s', async () => {
    const mei = await seedHome();
    const ada = await seedParent(ADA, 'Ada');
    const tom = await seedParent(TOM, 'Tom');
    await seat(mei, ada.userId, ADA);
    await seat(mei, tom.userId, TOM, true);
    expect(await speaker(ADA)).toBe('person');
    expect(await speaker(ADA, 'chat-somewhere-else')).not.toBe('person');
    expect(await speaker(TOM)).toBe('unseated');
  });

  it('is a person with a live shared-group seat, and for a parent of a joined family', async () => {
    const mei = await seedParent(MEI, 'Mei');
    const ada = await seedParent(ADA, 'Ada');
    await db.database.insert(schema.linqMultiFamilyMembers).values({
      chatId: CHAT,
      familyId: mei.familyId,
      userId: mei.userId,
      phoneE164Encrypted: encryptString(MEI),
      phoneE164Hash: phoneBlindIndex(MEI),
      role: 'parent',
    });
    await db.database
      .insert(schema.linqMultiFamilyJoins)
      .values([
        { chatId: CHAT, familyId: ada.familyId, joinedByUserId: ada.userId, joinedAt: NOW },
      ]);
    expect(await speaker(MEI)).toBe('person');
    expect(await speaker(ADA)).toBe('person');
    await db.database
      .update(schema.linqMultiFamilyJoins)
      .set({ leftAt: NOW })
      .where(eq(schema.linqMultiFamilyJoins.familyId, ada.familyId));
    expect(await speaker(ADA)).not.toBe('person');
  });

  it('is a person for a known family Hale placed here, and never for a stranger placed here', async () => {
    const ada = await seedParent(ADA, 'Ada');
    await db.database.insert(schema.linqSharedGroupPeople).values([
      {
        chatId: CHAT,
        phoneE164Hash: phoneBlindIndex(ADA),
        familyId: ada.familyId,
        userId: ada.userId,
      },
      { chatId: CHAT, phoneE164Hash: phoneBlindIndex(BOT) },
    ]);
    expect(await speaker(ADA)).toBe('person');
    expect(await speaker(BOT)).toBe('unseated');
  });

  it('follows the household door for a family member who is not a parent', async () => {
    const mei = await seedHome();
    await seedParent(NEWCOMER, 'Nanny', { familyId: mei.familyId, role: 'nanny' });
    vi.stubEnv('LINQ_GROUP_MEMBERS_ENABLED', '');
    expect(await speaker(NEWCOMER)).toBe('person');
    vi.stubEnv('LINQ_GROUP_MEMBERS_ENABLED', 'true');
    expect(await speaker(NEWCOMER)).toBe('unseated');
  });

  it('is a parent in a chat no household holds, where nobody can be seated', async () => {
    await seedParent(MEI, 'Mei');
    expect(await speaker(MEI, 'chat-nobody-holds')).toBe('parent_unheld_chat');
    expect(await speaker(BOT, 'chat-nobody-holds')).toBe('unseated');
  });
});

describe('with GROUP_LOOP_GUARD_ENABLED off', () => {
  it('reads and writes nothing, for anything but exactly true', async () => {
    await seedHome();
    for (const value of ['', 'false', 'TRUE', 'true\n', '1', 'on']) {
      vi.stubEnv('GROUP_LOOP_GUARD_ENABLED', value);
      expect(await guard(BOT)).toEqual({ verdict: 'off' });
      expect(await guard(MEI)).toEqual({ verdict: 'off' });
      expect(await signal(BOT)).toEqual({ verdict: 'off' });
    }
    expect(await guardRows()).toEqual([]);
  });
});

describe('a bot in a family group (VIL-728 and VIL-767 acceptance)', () => {
  for (const [name, everyMs] of [
    ['an echo bot', 1_000],
    ['a bot that answers every 8 minutes', 8 * 60_000],
    ['a bot that answers once a day', 24 * 60 * 60_000],
  ] as const) {
    it(`${name} is stopped at the cap, and a seated person reopens the chat`, async () => {
      await seedHome();
      tick();
      expect(await guard(MEI)).toEqual({ verdict: 'person', resumed: false });

      const first = await echoBot(12, everyMs);
      expect(first.haleAnswered).toBe(GROUP_LOOP_GUARD_CAP_DEFAULT);
      expect(first.verdicts.slice(0, 5).map((v) => v.verdict)).toEqual(Array(5).fill('open'));
      expect(first.verdicts[5]).toEqual({
        verdict: 'quiet',
        tripped: true,
        haleSince: 5,
        cap: 5,
        run: expect.any(Date),
      });
      // Every later bot line is quiet, and only one message ever took the chat quiet.
      expect(first.verdicts.slice(6)).toEqual(
        Array(6).fill({
          verdict: 'quiet',
          tripped: false,
          haleSince: null,
          cap: 5,
          run: expect.any(Date),
        }),
      );

      tick(20_000);
      expect(await guard(MEI)).toEqual({ verdict: 'person', resumed: true });
      expect(await guardRows()).toEqual([]);

      // The bot gets the cap again, and no more.
      const second = await echoBot(9, everyMs);
      expect(second.haleAnswered).toBe(GROUP_LOOP_GUARD_CAP_DEFAULT);
      expect(second.verdicts.filter((v) => v.verdict === 'quiet' && v.tripped)).toHaveLength(1);
    });
  }

  it('a verified number that is not seated here cannot reopen it', async () => {
    await seedHome();
    await seedParent(OTHER_PARENT, 'Other');
    expect((await echoBot(6)).verdicts.at(-1)?.verdict).toBe('quiet');
    tick();
    expect((await guard(OTHER_PARENT)).verdict).toBe('quiet');
    expect((await guard(BOT)).verdict).toBe('quiet');
    expect(await guard(MEI)).toEqual({ verdict: 'person', resumed: true });
  });

  it('one chat going quiet never touches another family’s chat', async () => {
    await seedHome();
    await holdsChat(await seedParent(ADA, 'Ada'), 'chat-other-family');
    expect((await echoBot(6)).verdicts.at(-1)?.verdict).toBe('quiet');
    expect(await guard(BOT, 'chat-other-family')).toMatchObject({ verdict: 'open', haleSince: 0 });
  });

  it('honours GROUP_LOOP_GUARD_CAP', async () => {
    vi.stubEnv('GROUP_LOOP_GUARD_CAP', '2');
    await seedHome();
    const run = await echoBot(6);
    expect(run.haleAnswered).toBe(2);
    expect(run.verdicts[2]).toEqual({
      verdict: 'quiet',
      tripped: true,
      haleSince: 2,
      cap: 2,
      run: expect.any(Date),
    });
  });
});

describe('a group of people', () => {
  it('is never held, however much Hale says', async () => {
    const mei = await seedHome();
    await seedParent(TOM, 'Tom', { familyId: mei.familyId });
    const ada = await seedParent(ADA, 'Ada');
    await seat(mei, ada.userId, ADA);
    for (let i = 0; i < 30; i += 1) {
      tick();
      expect(await guard([MEI, TOM, ADA][i % 3] as string)).toEqual({
        verdict: 'person',
        resumed: false,
      });
    }
    expect(await guardRows()).toEqual([]);
  });

  it('a guest’s replies start again each time a person speaks', async () => {
    await seedHome();
    for (let i = 0; i < 10; i += 1) {
      tick();
      const verdict = await guard(NEWCOMER);
      expect(verdict).toMatchObject({ verdict: 'open', haleSince: 0 });
      await haleAnswers(verdict, 3);
      tick();
      await guard(MEI);
    }
  });
});

describe('what counts toward the cap', () => {
  it('a reply of several messages counts each one', async () => {
    await seedHome();
    tick();
    await haleAnswers(await guard(BOT), 3);
    expect(await guard(BOT)).toMatchObject({ verdict: 'open', haleSince: 3, cap: 5 });
  });

  it('not an answer whose run a person closed while Hale was writing it', async () => {
    await seedHome();
    tick();
    const before = await guard(BOT);
    tick();
    await guard(MEI);
    tick();
    const after = await guard(BOT);
    await haleAnswers(before, 5);
    expect(await guard(BOT)).toMatchObject({ verdict: 'open', haleSince: 0 });
    await haleAnswers(after, 1);
    expect(await guard(BOT)).toMatchObject({ verdict: 'open', haleSince: 1 });
  });

  it('nothing in a parent’s turn in a chat no household holds', async () => {
    await seedParent(MEI, 'Mei');
    expect(await guard(MEI, 'chat-unheld')).toEqual({
      verdict: 'open',
      haleSince: 0,
      cap: 5,
      run: null,
    });
    expect(await guardRows()).toEqual([]);
  });
});

describe('tapbacks and poll votes', () => {
  it('an unseated one opens a run in a household’s chat, and is held at the cap', async () => {
    await seedHome();
    tick();
    const first = await signal(BOT);
    expect(first).toMatchObject({ verdict: 'open', haleSince: 0 });
    await haleAnswers(first, 5);
    expect(await signal(BOT)).toEqual({
      verdict: 'quiet',
      tripped: true,
      haleSince: 5,
      cap: 5,
      run: expect.any(Date),
    });
    expect((await guard(BOT)).verdict).toBe('quiet');
  });

  it('never guards a chat no household holds, which is what a 1:1 is', async () => {
    await seedHome();
    expect(await signal(BOT, 'chat-one-to-one')).toEqual({ verdict: 'not_group' });
    expect(await signal(MEI, 'chat-one-to-one')).toEqual({ verdict: 'not_group' });
    expect(await guardRows()).toEqual([]);
  });

  it('a seated person’s is never held, and does not end a run', async () => {
    await seedHome();
    await echoBot(6);
    tick();
    expect(await signal(MEI)).toEqual({ verdict: 'person', resumed: false });
    expect((await guard(BOT)).verdict).toBe('quiet');
  });
});

describe('the trip', () => {
  it('takes the chat quiet exactly once when bot messages race', async () => {
    await seedHome();
    await runAtCap();
    tick();
    const raced = await Promise.all([guard(BOT), guard(BOT), guard(BOT)]);
    expect(raced.every((v) => v.verdict === 'quiet')).toBe(true);
    expect(raced.filter((v) => v.verdict === 'quiet' && v.tripped)).toHaveLength(1);
  });

  it('does not mute a run a person opened while the count was in flight', async () => {
    await seedHome();
    await runAtCap();
    tick();
    const verdict = await checkGroupLoopGuard(
      db.database,
      { chatId: CHAT, senderHandle: BOT, now: clock },
      process.env,
      {
        beforeQuiet: async () => {
          await guard(MEI);
          tick();
          await guard(BOT);
        },
      },
    );
    expect(verdict).toMatchObject({ verdict: 'open', haleSince: 0, cap: 5 });
    const [row] = await guardRows();
    expect(row?.quietSince).toBeNull();
  });

  it('audits every household in the chat and pages #ops once, with counts only', async () => {
    const mei = await seedParent(MEI, 'Mei');
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: CHAT })
      .where(eq(schema.families.id, mei.familyId));
    const ada = await seedParent(ADA, 'Ada');
    await db.database.insert(schema.linqSharedGroupPeople).values({
      chatId: CHAT,
      phoneE164Hash: phoneBlindIndex(ADA),
      familyId: ada.familyId,
      userId: ada.userId,
    });
    const pages: OpsPage[] = [];
    const trip = await noteGroupLoopGuardTrip(
      db.database,
      { chatId: CHAT, haleSince: 5, cap: 5, run: NOW },
      {
        page: async (page) => {
          pages.push(page);
          return 'paged';
        },
      },
    );
    expect(trip).toEqual({ audited: 2, auditFailed: false, page: 'paged' });
    expect(pages).toEqual([{ site: 'group_loop_guard_tripped', facts: {}, count: 5 }]);

    const rows = await db.database
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'linq_group_loop_guard_quiet'));
    expect(rows.map((row) => row.familyId).sort()).toEqual([mei.familyId, ada.familyId].sort());
    for (const row of rows) {
      expect(row).toMatchObject({
        actor: 'system',
        targetTable: 'linq_group_loop_guards',
        after: { haleSince: 5, cap: 5, run: NOW.toISOString() },
      });
      const after = row.after as { chatKey?: string };
      expect(after.chatKey).toEqual(expect.any(String));
      expect(row.targetId).toBe(after.chatKey);
      expect(row.targetId).not.toBe(CHAT);
    }
    const written = JSON.stringify(rows);
    for (const phone of [MEI, ADA, BOT]) expect(written).not.toContain(phone);
    expect(written).not.toContain(CHAT);
  });

  it('audits a run once however often it is reported, and the next run again (VIL-816)', async () => {
    await seedHome();
    const note = (run: Date) =>
      noteGroupLoopGuardTrip(
        db.database,
        { chatId: CHAT, haleSince: 5, cap: 5, run },
        { page: async () => 'paged' },
      );
    expect((await note(NOW)).audited).toBe(1);
    expect((await note(NOW)).audited).toBe(0);
    expect((await note(new Date(NOW.getTime() + 60_000))).audited).toBe(1);
  });

  it('a chat no household has claimed audits nobody and still pages', async () => {
    const trip = await noteGroupLoopGuardTrip(
      db.database,
      { chatId: CHAT, haleSince: 5, cap: 5, run: NOW },
      { page: async () => 'paged' },
    );
    expect(trip).toEqual({ audited: 0, auditFailed: false, page: 'paged' });
  });

  it('names a page that throws, and the chat stays quiet', async () => {
    await seedHome();
    const run = await echoBot(6);
    expect(run.verdicts[5]).toMatchObject({ verdict: 'quiet', tripped: true });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const trip = await noteGroupLoopGuardTrip(
      db.database,
      { chatId: CHAT, haleSince: 5, cap: 5, run: (run.verdicts[5] as { run: Date }).run },
      {
        page: async () => {
          throw new Error('slack down');
        },
      },
    );
    error.mockRestore();
    expect(trip.page).toBe('page_threw');
    tick();
    expect(await guard(BOT)).toEqual({
      verdict: 'quiet',
      tripped: false,
      haleSince: null,
      cap: 5,
      run: expect.any(Date),
    });
  });

  it('leaves the chat open when its audit row is refused, and the next message trips it', async () => {
    const mei = await seedHome();
    await runAtCap();
    await db.exec(`
      create function refuse_guard_audit() returns trigger language plpgsql as $$
      begin
        if new.action_taken = 'linq_group_loop_guard_quiet' then
          raise exception 'audit down';
        end if;
        return new;
      end $$;
      create trigger refuse_guard_audit before insert on audit_log
        for each row execute function refuse_guard_audit();
    `);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      tick();
      expect(await guard(BOT)).toMatchObject({ verdict: 'quiet', tripped: false });
      expect((await guardRows())[0]?.quietSince).toBeNull();
    } finally {
      error.mockRestore();
      await db.exec(`
        drop trigger refuse_guard_audit on audit_log;
        drop function refuse_guard_audit();
      `);
    }
    tick();
    expect(await guard(BOT)).toEqual({
      verdict: 'quiet',
      tripped: true,
      haleSince: 5,
      cap: 5,
      run: expect.any(Date),
    });
    const audits = await db.database
      .select({ familyId: schema.auditLog.familyId })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'linq_group_loop_guard_quiet'));
    expect(audits).toEqual([{ familyId: mei.familyId }]);
  });
});

describe('the page for a guard that cannot read', () => {
  it('carries no facts, and a page that throws is named', async () => {
    const pages: OpsPage[] = [];
    expect(
      await noteGroupLoopGuardUnread(db.database, {
        page: async (page) => {
          pages.push(page);
          return 'paged';
        },
      }),
    ).toBe('paged');
    expect(pages).toEqual([{ site: 'group_loop_guard_unread', facts: {} }]);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(
      await noteGroupLoopGuardUnread(db.database, {
        page: async () => {
          throw new Error('slack down');
        },
      }),
    ).toBe('page_threw');
    error.mockRestore();
  });
});
