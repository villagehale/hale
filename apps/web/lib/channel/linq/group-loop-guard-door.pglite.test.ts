import { createHmac } from 'node:crypto';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeRadar,
  fakeSilentAnswerComposer,
} from '~/lib/channel/intake/fakes';
import { setSharedOptOutReader } from '~/lib/channel/intake/opt-out-reader';
import { scriptedOptOutReader } from '~/lib/channel/intake/scripted-opt-out-reader.fixture';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import type { OpsPage } from '~/lib/monitoring/failure-page';
import { PostgresRateLimiter } from '~/lib/rate-limit/postgres';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { GROUP_LOOP_GUARD_CAP_DEFAULT } from './group-loop-guard';
import { fakeGroupOnboardingComposer } from './group-onboarding-voice-fake';
import type { GroupTurnReader, GroupTurnReading } from './group-turn-reader';
import { handleLinqInboundRequest } from './inbound';
import type { ListChatHandles } from './roster';
import type { SharedGroupReader } from './shared-group-reading';
import { fakeSharedGroupComposer } from './shared-group-voice-fake';

/**
 * VIL-728, VIL-767 · the loop guard at the real Linq door, signed webhook in, Linq send out.
 *
 * The echo bot is a number nobody verified that repeats every line Hale posts, at once.
 * The model seams are the door's own test seams: the shared-group reader is scripted to
 * read every message as a question for Hale (chosen by the test, never by the words), and
 * the composer writes a numbered line. Neither judges anything the guard decides on: the
 * guard reads who spoke and how many Hale lines answered them, never a message.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const SECRET_BYTES = Buffer.alloc(32, 9);
const HALE = '+14165550100';
const MEI = '+14165550111';
const ADA = '+14165550121';
const BOT = '+14165550199';
const OTHER_PARENT = '+14165550177';
const CHAT = 'chat-shared-loop';
const HOME_CHAT = 'chat-family-loop';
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
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_WEBHOOK_SECRET', `whsec_${SECRET_BYTES.toString('base64')}`);
  vi.stubEnv('LINQ_MULTI_FAMILY_GROUPS_ENABLED', 'true');
  vi.stubEnv('GROUP_LOOP_GUARD_ENABLED', 'true');
  vi.stubEnv('GROUP_LOOP_GUARD_CAP', '');
  // Paths that would read the same message first, or call a model this file does not
  // script. Set off explicitly: the all-flags-on CI job turns every default-off flag on.
  for (const name of [
    'LINQ_GROUP_PLAN_RSVP_ENABLED',
    'LINQ_GROUP_POLLS_ENABLED',
    'GROUP_POLLS_ENABLED',
    'GROUP_LINK_CARDS_ENABLED',
    'GROUP_PRIVATE_QUESTION_ENABLED',
    'GROUP_SHARED_LISTS_ENABLED',
    'GROUP_BRING_LIST_ENABLED',
    'LINQ_GROUP_COMMON_TIME_ENABLED',
    'LINQ_GROUP_ONBOARDING_V2_ENABLED',
    'LINQ_GROUP_TURN_AI_ENABLED',
    'LINQ_GROUP_MEMBERS_ENABLED',
    'LINQ_GROUP_CARPOOL_ENABLED',
    'GROUP_CARPOOL_ENABLED',
    'LINQ_GROUP_REMINDERS_ENABLED',
    'COPARENT_DUTY_ASKS_ENABLED',
    'SOCIAL_WATCHLIST',
  ]) {
    vi.stubEnv(name, '');
  }
  vi.stubEnv('SECRET_SANTA', 'false');
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  process.env.APP_ENCRYPTION_KEY = KEY;
  await db.exec(
    'truncate table linq_group_loop_guards, linq_shared_group_people, linq_multi_family_joins, linq_multi_family_members, linq_multi_family_ledger, linq_group_members, linq_group_rosters, linq_poll_options, audit_log, channel_messages, rate_limits, families, users cascade',
  );
});

function tick(ms = 2_000): void {
  clock = new Date(clock.getTime() + ms);
  vi.setSystemTime(clock);
}

async function seedParent(
  phone: string,
  name: string,
): Promise<{ familyId: string; userId: string }> {
  const [family] = await db.database
    .insert(schema.families)
    .values({ displayName: name, provinceOrState: 'ON' })
    .returning({ id: schema.families.id });
  const familyId = family?.id as string;
  const [user] = await db.database
    .insert(schema.users)
    .values({ externalAuthId: `imessage:${name}`, name })
    .returning({ id: schema.users.id });
  const userId = user?.id as string;
  await db.database
    .insert(schema.familyMembers)
    .values({ familyId, userId, role: 'primary_parent' });
  await db.database.insert(schema.parentChannels).values({
    userId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: NOW,
  });
  return { familyId, userId };
}

/** Two families in one chat, the first joined, so even a guest's question has a host. */
async function seedSharedChat() {
  const mei = await seedParent(MEI, 'Mei');
  const ada = await seedParent(ADA, 'Ada');
  await db.database.insert(schema.linqMultiFamilyJoins).values({
    chatId: CHAT,
    familyId: mei.familyId,
    joinedByUserId: mei.userId,
    joinedAt: NOW,
  });
  return { mei, ada };
}

let delivery = 0;

function signed(body: unknown): Request {
  delivery += 1;
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(clock.getTime() / 1000));
  const id = `evt_loop_${delivery}`;
  const mac = createHmac('sha256', SECRET_BYTES).update(`${id}.${ts}.${raw}`).digest('base64');
  return new Request('https://app.villagehale.com/api/channels/linq/inbound?version=2026-02-03', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': ts,
      'webhook-signature': `v1,${mac}`,
    },
    body: raw,
  });
}

function groupText(sender: string, text: string, chatId = CHAT) {
  return {
    api_version: 'v3',
    webhook_version: '2026-02-03',
    event_type: 'message.received',
    event_id: `evt_loop_msg_${delivery + 1}`,
    created_at: clock.toISOString(),
    data: {
      chat: { id: chatId, is_group: true },
      id: `in-${delivery + 1}`,
      direction: 'inbound',
      sender_handle: { handle: sender, is_me: false },
      parts: [{ type: 'text', value: text }],
      sent_at: clock.toISOString(),
      service: 'iMessage',
    },
  };
}

function groupReaction(sender: string, chatId = CHAT) {
  return {
    api_version: 'v3',
    webhook_version: '2026-02-03',
    event_type: 'reaction.added',
    event_id: `evt_loop_react_${delivery + 1}`,
    created_at: clock.toISOString(),
    data: {
      chat_id: chatId,
      message_id: `out-react-${delivery + 1}`,
      reaction_type: 'love',
      sender_handle: { handle: sender, is_me: false },
    },
  };
}

function groupVote(sender: string, optionId: string, chatId = CHAT) {
  return {
    ...groupReaction(sender, chatId),
    event_type: 'poll.vote.added',
    data: {
      chat_id: chatId,
      message_id: `out-poll-${delivery + 1}`,
      option_id: optionId,
      sender_handle: { handle: sender, is_me: false },
    },
  };
}

function door(present: readonly string[] = [MEI, ADA, BOT]) {
  const sends: string[] = [];
  const reads: string[] = [];
  const pages: OpsPage[] = [];
  const outcomes: string[] = [];
  const warned: unknown[] = [];
  let line = 0;
  const reader: SharedGroupReader = {
    async read(input) {
      reads.push(input.text);
      return {
        intent: 'question',
        role: 'unclear',
        familyLabel: null,
        kidName: null,
        confidence: 'high',
      } as Awaited<ReturnType<SharedGroupReader['read']>>;
    },
  };
  const listHandles: ListChatHandles = async () => ({
    status: 'ok',
    handles: [...present],
    isGroup: true,
  });
  const deps = {
    database: db.database,
    intake: () => {
      throw new Error('no 1:1 intake runs in this file');
    },
    enqueue: async () => {
      throw new Error('a shared-group turn queues nothing');
    },
    log: {
      info: () => {},
      warn: (fields: unknown) => {
        warned.push(fields);
      },
      error: () => {},
    },
    countOutcome: async (outcome: string) => {
      outcomes.push(outcome);
    },
    now: () => clock,
    listChatHandles: listHandles,
    sharedGroupReader: reader,
    sharedGroupVoice: fakeSharedGroupComposer({
      body: () => {
        line += 1;
        return `Hale line ${line}`;
      },
    }),
    privateAsideModel: { read: async () => [], draft: async () => null },
    groupLoopGuardPage: async (page: OpsPage) => {
      pages.push(page);
      return 'paged' as const;
    },
    sendGroupText: async (input: { chatId: string; text: string }) => {
      sends.push(input.text);
      return { providerMessageId: `out-${sends.length}` };
    },
  } as unknown as Parameters<typeof handleLinqInboundRequest>[1];
  return { deps, sends, reads, pages, outcomes, warned };
}

async function post(
  deps: Parameters<typeof handleLinqInboundRequest>[1],
  sender: string,
  text: string,
  chatId = CHAT,
): Promise<string> {
  const response = await handleLinqInboundRequest(signed(groupText(sender, text, chatId)), deps);
  expect(response.status).toBe(200);
  return ((await response.json()) as { outcome: string }).outcome;
}

async function signal(
  deps: Parameters<typeof handleLinqInboundRequest>[1],
  body: unknown,
): Promise<string> {
  const response = await handleLinqInboundRequest(signed(body), deps);
  expect(response.status).toBe(200);
  return ((await response.json()) as { outcome: string }).outcome;
}

/**
 * The bot repeats Hale's newest line `turns` times, `everyMs` after it (at once by default).
 * Returns each door outcome.
 */
async function echo(
  wire: ReturnType<typeof door>,
  turns: number,
  everyMs = 1_500,
): Promise<{ outcomes: string[]; haleAnswered: number }> {
  const outcomes: string[] = [];
  const before = wire.sends.length;
  for (let turn = 0; turn < turns; turn += 1) {
    tick(everyMs);
    outcomes.push(await post(wire.deps, BOT, wire.sends.at(-1) ?? 'hello'));
  }
  return { outcomes, haleAnswered: wire.sends.length - before };
}

async function guardAudits() {
  return db.database
    .select({ familyId: schema.auditLog.familyId, after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(eq(schema.auditLog.actionTaken, 'linq_group_loop_guard_quiet'));
}

describe('an echo bot in a shared group, at the door (VIL-728 acceptance)', () => {
  it('Hale stops after the cap, sends nothing about it, and a person speaking resumes it', async () => {
    const { mei, ada } = await seedSharedChat();
    const wire = door();

    tick();
    expect(await post(wire.deps, MEI, 'Hale, who is bringing snacks on Saturday?')).toBe(
      'shared_reply',
    );
    expect(wire.sends).toEqual(['Hale line 1']);

    const first = await echo(wire, 10);
    expect(first.haleAnswered).toBe(GROUP_LOOP_GUARD_CAP_DEFAULT);
    expect(first.outcomes.slice(0, 5)).toEqual(Array(5).fill('shared_reply'));
    expect(first.outcomes.slice(5)).toEqual(Array(5).fill('group_loop_guard_quiet'));
    // Quiet means quiet: no line about it, and no model read of what the bot said.
    expect(wire.sends).toHaveLength(1 + GROUP_LOOP_GUARD_CAP_DEFAULT);
    expect(wire.reads).toHaveLength(1 + GROUP_LOOP_GUARD_CAP_DEFAULT);
    expect(wire.outcomes.filter((o) => o === 'rate_limited')).toHaveLength(5);

    // The ops event, once: an internal audit row per household and one page, counts only.
    expect(wire.pages).toEqual([{ site: 'group_loop_guard_tripped', facts: {}, count: 5 }]);
    expect((await guardAudits()).map((row) => row.familyId).sort()).toEqual(
      [mei.familyId, ada.familyId].sort(),
    );
    expect(wire.warned).toContainEqual(
      expect.objectContaining({ outcome: 'group_loop_guard_tripped', haleSince: 5, cap: 5 }),
    );

    // A person speaks: Hale answers them, and the bot can be answered again, up to the cap.
    tick(30_000);
    expect(await post(wire.deps, ADA, 'Hale, what time does it start?')).toBe('shared_reply');
    const second = await echo(wire, 8);
    expect(second.haleAnswered).toBe(GROUP_LOOP_GUARD_CAP_DEFAULT);
    expect(second.outcomes.at(-1)).toBe('group_loop_guard_quiet');
    expect(wire.pages).toHaveLength(2);
    // Two events, two rows per household (VIL-816), and the messages held after each trip
    // wrote none of their own.
    const audits = await guardAudits();
    expect(audits.map((row) => row.familyId).sort()).toEqual(
      [mei.familyId, mei.familyId, ada.familyId, ada.familyId].sort(),
    );
    const runs = new Set(audits.map((row) => (row.after as { run: string }).run));
    expect(runs.size).toBe(2);
  });

  it('with the flag off, Hale keeps answering the bot exactly as it does today', async () => {
    vi.stubEnv('GROUP_LOOP_GUARD_ENABLED', '');
    await seedSharedChat();
    const wire = door();

    tick();
    expect(await post(wire.deps, MEI, 'Hale, who is bringing snacks on Saturday?')).toBe(
      'shared_reply',
    );
    const run = await echo(wire, 10);
    expect(run.haleAnswered).toBe(10);
    expect(run.outcomes).toEqual(Array(10).fill('shared_reply'));
    expect(wire.pages).toEqual([]);
    expect(await guardAudits()).toEqual([]);
    expect(await db.database.select().from(schema.linqGroupLoopGuards)).toEqual([]);
  });

  it('a stop from the bot still goes on through a quiet chat', async () => {
    await seedSharedChat();
    const wire = door();
    tick();
    await post(wire.deps, MEI, 'Hale, who is bringing snacks on Saturday?');
    const run = await echo(wire, 6);
    expect(run.outcomes.at(-1)).toBe('group_loop_guard_quiet');

    tick();
    expect(await post(wire.deps, BOT, 'stop')).toBe('member_stopped');
    const [seat] = await db.database
      .select({ stoppedAt: schema.linqSharedGroupPeople.stoppedAt })
      .from(schema.linqSharedGroupPeople)
      .where(eq(schema.linqSharedGroupPeople.phoneE164Hash, phoneBlindIndex(BOT)));
    expect(seat?.stoppedAt).not.toBeNull();
  });
});

describe('a text in a quiet chat whose opt-out read failed (VIL-816)', () => {
  afterEach(() => setSharedOptOutReader(scriptedOptOutReader));

  async function quietChat() {
    await seedSharedChat();
    const wire = door();
    tick();
    await post(wire.deps, MEI, 'Hale, who is bringing snacks on Saturday?');
    expect((await echo(wire, 6)).outcomes.at(-1)).toBe('group_loop_guard_quiet');
    tick();
    return wire;
  }

  it('is held under its own name and counted apart, and nothing is sent', async () => {
    const wire = await quietChat();
    const before = { sends: wire.sends.length, reads: wire.reads.length };
    setSharedOptOutReader({ read: async () => null });
    for (const text of ['leave me alone', 'a text nobody can read', 'leave me alone']) {
      tick();
      expect(await post(wire.deps, BOT, text)).toBe('group_loop_guard_opt_out_unread');
    }
    expect(wire.sends).toHaveLength(before.sends);
    expect(wire.reads).toHaveLength(before.reads);
    expect(wire.outcomes.slice(-3)).toEqual(Array(3).fill('ignored'));
    expect(wire.warned).toContainEqual(
      expect.objectContaining({ outcome: 'group_loop_guard_opt_out_unread' }),
    );
  });

  it('the same words, once they can be read, stop Hale (control)', async () => {
    const wire = await quietChat();
    setSharedOptOutReader({ read: async () => null });
    await post(wire.deps, BOT, 'leave me alone');
    setSharedOptOutReader(scriptedOptOutReader);
    tick();
    expect(await post(wire.deps, BOT, 'leave me alone')).toBe('member_stopped');
  });

  it('a text that was read, and is no stop, is held as before (control)', async () => {
    const wire = await quietChat();
    expect(await post(wire.deps, BOT, 'snacks are on me')).toBe('group_loop_guard_quiet');
    expect(wire.outcomes.at(-1)).toBe('rate_limited');
  });

  it('a tapback has no text to read and is held as before', async () => {
    const wire = await quietChat();
    setSharedOptOutReader({ read: async () => null });
    expect(await signal(wire.deps, groupReaction(BOT))).toBe('group_loop_guard_quiet');
  });
});

describe('people talking with Hale in a shared group', () => {
  it('are never held, flag on, however much Hale says', async () => {
    await seedSharedChat();
    const wire = door();
    for (let i = 0; i < 12; i += 1) {
      tick(20_000);
      expect(await post(wire.deps, i % 2 === 0 ? MEI : ADA, `Hale, question ${i}?`)).toBe(
        'shared_reply',
      );
    }
    expect(wire.sends).toHaveLength(12);
    expect(wire.pages).toEqual([]);
    expect(await db.database.select().from(schema.linqGroupLoopGuards)).toEqual([]);
  });
});

describe('a quiet household group', () => {
  async function seedHousehold() {
    const home = await seedParent(MEI, 'Mei');
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: HOME_CHAT })
      .where(eq(schema.families.id, home.familyId));
    await db.database
      .insert(schema.linqGroupLoopGuards)
      .values({ chatId: HOME_CHAT, runStartedAt: NOW, quietSince: NOW, updatedAt: NOW });
    return home;
  }

  function householdDoor(reading: GroupTurnReading) {
    const wire = door([MEI]);
    const turnReads: string[] = [];
    const reader: GroupTurnReader = {
      async read(input) {
        turnReads.push(input.text);
        return reading;
      },
    };
    const voice = fakeGroupOnboardingComposer();
    const deps = {
      ...wire.deps,
      groupTurnReader: reader,
      groupVoice: voice,
    } as Parameters<typeof handleLinqInboundRequest>[1];
    return { ...wire, deps, turnReads, voice };
  }

  it('holds the bot before the roster, the turn reader or any line, and the parent reopens it', async () => {
    vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('LINQ_GROUP_TURN_AI_ENABLED', 'true');
    await seedHousehold();
    const wire = householdDoor('chatter');

    tick();
    expect(await post(wire.deps, BOT, 'Hale line 9', HOME_CHAT)).toBe('group_loop_guard_quiet');
    expect(wire.sends).toEqual([]);
    expect(wire.turnReads).toEqual([]);
    expect(wire.voice.calls).toEqual([]);
    expect(wire.pages).toEqual([]);

    tick();
    expect(await post(wire.deps, MEI, 'see you at pickup', HOME_CHAT)).toBe(
      'group_chatter_ignored',
    );
    expect(wire.turnReads).toEqual(['see you at pickup']);
    expect(await db.database.select().from(schema.linqGroupLoopGuards)).toEqual([]);
  });
});

async function guardRows() {
  return db.database.select().from(schema.linqGroupLoopGuards);
}

describe('a slow bot (VIL-767 gap 1)', () => {
  const SLOW_MS = 8 * 60_000;
  const VERY_SLOW_MS = 26 * 60 * 60_000;

  for (const [pace, everyMs] of [
    ['every 8 minutes', SLOW_MS],
    ['once a day', VERY_SLOW_MS],
  ] as const) {
    it(`answering ${pace} stops at the cap, and a seated person reopens the chat`, async () => {
      await seedSharedChat();
      const wire = door();
      tick();
      await post(wire.deps, MEI, 'Hale, who is bringing snacks on Saturday?');

      const run = await echo(wire, 9, everyMs);
      expect(run.outcomes).toEqual([
        ...Array(5).fill('shared_reply'),
        ...Array(4).fill('group_loop_guard_quiet'),
      ]);
      expect(run.haleAnswered).toBe(GROUP_LOOP_GUARD_CAP_DEFAULT);
      expect(wire.pages).toEqual([{ site: 'group_loop_guard_tripped', facts: {}, count: 5 }]);

      tick(everyMs);
      expect(await post(wire.deps, MEI, 'Hale, what time does it start?')).toBe('shared_reply');
      expect((await echo(wire, 2, everyMs)).haleAnswered).toBe(2);
    });
  }

  it('with the flag off is answered every time, as today', async () => {
    vi.stubEnv('GROUP_LOOP_GUARD_ENABLED', '');
    await seedSharedChat();
    const wire = door();
    tick();
    await post(wire.deps, MEI, 'Hale, who is bringing snacks on Saturday?');
    expect((await echo(wire, 9, SLOW_MS)).haleAnswered).toBe(9);
    expect(await guardRows()).toEqual([]);
  });
});

describe('what is not a reply to an unseated sender', () => {
  async function openRun() {
    const { mei } = await seedSharedChat();
    const wire = door();
    tick();
    await post(wire.deps, MEI, 'Hale, who is bringing snacks on Saturday?');
    expect(await echo(wire, 1)).toMatchObject({ haleAnswered: 1 });
    return { mei, wire };
  }

  it('reminders and other lines Hale sends on its own never add up to a quiet chat', async () => {
    const { mei, wire } = await openRun();
    for (let i = 0; i < 12; i += 1) {
      tick(1_000);
      await db.database.insert(schema.channelMessages).values({
        familyId: mei.familyId,
        parentUserId: mei.userId,
        channel: 'imessage',
        direction: 'out',
        category: i % 2 === 0 ? 'reminder' : 'reply',
        templateKey: 'group_reminder:test',
        providerMessageId: `own-${i}`,
        providerChatId: CHAT,
        status: 'sent',
        sentAt: clock,
      });
    }
    expect(await echo(wire, 1)).toMatchObject({ outcomes: ['shared_reply'], haleAnswered: 1 });
    expect((await guardRows())[0]?.haleReplies).toBe(2);
  });

  it('Hale answering a seated person’s tapbacks does not use up the guest’s replies', async () => {
    const { wire } = await openRun();
    for (let i = 0; i < 6; i += 1) {
      tick();
      expect(await signal(wire.deps, groupReaction(MEI))).toBe('shared_reply');
    }
    expect((await guardRows())[0]?.haleReplies).toBe(1);
    expect(await echo(wire, 1)).toMatchObject({ outcomes: ['shared_reply'], haleAnswered: 1 });
  });

  it('a turn Hale says nothing in is not a reply', async () => {
    const { wire } = await openRun();
    const silent = { ...wire.deps, sharedGroupVoice: fakeSharedGroupComposer({ body: () => '' }) };
    const before = wire.sends.length;
    for (let i = 0; i < 8; i += 1) {
      tick();
      expect(await post(silent, BOT, `chatter ${i}`)).not.toBe('group_loop_guard_quiet');
    }
    expect(wire.sends).toHaveLength(before);
    expect((await guardRows())[0]?.haleReplies).toBe(1);
  });

  it('a person who speaks while Hale is answering the bot closes that run for good', async () => {
    const { wire } = await openRun();
    let inner: string | null = null;
    const racing = {
      ...wire.deps,
      sendGroupText: async () => {
        if (inner === null) {
          inner = 'pending';
          inner = await post(wire.deps, MEI, 'Hale, what time does it start?');
        }
        return { providerMessageId: 'out-race' };
      },
    } as typeof wire.deps;
    tick();
    expect(await post(racing, BOT, 'Hale line again')).toBe('shared_reply');
    expect(inner).toBe('shared_reply');
    expect(await guardRows()).toEqual([]);
  });
});

describe('a busy group with people Hale does not know in it', () => {
  it('is never held while a seated person is in the conversation', async () => {
    await seedSharedChat();
    const wire = door();
    for (let i = 0; i < 12; i += 1) {
      for (const sender of [MEI, BOT, BOT, ADA, BOT]) {
        tick(5_000);
        expect(await post(wire.deps, sender, `Hale, question ${i}?`)).toBe('shared_reply');
      }
    }
    expect(wire.sends).toHaveLength(60);
    expect(wire.pages).toEqual([]);
    expect(await guardAudits()).toEqual([]);
    // Sixty signed door posts. The default 5s is the whole budget on a loaded shard.
  }, 20_000);

  it('several guests answered at once are each counted once', async () => {
    await seedSharedChat();
    const guests = ['+14165550141', '+14165550142', '+14165550143', '+14165550144'];
    const wire = door([MEI, ADA, ...guests]);
    tick();
    await post(wire.deps, MEI, 'Hale, who is bringing snacks on Saturday?');
    tick();
    const outcomes = await Promise.all(
      guests.map((guest) => post(wire.deps, guest, `Hale, from ${guest.slice(-2)}?`)),
    );
    expect(outcomes).toEqual(Array(4).fill('shared_reply'));
    expect((await guardRows())[0]?.haleReplies).toBe(4);
  });
});

describe('who reopens a quiet chat (VIL-767 gap 2)', () => {
  async function quietHousehold() {
    const home = await seedParent(MEI, 'Mei');
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: HOME_CHAT })
      .where(eq(schema.families.id, home.familyId));
    await db.database
      .insert(schema.linqGroupLoopGuards)
      .values({ chatId: HOME_CHAT, runStartedAt: NOW, quietSince: NOW, updatedAt: NOW });
    return home;
  }

  it('not a verified Hale number that is not seated in it, by text, tapback or vote', async () => {
    await quietHousehold();
    await seedParent(OTHER_PARENT, 'Other');
    const wire = door([MEI, OTHER_PARENT]);
    tick();
    expect(await post(wire.deps, OTHER_PARENT, 'Hale, are you there?', HOME_CHAT)).toBe(
      'group_loop_guard_quiet',
    );
    expect(await signal(wire.deps, groupReaction(OTHER_PARENT, HOME_CHAT))).toBe(
      'group_loop_guard_quiet',
    );
    expect(await signal(wire.deps, groupVote(OTHER_PARENT, 'option-1', HOME_CHAT))).toBe(
      'group_loop_guard_quiet',
    );
    expect(wire.sends).toEqual([]);
    expect((await guardRows())[0]?.quietSince).toEqual(NOW);
  });

  it('that same number is not quieted with the flag off', async () => {
    await quietHousehold();
    await seedParent(OTHER_PARENT, 'Other');
    vi.stubEnv('GROUP_LOOP_GUARD_ENABLED', '');
    const wire = door([MEI, OTHER_PARENT]);
    tick();
    expect(await post(wire.deps, OTHER_PARENT, 'Hale, are you there?', HOME_CHAT)).not.toBe(
      'group_loop_guard_quiet',
    );
    expect((await guardRows())[0]?.quietSince).toEqual(NOW);
  });

  it('a person seated in the chat does, and Hale answers the next unseated message', async () => {
    const home = await quietHousehold();
    const ada = await seedParent(ADA, 'Ada');
    await db.database.insert(schema.linqGroupMembers).values({
      familyId: home.familyId,
      chatId: HOME_CHAT,
      userId: ada.userId,
      phoneE164Encrypted: encryptString(ADA),
      phoneE164Hash: phoneBlindIndex(ADA),
      role: 'other_family',
    });
    const wire = door([MEI, ADA, BOT]);
    tick();
    await post(wire.deps, ADA, 'see you at pickup', HOME_CHAT);
    expect(await guardRows()).toEqual([]);
    tick();
    expect(await post(wire.deps, BOT, 'Hale line 9', HOME_CHAT)).not.toBe('group_loop_guard_quiet');
  });

  it('a Hale parent is not locked out of a chat no household holds', async () => {
    await seedParent(MEI, 'Mei');
    await db.database
      .insert(schema.linqGroupLoopGuards)
      .values({ chatId: 'chat-unheld', runStartedAt: NOW, quietSince: NOW, updatedAt: NOW });
    const wire = door([MEI, BOT]);
    tick();
    expect(await post(wire.deps, BOT, 'Hale line 9', 'chat-unheld')).toBe('group_loop_guard_quiet');
    expect(await post(wire.deps, MEI, 'hello', 'chat-unheld')).not.toBe('group_loop_guard_quiet');
  });
});

describe('tapbacks and poll votes (VIL-767 gap 3)', () => {
  it('a bot that only taps back is answered up to the cap and no further', async () => {
    await seedSharedChat();
    const wire = door();
    tick();
    await post(wire.deps, MEI, 'Hale, who is bringing snacks on Saturday?');
    const before = wire.sends.length;
    const outcomes: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      tick();
      outcomes.push(await signal(wire.deps, groupReaction(BOT)));
    }
    expect(outcomes).toEqual([
      ...Array(5).fill('shared_reply'),
      ...Array(3).fill('group_loop_guard_quiet'),
    ]);
    expect(wire.sends.length - before).toBe(5);
    expect(wire.pages).toEqual([{ site: 'group_loop_guard_tripped', facts: {}, count: 5 }]);
  });

  it('with the flag off every tapback is answered, as today', async () => {
    vi.stubEnv('GROUP_LOOP_GUARD_ENABLED', '');
    await seedSharedChat();
    const wire = door();
    tick();
    await post(wire.deps, MEI, 'Hale, who is bringing snacks on Saturday?');
    for (let i = 0; i < 8; i += 1) {
      tick();
      expect(await signal(wire.deps, groupReaction(BOT))).toBe('shared_reply');
    }
    expect(await guardRows()).toEqual([]);
  });

  it('a chat quiet from texts holds tapbacks and votes before any read or send', async () => {
    await seedSharedChat();
    const wire = door();
    tick();
    await post(wire.deps, MEI, 'Hale, who is bringing snacks on Saturday?');
    expect((await echo(wire, 6)).outcomes.at(-1)).toBe('group_loop_guard_quiet');
    const before = { sends: wire.sends.length, reads: wire.reads.length };
    tick();
    expect(await signal(wire.deps, groupReaction(BOT))).toBe('group_loop_guard_quiet');
    expect(await signal(wire.deps, groupVote(BOT, 'option-1'))).toBe('group_loop_guard_quiet');
    expect({ sends: wire.sends.length, reads: wire.reads.length }).toEqual(before);
  });

  it('a seated person’s tapback is answered and does not reopen the chat for the bot', async () => {
    await seedSharedChat();
    const wire = door();
    tick();
    await post(wire.deps, MEI, 'Hale, who is bringing snacks on Saturday?');
    await echo(wire, 6);
    tick();
    expect(await signal(wire.deps, groupReaction(MEI))).toBe('shared_reply');
    expect(await post(wire.deps, BOT, 'Hale line again')).toBe('group_loop_guard_quiet');
  });

  it('a tapback in a 1:1 is never a group turn', async () => {
    await seedParent(MEI, 'Mei');
    const wire = door([MEI]);
    tick();
    for (const sender of [MEI, BOT]) {
      expect(await signal(wire.deps, groupReaction(sender, `chat-1to1-${sender}`))).toBe(
        'reaction.added',
      );
    }
    expect(await guardRows()).toEqual([]);
  });

  it('a vote handed to the coach to answer later counts as a reply, up to the cap', async () => {
    const home = await seedParent(MEI, 'Mei');
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: HOME_CHAT })
      .where(eq(schema.families.id, home.familyId));
    // Another family's parent, not seated here, whose vote on their own family's card is
    // routed to that family's coach.
    const other = await seedParent(OTHER_PARENT, 'Other');
    await db.database.insert(schema.linqPollOptions).values(
      Array.from({ length: 8 }, (_, i) => ({
        familyId: other.familyId,
        parentUserId: other.userId,
        providerChatId: HOME_CHAT,
        providerMessageId: 'poll-1',
        optionId: `opt-${i}`,
        optionText: `Find ${i}`,
      })),
    );
    const wire = door([MEI, OTHER_PARENT]);
    let queued = 0;
    const deps = {
      ...wire.deps,
      markRead: async () => ({ status: 'accepted' as const }),
      intake: () => ({
        transport: new FakeTransport(),
        threadMessage: async () => 'conv-1',
        extractor: new FakeExtractor([{ children: [], postalCode: null }]),
        intentReader: new FakeIntentReader([]),
        radar: fakeRadar,
        answerComposer: fakeSilentAnswerComposer,
        openQuestions: fakeNoOpenQuestions,
        identityAsk: new FakeIdentityAsk(),
        limiter: new PostgresRateLimiter(db.database),
        now: clock,
      }),
      enqueue: async () => {
        queued += 1;
      },
    } as typeof wire.deps;
    const outcomes: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      tick();
      outcomes.push(await signal(deps, groupVote(OTHER_PARENT, `opt-${i}`, HOME_CHAT)));
    }
    expect(queued).toBe(5);
    expect(outcomes.slice(5)).toEqual(Array(3).fill('group_loop_guard_quiet'));
  });
});

describe('a guard that cannot read (VIL-767 gap 4)', () => {
  async function withGuardTableGone(run: () => Promise<void>): Promise<void> {
    await db.exec('alter table linq_group_loop_guards rename to linq_group_loop_guards_gone');
    try {
      await run();
    } finally {
      await db.exec('alter table linq_group_loop_guards_gone rename to linq_group_loop_guards');
    }
  }

  it('pages #ops and still answers a person, an unseated sender and a tapback', async () => {
    await seedSharedChat();
    const wire = door();
    await withGuardTableGone(async () => {
      tick();
      expect(await post(wire.deps, MEI, 'Hale, what time is practice?')).toBe('shared_reply');
      tick();
      expect(await post(wire.deps, BOT, 'Hale, what time is practice?')).toBe('shared_reply');
      tick();
      expect(await signal(wire.deps, groupReaction(BOT))).toBe('shared_reply');
    });
    expect(wire.sends).toEqual(['Hale line 1', 'Hale line 2', 'Hale line 3']);
    expect(wire.pages).toEqual(Array(3).fill({ site: 'group_loop_guard_unread', facts: {} }));
  });

  it('a page that throws still answers the parent', async () => {
    await seedSharedChat();
    const wire = door();
    const deps = {
      ...wire.deps,
      groupLoopGuardPage: async () => {
        throw new Error('slack down');
      },
    } as typeof wire.deps;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await withGuardTableGone(async () => {
      tick();
      expect(await post(deps, MEI, 'Hale, what time is practice?')).toBe('shared_reply');
    });
    error.mockRestore();
    expect(wire.sends).toEqual(['Hale line 1']);
  });

  it('a reply that cannot be counted pages #ops and the answer stands', async () => {
    await seedSharedChat();
    const wire = door();
    tick();
    await post(wire.deps, MEI, 'Hale, who is bringing snacks on Saturday?');
    await db.exec(`
      create function refuse_guard_count() returns trigger language plpgsql as $$
      begin raise exception 'count down'; end $$;
      create trigger refuse_guard_count before update on linq_group_loop_guards
        for each row execute function refuse_guard_count();
    `);
    try {
      expect(await echo(wire, 1)).toMatchObject({ outcomes: ['shared_reply'], haleAnswered: 1 });
    } finally {
      await db.exec(`
        drop trigger refuse_guard_count on linq_group_loop_guards;
        drop function refuse_guard_count();
      `);
    }
    expect(wire.pages).toEqual([{ site: 'group_loop_guard_unread', facts: {} }]);
  });

  it('with the flag off reads nothing and pages nobody', async () => {
    vi.stubEnv('GROUP_LOOP_GUARD_ENABLED', '');
    await seedSharedChat();
    const wire = door();
    await withGuardTableGone(async () => {
      tick();
      expect(await post(wire.deps, MEI, 'Hale, what time is practice?')).toBe('shared_reply');
      expect(await signal(wire.deps, groupReaction(BOT))).toBe('shared_reply');
    });
    expect(wire.pages).toEqual([]);
  });
});

describe('the production send, with no send seam', () => {
  it('counts what Linq accepted, and stops the bot at the cap', async () => {
    await seedSharedChat();
    const wire = door();
    const posted: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      expect(String(url)).toContain(`/chats/${CHAT}/messages`);
      posted.push(String(init?.body));
      return new Response(JSON.stringify({ message: { id: `linq-${posted.length}` } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const deps = { ...wire.deps, sendGroupText: undefined } as typeof wire.deps;
    try {
      tick();
      expect(await post(deps, MEI, 'Hale, who is bringing snacks on Saturday?')).toBe(
        'shared_reply',
      );
      const outcomes: string[] = [];
      for (let i = 0; i < 8; i += 1) {
        tick(8 * 60_000);
        outcomes.push(await post(deps, BOT, `echo ${i}`));
      }
      expect(outcomes).toEqual([
        ...Array(5).fill('shared_reply'),
        ...Array(3).fill('group_loop_guard_quiet'),
      ]);
      expect(posted).toHaveLength(1 + GROUP_LOOP_GUARD_CAP_DEFAULT);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
