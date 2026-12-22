import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readLinqThreadForRecovery } from '~/lib/channel/linq/transport';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { decryptString, encryptString } from '~/lib/crypto/string-cipher';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type FakeDb, makeFakeDb } from './fakes';
import {
  FIRST_REPLY_RECOVERY_ATTEMPT_CAP,
  type FirstReplyRecoveryDeps,
  firstReplyRecoveryDeps,
  firstReplyRecoveryEligible,
  firstReplyRecoveryQuiet,
  runFirstReplyRecoveryCron,
} from './first-reply-recovery';
import {
  type FriendVoiceComposer,
  type FriendVoiceInput,
  friendVoiceContext,
} from './friend-voice';
import { scriptedFriendVoice, withModelFields } from './scripted-friend-voice.fixture';
import { FakeTransport } from './transport';

/**
 * VIL-332 — same-day first-hello for an inbound that minted a session + SID
 * and then left no outbound. Not the 8am Still here line.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165551234';
const OTHER = '+14165555678';
const INBOUND_SID = 'SM11111111111111111111111111111111';
/** Friday 28 Aug 2026, 12:28 p.m. America/Toronto (EDT, UTC-4). */
const SAME_DAY_NOON_ET = new Date('2026-08-28T16:28:00.000Z');
/** The first text, ten minutes before the tick — past the sweep's minimum age. */
const FIRST_TEXT_AT = new Date(SAME_DAY_NOON_ET.getTime() - 10 * 60_000);
const FIRST_TEXT = [
  {
    direction: 'in' as const,
    body: 'hi',
    providerId: INBOUND_SID,
    at: FIRST_TEXT_AT.toISOString(),
  },
];

/** Postal places by FSA only: K2P is in the Eastern zone, R3C in the Central zone. */
const EASTERN_FSA = 'K2P';
const CENTRAL_FSA = 'R3C';

function dataBlob(
  transcript: Array<{
    direction: 'in' | 'out';
    body: string;
    providerId: string | null;
    at: string;
  }> = [],
  areaCoarse: string | null = null,
): string {
  const firstTouch = areaCoarse
    ? {
        language: 'en',
        place: { kind: 'postal', areaCoarse, postalCode: null, municipality: null, city: null },
        locationRequest: null,
      }
    : undefined;
  return encryptString(
    JSON.stringify({
      collected: { children: [], postalCode: null },
      transcript,
      ...(firstTouch ? { firstTouch } : {}),
    }),
  );
}

function seedSession(
  fake: FakeDb,
  over: {
    id?: string;
    phoneE164?: string;
    state?: string;
    createdAt?: Date;
    lastProviderId?: string | null;
    firstReplyRecoveredAt?: Date | null;
    closedAt?: Date | null;
    familyId?: string | null;
    sourceCode?: string | null;
    /** The FSA the silent turn stored, when it stored a place. */
    areaCoarse?: string;
    transcript?: Array<{
      direction: 'in' | 'out';
      body: string;
      providerId: string | null;
      at: string;
    }>;
  } = {},
): string {
  const phoneE164 = over.phoneE164 ?? PHONE;
  const values = {
    ...(over.id ? { id: over.id } : {}),
    phoneHash: phoneBlindIndex(phoneE164),
    phoneEncrypted: encryptString(phoneE164),
    state: over.state ?? 'awaiting_details',
    sourceCode: over.sourceCode === undefined ? null : over.sourceCode,
    dataEncrypted: dataBlob(over.transcript ?? FIRST_TEXT, over.areaCoarse ?? null),
    createdAt: over.createdAt ?? FIRST_TEXT_AT,
    updatedAt: over.createdAt ?? FIRST_TEXT_AT,
    lastProviderId: over.lastProviderId === undefined ? INBOUND_SID : over.lastProviderId,
    firstReplyRecoveredAt:
      over.firstReplyRecoveredAt === undefined ? null : over.firstReplyRecoveredAt,
    closedAt: over.closedAt === undefined ? null : over.closedAt,
    familyId: over.familyId === undefined ? null : over.familyId,
  };
  fake.db.insert(schema.smsIntakeSessions).values(values);
  const row = fake.rows(schema.smsIntakeSessions).at(-1);
  if (!row || typeof row.id !== 'string') throw new Error('seedSession: insert returned no id');
  return row.id;
}

function deps(
  transport: FakeTransport,
  over: Partial<FirstReplyRecoveryDeps> = {},
): FirstReplyRecoveryDeps {
  return {
    transport,
    limiter: new FakeRateLimiter(() => SAME_DAY_NOON_ET.getTime()),
    preflight: async () => ({ proceed: true, health: null }),
    friendVoice: scriptedFriendVoice,
    linqThread: async () => 'clear',
    ...over,
  };
}

describe('firstReplyRecoveryEligible', () => {
  const open = {
    state: 'awaiting_details' as const,
    closedAt: null,
    firstReplyRecoveredAt: null,
    familyId: null,
    lastProviderId: INBOUND_SID,
    owesReply: true,
  };

  it('accepts awaiting_details + SID + a transcript that ends on an unanswered inbound', () => {
    expect(firstReplyRecoveryEligible(open)).toBe(true);
  });

  it('accepts the states an opening turn can leave, so a silent turn stays owed', () => {
    expect(firstReplyRecoveryEligible({ ...open, state: 'awaiting_place' })).toBe(true);
    expect(firstReplyRecoveryEligible({ ...open, state: 'awaiting_ages' })).toBe(true);
  });

  it('accepts a provisioned cold-start session whose latest parent text is unanswered', () => {
    expect(
      firstReplyRecoveryEligible({
        ...open,
        state: 'awaiting_cold_start',
        familyId: 'fam-1',
        lastProviderId: null,
      }),
    ).toBe(true);
  });

  it('refuses a session whose last text was answered, or is not on the transcript yet', () => {
    expect(firstReplyRecoveryEligible({ ...open, owesReply: false })).toBe(false);
  });

  it('refuses a session with no inbound SID', () => {
    expect(firstReplyRecoveryEligible({ ...open, lastProviderId: null })).toBe(false);
  });

  it('refuses a completed or stopped session', () => {
    expect(firstReplyRecoveryEligible({ ...open, state: 'complete', familyId: 'fam-1' })).toBe(
      false,
    );
    expect(
      firstReplyRecoveryEligible({ ...open, state: 'stopped', closedAt: SAME_DAY_NOON_ET }),
    ).toBe(false);
  });
});

describe('runFirstReplyRecoveryCron', () => {
  beforeEach(() => {
    process.env.APP_ENCRYPTION_KEY = KEY;
  });
  afterEach(() => {
    process.env.APP_ENCRYPTION_KEY = '';
    vi.unstubAllEnvs();
  });

  it('VIL-931: a failed opt-out read does not skip the first-reply recovery', async () => {
    const fake = makeFakeDb();
    const transport = new FakeTransport();
    seedSession(fake, { areaCoarse: EASTERN_FSA });
    fake.db.insert(schema.optOutHeldMessages).values({
      providerMessageId: INBOUND_SID,
      phoneHash: phoneBlindIndex(PHONE),
      heldAt: FIRST_TEXT_AT,
      nextReadAt: FIRST_TEXT_AT,
    });

    const held = await runFirstReplyRecoveryCron(fake.db, deps(transport), SAME_DAY_NOON_ET);
    expect(held).toEqual({ evaluated: 1, sent: 1, skipped: 0, failed: 0, deferred: 0 });
    expect(transport.sent[0]?.to).toBe(PHONE);
  });

  it('sends the locked first-hello once for a session with SID and no outbound', async () => {
    const fake = makeFakeDb();
    const transport = new FakeTransport();
    seedSession(fake, { areaCoarse: EASTERN_FSA });

    const first = await runFirstReplyRecoveryCron(fake.db, deps(transport), SAME_DAY_NOON_ET);
    expect(first).toEqual({ evaluated: 1, sent: 1, skipped: 0, failed: 0, deferred: 0 });
    expect(transport.bodies().length).toBeGreaterThan(0); // model-written; no fixed copy
    expect(transport.sent[0]?.to).toBe(PHONE);
  });

  it('skips a session that already has outbound', async () => {
    const fake = makeFakeDb();
    const transport = new FakeTransport();
    seedSession(fake, {
      transcript: [
        {
          direction: 'in',
          body: 'hi',
          providerId: INBOUND_SID,
          at: SAME_DAY_NOON_ET.toISOString(),
        },
        {
          direction: 'out',
          body: 'An earlier hello (test fixture).',
          providerId: 'SMout',
          at: SAME_DAY_NOON_ET.toISOString(),
        },
      ],
    });

    const result = await runFirstReplyRecoveryCron(fake.db, deps(transport), SAME_DAY_NOON_ET);
    expect(result.sent).toBe(0);
    expect(transport.bodies()).toEqual([]);
  });

  it('caps at one send — a second tick is quiet', async () => {
    const fake = makeFakeDb();
    const transport = new FakeTransport();
    seedSession(fake);

    await runFirstReplyRecoveryCron(fake.db, deps(transport), SAME_DAY_NOON_ET);
    const second = await runFirstReplyRecoveryCron(fake.db, deps(transport), SAME_DAY_NOON_ET);

    expect(second).toEqual({ evaluated: 0, sent: 0, skipped: 0, failed: 0, deferred: 0 });
    expect(transport.bodies().length).toBeGreaterThan(0); // model-written; no fixed copy
  });

  it('uses the ladder venue hello when the session already has a venue', async () => {
    const fake = makeFakeDb();
    const transport = new FakeTransport();
    seedSession(fake, { sourceCode: 'LIBRARY' });

    await runFirstReplyRecoveryCron(fake.db, deps(transport), SAME_DAY_NOON_ET);
    expect(transport.bodies().length).toBeGreaterThan(0); // model-written; no fixed copy
    expect(fake.rows(schema.smsIntakeSessions)[0]).toMatchObject({
      familyId: null,
      state: 'awaiting_ages',
    });
  });

  it('does not mint a family — the session stays an intake', async () => {
    const fake = makeFakeDb();
    const transport = new FakeTransport();
    seedSession(fake);

    await runFirstReplyRecoveryCron(fake.db, deps(transport), SAME_DAY_NOON_ET);

    expect(fake.rows(schema.families)).toEqual([]);
    expect(fake.rows(schema.smsIntakeSessions)[0]).toMatchObject({
      familyId: null,
      state: 'awaiting_place',
    });
  });

  it("does not send or claim during the family's own quiet hours", async () => {
    const fake = makeFakeDb();
    const transport = new FakeTransport();
    // 9:30 p.m. America/Toronto, inside 21:00–08:00. The text is an hour old.
    const quiet = new Date('2026-08-29T01:30:00.000Z');
    const textAt = new Date(quiet.getTime() - 60 * 60_000);
    const id = seedSession(fake, {
      areaCoarse: EASTERN_FSA,
      createdAt: textAt,
      transcript: [
        { direction: 'in', body: 'hi', providerId: INBOUND_SID, at: textAt.toISOString() },
      ],
    });

    const result = await runFirstReplyRecoveryCron(fake.db, deps(transport), quiet);

    expect(firstReplyRecoveryQuiet(quiet, 'America/Toronto')).toBe(true);
    expect(result).toEqual({
      evaluated: 0,
      sent: 0,
      skipped: 0,
      failed: 0,
      deferred: 0,
      quietHeld: 1,
    });
    expect(transport.bodies()).toEqual([]);
    expect(fake.rows(schema.smsIntakeSessions).find((row) => row.id === id)).toMatchObject({
      firstReplyRecoveredAt: null,
    });
  });

  it('sends once on the first tick after quiet hours, and not on the tick before', async () => {
    const fake = makeFakeDb();
    const transport = new FakeTransport();
    // 8:30 p.m., before the window. 7:59 a.m. is still quiet; 8:00 a.m. is the first open minute.
    const textAt = new Date('2026-08-29T00:30:00.000Z');
    const stillQuiet = new Date('2026-08-29T11:59:00.000Z');
    const open = new Date('2026-08-29T12:00:00.000Z');
    seedSession(fake, {
      areaCoarse: EASTERN_FSA,
      createdAt: textAt,
      transcript: [
        { direction: 'in', body: 'hi', providerId: INBOUND_SID, at: textAt.toISOString() },
      ],
    });

    const held = await runFirstReplyRecoveryCron(fake.db, deps(transport), stillQuiet);
    expect(firstReplyRecoveryQuiet(stillQuiet, 'America/Toronto')).toBe(true);
    expect(held.sent).toBe(0);
    expect(transport.bodies()).toEqual([]);
    expect(fake.rows(schema.smsIntakeSessions)[0]?.firstReplyRecoveredAt).toBeNull();

    const morning = await runFirstReplyRecoveryCron(fake.db, deps(transport), open);
    expect(firstReplyRecoveryQuiet(open, 'America/Toronto')).toBe(false);
    expect(morning).toEqual({ evaluated: 1, sent: 1, skipped: 0, failed: 0, deferred: 0 });
    expect(transport.bodies().length).toBeGreaterThan(0); // model-written; no fixed copy
    expect(fake.rows(schema.smsIntakeSessions)[0]?.firstReplyRecoveredAt).toEqual(open);
  });

  it('answers an 11:30 p.m. text the next morning, still inside the 24h window', async () => {
    const fake = makeFakeDb();
    const transport = new FakeTransport();
    /** 11:30 p.m. America/Toronto, Fri 28 Aug 2026. */
    const late = new Date('2026-08-29T03:30:00.000Z');
    /** 8:00 a.m. the next morning, when quiet hours end. */
    const morning = new Date('2026-08-29T12:00:00.000Z');
    seedSession(fake, {
      areaCoarse: EASTERN_FSA,
      createdAt: late,
      transcript: [
        { direction: 'in', body: 'hi', providerId: INBOUND_SID, at: late.toISOString() },
      ],
    });

    const night = await runFirstReplyRecoveryCron(
      fake.db,
      deps(transport),
      new Date(late.getTime() + 3 * 60_000),
    );
    expect(night.sent).toBe(0);
    expect(fake.rows(schema.smsIntakeSessions)[0]?.firstReplyRecoveredAt).toBeNull();

    const answered = await runFirstReplyRecoveryCron(fake.db, deps(transport), morning);
    expect(answered).toEqual({ evaluated: 1, sent: 1, skipped: 0, failed: 0, deferred: 0 });
    expect(transport.bodies().length).toBeGreaterThan(0); // model-written; no fixed copy
  });

  it("reads quiet hours on each family's own clock, and guesses none for a session with no place", async () => {
    const fake = makeFakeDb();
    const transport = new FakeTransport();
    // 9:30 p.m. in the East (quiet), 8:30 p.m. in the Central zone (open).
    const tick = new Date('2026-08-29T01:30:00.000Z');
    const textAt = new Date(tick.getTime() - 10 * 60_000);
    const text = (body: string) => [
      { direction: 'in' as const, body, providerId: INBOUND_SID, at: textAt.toISOString() },
    ];
    const eastern = seedSession(fake, {
      areaCoarse: EASTERN_FSA,
      createdAt: textAt,
      transcript: text('east'),
    });
    const central = seedSession(fake, {
      phoneE164: OTHER,
      areaCoarse: CENTRAL_FSA,
      createdAt: textAt,
      transcript: text('central'),
    });
    const unplaced = seedSession(fake, {
      phoneE164: '+14165550199',
      createdAt: textAt,
      transcript: text('no place yet'),
    });

    const result = await runFirstReplyRecoveryCron(fake.db, deps(transport), tick);

    expect(result).toEqual({
      evaluated: 2,
      sent: 2,
      skipped: 0,
      failed: 0,
      deferred: 0,
      quietHeld: 1,
      zoneUnknownAnswered: 1,
    });
    const rows = fake.rows(schema.smsIntakeSessions);
    const recovered = (id: string) => rows.find((row) => row.id === id)?.firstReplyRecoveredAt;
    expect(recovered(eastern)).toBeNull();
    expect(recovered(central)).toEqual(tick);
    // No zone to read their night in: the reply answers the text they just sent.
    expect(recovered(unplaced)).toEqual(tick);
    expect(transport.sent.map((row) => row.to).sort()).toEqual([OTHER, '+14165550199'].sort());
  });

  it('puts the elapsed wait on the model brief, and leaves a two-minute text unmarked', async () => {
    const inputs: FriendVoiceInput[] = [];
    const voice: FriendVoiceComposer = {
      async compose(input) {
        inputs.push(input);
        return withModelFields(input, { reply: "Hey, it's Hale. What's your postal code?" });
      },
    };
    const fake = makeFakeDb();
    const transport = new FakeTransport();
    const hoursAgo = new Date(SAME_DAY_NOON_ET.getTime() - 4 * 3_600_000);
    const twoMinutesAgo = new Date(SAME_DAY_NOON_ET.getTime() - 2 * 60_000);
    seedSession(fake, {
      areaCoarse: EASTERN_FSA,
      createdAt: hoursAgo,
      transcript: [
        {
          direction: 'in',
          body: 'evening plans',
          providerId: INBOUND_SID,
          at: hoursAgo.toISOString(),
        },
      ],
    });
    seedSession(fake, {
      phoneE164: OTHER,
      createdAt: twoMinutesAgo,
      transcript: [
        {
          direction: 'in',
          body: 'just hi',
          providerId: INBOUND_SID,
          at: twoMinutesAgo.toISOString(),
        },
      ],
    });

    await runFirstReplyRecoveryCron(
      fake.db,
      { ...deps(transport), friendVoice: voice },
      SAME_DAY_NOON_ET,
    );

    const byWords = new Map(inputs.map((input) => [input.parentWords, friendVoiceContext(input)]));
    expect(byWords.get('evening plans')).toMatchObject({
      lastInbound: { minutesAgo: 240, overnight: false, yesterday: false },
    });
    expect(byWords.get('just hi')).not.toHaveProperty('lastInbound');
    expect(transport.sent).toHaveLength(2);
  });

  it('wires the shared outbound leg into the default deps', async () => {
    // A placeholder key so the client constructs; nothing here calls the model.
    vi.stubEnv('ANTHROPIC_API_KEY', 'placeholder-not-a-key');
    const { transport } = firstReplyRecoveryDeps(makeFakeDb().db);
    vi.stubEnv('LINQ_API_KEY', '');
    vi.stubEnv('LINQ_FROM_E164', '');
    await expect(
      transport.send({ to: PHONE, body: 'An earlier hello (test fixture).' }),
    ).rejects.toThrow(/not_configured/);
  });

  it('skips a no-family session when the Linq chat already has an outbound', async () => {
    const fake = makeFakeDb();
    const transport = new FakeTransport();
    const id = seedSession(fake);
    const phones: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const result = await runFirstReplyRecoveryCron(
        fake.db,
        deps(transport, {
          linqThread: async (phone) => {
            phones.push(phone);
            return 'answered_by_hand';
          },
        }),
        SAME_DAY_NOON_ET,
      );
      expect(phones).toEqual([PHONE]);
      expect(result.sent).toBe(0);
      expect(result.answeredByHand).toBe(1);
      expect(transport.bodies()).toEqual([]);
      const row = fake.rows(schema.smsIntakeSessions).find((candidate) => candidate.id === id);
      expect(row).toMatchObject({ familyId: null, firstReplyRecoveredAt: SAME_DAY_NOON_ET });
      const blob = JSON.parse(decryptString(String(row?.dataEncrypted))) as {
        firstReplyAnsweredByHand?: boolean;
      };
      expect(blob.firstReplyAnsweredByHand).toBe(true);
    } finally {
      error.mockRestore();
      info.mockRestore();
    }
  });

  it('holds the send when the Linq lookup fails', async () => {
    const fake = makeFakeDb();
    const transport = new FakeTransport();
    const id = seedSession(fake);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = await runFirstReplyRecoveryCron(
        fake.db,
        deps(transport, { linqThread: async () => 'failed' }),
        SAME_DAY_NOON_ET,
      );
      expect(result.sent).toBe(0);
      expect(result.linqHeld).toBe(1);
      expect(transport.bodies()).toEqual([]);
      expect(fake.rows(schema.smsIntakeSessions).find((row) => row.id === id)).toMatchObject({
        firstReplyRecoveredAt: null,
      });
    } finally {
      error.mockRestore();
    }
  });

  it('stops after two failed sends and pages #ops once', async () => {
    const fake = makeFakeDb();
    const transport = new FakeTransport();
    const id = seedSession(fake);
    const pages: string[] = [];
    const voice: FriendVoiceComposer = {
      async compose() {
        throw new Error('model down');
      },
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const recovery = deps(transport, {
        friendVoice: voice,
        page: async (text) => {
          pages.push(text);
        },
      });
      const first = await runFirstReplyRecoveryCron(fake.db, recovery, SAME_DAY_NOON_ET);
      const secondAt = new Date(SAME_DAY_NOON_ET.getTime() + 3 * 60_000);
      const second = await runFirstReplyRecoveryCron(fake.db, recovery, secondAt);
      const third = await runFirstReplyRecoveryCron(
        fake.db,
        recovery,
        new Date(secondAt.getTime() + 3 * 60_000),
      );
      expect(first).toMatchObject({ sent: 0, failed: 1 });
      expect(second).toMatchObject({ sent: 0, failed: 1 });
      expect(third).toMatchObject({ evaluated: 0, sent: 0, failed: 0 });
      expect(transport.bodies()).toEqual([]);
      expect(pages).toHaveLength(1);
      expect(pages[0]).toContain(`stopped after ${FIRST_REPLY_RECOVERY_ATTEMPT_CAP} attempts`);
      expect(pages[0]).not.toContain(PHONE);
      expect(pages[0]).toContain(id.replace(/-/g, '').slice(0, 8));
      const row = fake.rows(schema.smsIntakeSessions).find((candidate) => candidate.id === id);
      expect(row?.firstReplyRecoveredAt).toEqual(secondAt);
      const blob = JSON.parse(decryptString(String(row?.dataEncrypted))) as {
        firstReplyRecoveryFailures?: number;
      };
      expect(blob.firstReplyRecoveryFailures).toBe(FIRST_REPLY_RECOVERY_ATTEMPT_CAP);

      await fake.db
        .update(schema.smsIntakeSessions)
        .set({ firstReplyRecoveredAt: null, updatedAt: FIRST_TEXT_AT })
        .where(eq(schema.smsIntakeSessions.id, id));
      await runFirstReplyRecoveryCron(fake.db, recovery, new Date(secondAt.getTime() + 6 * 60_000));
      expect(pages).toHaveLength(1);
      expect(transport.bodies()).toEqual([]);
    } finally {
      error.mockRestore();
      info.mockRestore();
      warn.mockRestore();
    }
  });
});

describe('readLinqThreadForRecovery', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('looks the chat up by phone and treats a later outbound as answered', async () => {
    vi.stubEnv('LINQ_API_KEY', 'linq-test');
    vi.stubEnv('LINQ_FROM_E164', '+16475550100');
    const inboundAt = '2026-08-28T16:00:00.000Z';
    const fetchImpl = (async (url: string | URL | Request) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (href.includes('/chats?')) {
        expect(href).toContain(encodeURIComponent(PHONE));
        return Response.json({ chats: [{ id: 'chat-1', is_group: false }] });
      }
      expect(href).toContain('/chats/chat-1/messages');
      return Response.json({
        messages: [
          { is_from_me: true, sent_at: '2026-08-28T15:00:00.000Z' },
          { is_from_me: false, sent_at: inboundAt },
          { is_from_me: true, sent_at: '2026-08-28T16:05:00.000Z' },
        ],
      });
    }) as typeof fetch;
    await expect(readLinqThreadForRecovery(PHONE, inboundAt, fetchImpl)).resolves.toBe(
      'answered_by_hand',
    );
  });

  it('is clear when the only outbound is older than the inbound, and failed when Linq errors', async () => {
    vi.stubEnv('LINQ_API_KEY', 'linq-test');
    vi.stubEnv('LINQ_FROM_E164', '+16475550100');
    const older = (async () =>
      Response.json({
        chats: [{ id: 'chat-1', is_group: false }],
        messages: [{ is_from_me: true, sent_at: '2026-08-28T15:00:00.000Z' }],
      })) as typeof fetch;
    const routed = (async (url: string | URL | Request) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (href.includes('/messages')) {
        return Response.json({
          messages: [{ is_from_me: true, sent_at: '2026-08-28T15:00:00.000Z' }],
        });
      }
      return Response.json({ chats: [{ id: 'chat-1', is_group: false }] });
    }) as typeof fetch;
    await expect(
      readLinqThreadForRecovery(PHONE, '2026-08-28T16:00:00.000Z', routed),
    ).resolves.toBe('clear');
    const down = (async () => new Response('no', { status: 500 })) as typeof fetch;
    await expect(readLinqThreadForRecovery(PHONE, '2026-08-28T16:00:00.000Z', down)).resolves.toBe(
      'failed',
    );
    vi.stubEnv('LINQ_API_KEY', '');
    await expect(readLinqThreadForRecovery(PHONE, '2026-08-28T16:00:00.000Z', older)).resolves.toBe(
      'failed',
    );
  });

  it('holds when the chat is longer than the message page cap', async () => {
    vi.stubEnv('LINQ_API_KEY', 'linq-test');
    vi.stubEnv('LINQ_FROM_E164', '+16475550100');
    let pages = 0;
    const endless = (async (url: string | URL | Request) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (href.includes('/messages')) {
        pages += 1;
        expect(href).toContain('limit=100');
        return Response.json({
          messages: [{ is_from_me: true, sent_at: '2026-08-28T15:00:00.000Z' }],
          next_cursor: 'more',
        });
      }
      return Response.json({ chats: [{ id: 'chat-1', is_group: false }] });
    }) as typeof fetch;
    await expect(
      readLinqThreadForRecovery(PHONE, '2026-08-28T16:00:00.000Z', endless),
    ).resolves.toBe('failed');
    expect(pages).toBe(5);
  });
});
