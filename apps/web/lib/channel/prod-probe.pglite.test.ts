import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { schema } from '@hale/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboundRouteDeps } from '~/lib/channel/inbound-route';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeRadar,
  fakeSilentAnswerComposer,
} from '~/lib/channel/intake/fakes';
import type { FriendVoiceInput } from '~/lib/channel/intake/friend-voice';
import type { IntakeDeps } from '~/lib/channel/intake/machine';
import { scriptedFriendVoice } from '~/lib/channel/intake/scripted-friend-voice.fixture';
import { SCRIPTED_STOP_CONFIRMATION } from '~/lib/channel/intake/scripted-opt-out-reader.fixture';
import { FakeTransport } from '~/lib/channel/intake/transport';
import type { LinqIntakeEnqueue } from '~/lib/channel/linq/intake-job';
import { runPersistedLinqIntake } from '~/lib/channel/linq/intake-turn';
import {
  createLinqChat,
  editLinqMessage,
  reactToLinqMessage,
  sendLinqChatMessage,
  sendLinqExperience,
  sendLinqParts,
} from '~/lib/channel/linq/transport';
import { createOutboundTransport } from '~/lib/channel/outbound-transport';
import { handleProdProbeCapturedRead, handleProdProbeInbound } from '~/lib/channel/prod-probe';
import {
  ProdProbeCaptureRefused,
  persistProdProbeSend,
  readProdProbeCaptured,
  setProdProbeCaptureForTests,
  setProdProbeDatabaseForTests,
} from '~/lib/channel/prod-probe-capture';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';

/**
 * The production probe door. The turn is the real router and intake machine.
 * Composers are scripted so the test does not call a model. Sends are the
 * production phone door, then the probe capture in front of it.
 */

const SECRET = 'probe-test-secret';
const FAKE = '+14375550142';
const REAL = '+14165550142';
const LINE = '+14165550100';
const NOW = new Date('2026-12-14T18:00:00.000Z');
const ON = { PROD_PROBE_DOOR_ENABLED: 'true', PROD_PROBE_SECRET: SECRET };

let db: TestDb;
let fetches: string[];

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  fetches = [];
  setProdProbeDatabaseForTests(db.database);
  setProdProbeCaptureForTests((send) => persistProdProbeSend(send, db.database));
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_FROM_E164', LINE);
  vi.stubEnv('PROD_PROBE_DOOR_ENABLED', 'true');
  vi.stubEnv('PROD_PROBE_FAMILIES', '');
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetches.push(url);
      if (/linqapp|twilio|anthropic|googleapis|bedrock/i.test(url)) {
        throw new Error('provider');
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }),
  );
});

afterEach(async () => {
  setProdProbeCaptureForTests(null);
  setProdProbeDatabaseForTests(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await db.exec(
    'truncate table families, users, rate_limits, prod_probe_captured_sends, sms_intake_sessions, sms_intake_turn_claims, linq_inbound_events cascade',
  );
});

function post(body: Record<string, unknown>, header: string | null = SECRET): Request {
  return new Request('https://villagehale.com/api/channels/probe/inbound', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(header === null ? {} : { PROD_PROBE_SECRET: header }),
    },
    body: JSON.stringify(body),
  });
}

function capturedRequest(to: string, header: string | null = SECRET): Request {
  return new Request(
    `https://villagehale.com/api/channels/probe/captured?to=${encodeURIComponent(to)}`,
    { headers: header === null ? {} : { PROD_PROBE_SECRET: header } },
  );
}

function deps(
  env: Record<string, string | undefined> = ON,
  intakeJobs: LinqIntakeEnqueue[] = [],
): InboundRouteDeps & {
  env: Record<string, string | undefined>;
  enqueueIntake: (job: LinqIntakeEnqueue) => Promise<void>;
  markRead: () => Promise<{ status: 'accepted' }>;
} {
  const intake: IntakeDeps = {
    transport: new FakeTransport(),
    friendVoice: scriptedFriendVoice,
    threadMessage: async () => 'conv-1',
    extractor: new FakeExtractor([{ children: [], postalCode: null }]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: fakeRadar,
    answerComposer: fakeSilentAnswerComposer,
    openQuestions: fakeNoOpenQuestions,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    now: NOW,
  };
  return {
    database: db.database,
    env,
    intake: () => ({ ...intake, transport: createOutboundTransport() }),
    enqueue: async () => {},
    log: { info() {}, warn() {}, error() {} },
    countOutcome: async () => {},
    now: () => NOW,
    enqueueIntake: async (job) => {
      intakeJobs.push(job);
    },
    markRead: async () => ({ status: 'accepted' as const }),
  };
}

async function drainIntake(
  door: { enqueueIntake: (job: LinqIntakeEnqueue) => Promise<void> } & Parameters<
    typeof runPersistedLinqIntake
  >[2],
  jobs: readonly LinqIntakeEnqueue[],
): Promise<void> {
  for (const job of jobs) {
    await runPersistedLinqIntake(
      db.database,
      { kind: 'linq_intake', event_id: job.eventId, received_at: job.receivedAt },
      door,
    );
  }
}

async function addUser(name: string): Promise<string> {
  const inserted = (await db.database.execute(
    sql`insert into users (email, name) values (${`${name}-${crypto.randomUUID()}@example.test`}, ${name}) returning id`,
  )) as unknown as { rows?: Array<{ id: string }> } | Array<{ id: string }>;
  const user = (Array.isArray(inserted) ? inserted : (inserted.rows ?? []))[0];
  if (!user) throw new Error('user');
  return user.id;
}

async function addPhone(familyId: string, userId: string, phone: string): Promise<void> {
  await db.database.insert(schema.parentChannels).values({
    userId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: NOW,
  });
}

function providerFetches(): string[] {
  return fetches.filter((url) => /linqapp|twilio/i.test(url));
}

describe('prod probe door', () => {
  it('stores the inbound and leaves the turn to the drain', () => {
    const route = readFileSync(
      resolve(import.meta.dirname, '../../app/api/channels/probe/inbound/route.ts'),
      'utf8',
    );
    const door = readFileSync(resolve(import.meta.dirname, 'prod-probe.ts'), 'utf8');
    expect(route).toContain('enqueueLinqIntakeTurn');
    expect(route).not.toContain('routeInboundText');
    expect(route).not.toContain('deliverFakeInboundTurn');
    expect(door).not.toContain('routeInboundText');
    expect(door).not.toContain('deliverFakeInboundTurn');
  });

  it('is a 404 while the flag is off, including a trailing newline', async () => {
    for (const value of [undefined, 'false', 'true\n', 'TRUE']) {
      const res = await handleProdProbeInbound(
        post({ from: FAKE, text: 'hi' }),
        deps({ ...ON, PROD_PROBE_DOOR_ENABLED: value }),
      );
      expect(res.status).toBe(404);
      expect(await res.text()).toBe('');
    }
    expect(providerFetches()).toEqual([]);
  });

  it('answers 401 when the secret is missing or wrong, without throwing on a short header', async () => {
    const missing = await handleProdProbeInbound(post({ from: FAKE, text: 'hi' }, null), deps());
    const wrong = await handleProdProbeInbound(post({ from: FAKE, text: 'hi' }, 'nope'), deps());
    const short = await handleProdProbeInbound(post({ from: FAKE, text: 'hi' }, 'x'), deps());
    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(short.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: 'unauthorized' });
    expect(providerFetches()).toEqual([]);
    const read = await handleProdProbeCapturedRead(capturedRequest(FAKE, 'nope'), {
      database: db.database,
      env: ON,
    });
    expect(read.status).toBe(401);
  });

  it('rejects a real number, and a family that has one even when it is listed', async () => {
    const real = await handleProdProbeInbound(post({ from: REAL, text: 'hi' }), deps());
    expect(real.status).toBe(400);
    expect(await real.json()).toEqual({ error: 'sender_not_fictional' });

    const seeded = await seedFamily(db.database, 'Mixed');
    await addPhone(seeded.familyId, seeded.parentUserId, FAKE);
    const coparent = await addUser('Coparent');
    await db.database.insert(schema.familyMembers).values({
      familyId: seeded.familyId,
      userId: coparent,
      role: 'co_parent',
    });
    await db.database.insert(schema.parentChannels).values({
      userId: coparent,
      familyId: seeded.familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(REAL),
      phoneE164Hash: phoneBlindIndex(REAL),
      verifiedAt: NOW,
    });
    const listed = await handleProdProbeInbound(
      post({ from: FAKE, text: 'hi' }),
      deps({ ...ON, PROD_PROBE_FAMILIES: seeded.familyId }),
    );
    expect(listed.status).toBe(400);
    expect(await listed.json()).toEqual({ error: 'family_has_real_number' });
    expect(await readProdProbeCaptured(db.database, FAKE)).toEqual([]);
    expect(providerFetches()).toEqual([]);
  });

  it('a capture-store failure sends nothing through a provider', async () => {
    setProdProbeCaptureForTests(async () => {
      throw new Error('store down');
    });
    const fetchSpy = vi.fn();
    await expect(
      createOutboundTransport({ fetch: fetchSpy }).send({ to: FAKE, body: 'alert' }),
    ).rejects.toBeInstanceOf(ProdProbeCaptureRefused);
    await expect(
      createLinqChat({
        from: LINE,
        to: [FAKE],
        text: 'digest',
        fetch: fetchSpy as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'prod_probe_persist_failed', permanent: true });
    expect(fetchSpy).not.toHaveBeenCalled();

    fetchSpy.mockImplementation(async () =>
      Response.json({
        chat: { id: 'chat-real', message: { id: 'msg-real' } },
        message: { id: 'msg-real' },
      }),
    );
    await createOutboundTransport({ fetch: fetchSpy }).send({ to: REAL, body: 'hello' });
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('with the door off, a fictional number is captured and not sent', async () => {
    vi.stubEnv('PROD_PROBE_DOOR_ENABLED', '');
    vi.stubEnv('VITEST', '');
    const fetchSpy = vi.fn(async () => Response.json({ message: { id: 'msg-fake' } }));
    const sent = await createOutboundTransport({ fetch: fetchSpy }).send({
      to: FAKE,
      body: 'hello',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sent.providerMessageId).toMatch(/^prod-probe-capture-/);
    const rows = await readProdProbeCaptured(db.database, FAKE);
    expect(rows.map((row) => row.body)).toContain('hello');
  });

  it('captures a full round trip through the normal path, with timings', async () => {
    const jobs: LinqIntakeEnqueue[] = [];
    const door = deps(ON, jobs);
    const res = await handleProdProbeInbound(
      post({ from: FAKE, text: 'hi', links: ['https://example.com/camp'] }),
      door,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { outcome: string; providerId: string };
    expect(body.outcome).toBe('queued');
    expect(body.providerId).toMatch(/^prod-probe-inbound-/);
    expect(jobs).toHaveLength(1);
    await drainIntake(door, jobs);
    expect(providerFetches()).toEqual([]);

    const read = await handleProdProbeCapturedRead(capturedRequest(FAKE), {
      database: db.database,
      env: ON,
    });
    expect(read.status).toBe(200);
    const captured = (await read.json()) as {
      to: string;
      count: number;
      sends: Array<{ body: string; providerMessageId: string; capturedAt: string }>;
    };
    expect(captured.to).toBe(FAKE);
    expect(captured.count).toBeGreaterThan(0);
    expect(captured.sends[0]?.body.length).toBeGreaterThan(0);
    expect(captured.sends[0]?.providerMessageId).toMatch(/^prod-probe-capture-/);
    expect(Number.isNaN(Date.parse(captured.sends[0]?.capturedAt ?? ''))).toBe(false);
    const logged = vi
      .mocked(console.info)
      .mock.calls.filter((call) => String(call[1]).includes('prod probe'))
      .map((call) => JSON.stringify(call));
    expect(logged.join('\n')).not.toContain(SECRET);
    expect(logged.join('\n')).not.toContain('https://example.com/camp');
  }, 30_000);

  it('handles STOP from a probe number the way a normal STOP is handled', async () => {
    const seeded = await seedFamily(db.database, 'Probe');
    await addPhone(seeded.familyId, seeded.parentUserId, FAKE);
    const jobs: LinqIntakeEnqueue[] = [];
    const door = deps({ ...ON, PROD_PROBE_FAMILIES: seeded.familyId }, jobs);
    const res = await handleProdProbeInbound(post({ from: FAKE, text: 'STOP' }), door);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: 'queued' });
    await drainIntake(door, jobs);
    const rows = await readProdProbeCaptured(db.database, FAKE);
    expect(rows.map((row) => row.body)).toContain(SCRIPTED_STOP_CONFIRMATION);
    const [channel] = await db.database
      .select({ revokedAt: schema.parentChannels.revokedAt })
      .from(schema.parentChannels)
      .where(eq(schema.parentChannels.userId, seeded.parentUserId));
    expect(channel?.revokedAt).toBeTruthy();
    expect(providerFetches()).toEqual([]);
  });

  it('captures a probe household chat and still sends a real household chat', async () => {
    const probe = await seedFamily(db.database, 'Probe chat');
    await addPhone(probe.familyId, probe.parentUserId, FAKE);
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: 'chat-probe-1' })
      .where(eq(schema.families.id, probe.familyId));
    const blocked = vi.fn(async () => {
      throw new Error('provider');
    });
    const sent = await sendLinqChatMessage({
      chatId: 'chat-probe-1',
      text: 'tomorrow at 4',
      fetch: blocked as unknown as typeof fetch,
    });
    expect(blocked).not.toHaveBeenCalled();
    expect(sent.providerMessageId).toMatch(/^prod-probe-capture-/);
    const rows = await readProdProbeCaptured(db.database, FAKE);
    expect(rows.map((row) => row.body)).toContain('tomorrow at 4');
    expect(providerFetches()).toEqual([]);

    const real = await seedFamily(db.database, 'Real chat');
    const parent = await addUser('Real parent');
    await addPhone(real.familyId, parent, REAL);
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: 'chat-real-1' })
      .where(eq(schema.families.id, real.familyId));
    const fetchSpy = vi.fn(async () => Response.json({ message: { id: 'msg-real' } }));
    const realSent = await sendLinqChatMessage({
      chatId: 'chat-real-1',
      text: 'see you',
      fetch: fetchSpy as unknown as typeof fetch,
    });
    expect(realSent.providerMessageId).toBe('msg-real');
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('holds a probe chat with the door off', async () => {
    vi.stubEnv('PROD_PROBE_DOOR_ENABLED', '');
    vi.stubEnv('VITEST', '');
    const probe = await seedFamily(db.database, 'Door off');
    await addPhone(probe.familyId, probe.parentUserId, FAKE);
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: 'chat-door-off' })
      .where(eq(schema.families.id, probe.familyId));
    const fetchSpy = vi.fn(async () => {
      throw new Error('provider');
    });
    const sent = await sendLinqChatMessage({
      chatId: 'chat-door-off',
      text: 'still held',
      fetch: fetchSpy as unknown as typeof fetch,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sent.providerMessageId).toMatch(/^prod-probe-capture-/);
    const rows = await readProdProbeCaptured(db.database, FAKE);
    expect(rows.map((row) => row.body)).toContain('still held');
  });

  it('a failed chat lookup is retried and not sent', async () => {
    vi.stubEnv('PROD_PROBE_DOOR_ENABLED', '');
    vi.stubEnv('VITEST', '');
    setProdProbeDatabaseForTests({
      select() {
        throw new Error('db down');
      },
    } as unknown as typeof db.database);
    const fetchSpy = vi.fn();
    await expect(
      sendLinqChatMessage({
        chatId: 'chat-unknown',
        text: 'digest',
        fetch: fetchSpy as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      name: 'LinqSendError',
      code: 'prod_probe_lookup_failed',
      permanent: false,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('holds a chat seated in linq_group_members', async () => {
    const probe = await seedFamily(db.database, 'Seated');
    await addPhone(probe.familyId, probe.parentUserId, FAKE);
    await db.database.insert(schema.linqGroupMembers).values({
      familyId: probe.familyId,
      chatId: 'chat-seated',
      userId: probe.parentUserId,
      phoneE164Encrypted: encryptString(FAKE),
      phoneE164Hash: phoneBlindIndex(FAKE),
      role: 'parent',
    });
    const fetchSpy = vi.fn(async () => {
      throw new Error('provider');
    });
    const sent = await sendLinqChatMessage({
      chatId: 'chat-seated',
      text: 'from the seat',
      fetch: fetchSpy as unknown as typeof fetch,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sent.providerMessageId).toMatch(/^prod-probe-capture-/);
    const rows = await readProdProbeCaptured(db.database, FAKE);
    expect(rows.map((row) => row.body)).toContain('from the seat');
  });

  it('holds a chat joined in linq_multi_family_joins', async () => {
    const probe = await seedFamily(db.database, 'Joined');
    await addPhone(probe.familyId, probe.parentUserId, FAKE);
    await db.database.insert(schema.linqMultiFamilyJoins).values({
      chatId: 'chat-joined',
      familyId: probe.familyId,
    });
    const fetchSpy = vi.fn(async () => {
      throw new Error('provider');
    });
    const sent = await sendLinqChatMessage({
      chatId: 'chat-joined',
      text: 'from the join',
      fetch: fetchSpy as unknown as typeof fetch,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sent.providerMessageId).toMatch(/^prod-probe-capture-/);
    const rows = await readProdProbeCaptured(db.database, FAKE);
    expect(rows.map((row) => row.body)).toContain('from the join');
  });

  it('holds a chat named by an inbound channel message', async () => {
    const probe = await seedFamily(db.database, 'Said');
    await addPhone(probe.familyId, probe.parentUserId, FAKE);
    await db.database.insert(schema.channelMessages).values({
      familyId: probe.familyId,
      parentUserId: probe.parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      providerMessageId: 'in-chat-said',
      providerChatId: 'chat-said',
      sentAt: NOW,
    });
    const fetchSpy = vi.fn(async () => {
      throw new Error('provider');
    });
    const sent = await sendLinqChatMessage({
      chatId: 'chat-said',
      text: 'from the inbound',
      fetch: fetchSpy as unknown as typeof fetch,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sent.providerMessageId).toMatch(/^prod-probe-capture-/);
    const rows = await readProdProbeCaptured(db.database, FAKE);
    expect(rows.map((row) => row.body)).toContain('from the inbound');
  });

  it('a link-part send to a probe family is persisted with its full URL, and a non-probe family is never captured', async () => {
    const connectUrl = 'https://app.villagehale.com/connect?t=probe-link-token&to=gmail';
    const probe = await seedFamily(db.database, 'Probe link');
    await addPhone(probe.familyId, probe.parentUserId, FAKE);
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: 'chat-probe-link' })
      .where(eq(schema.families.id, probe.familyId));
    vi.stubEnv('PROD_PROBE_FAMILIES', probe.familyId);
    const blocked = vi.fn(async () => {
      throw new Error('provider');
    });
    const sent = await sendLinqParts({
      chatId: 'chat-probe-link',
      parts: [{ type: 'link', value: connectUrl }],
      fetch: blocked as unknown as typeof fetch,
    });
    expect(blocked).not.toHaveBeenCalled();
    expect(sent.providerMessageId).toMatch(/^prod-probe-capture-/);
    const probeRows = await readProdProbeCaptured(db.database, FAKE);
    expect(probeRows.map((row) => row.body)).toContain(connectUrl);

    const card = await sendLinqExperience({
      chatId: 'chat-probe-link',
      experience: {
        name: 'link',
        action: 'open',
        params: { url: connectUrl, title: 'Connect Gmail' },
      },
      fetch: blocked as unknown as typeof fetch,
    });
    expect(blocked).not.toHaveBeenCalled();
    expect(card.providerMessageId).toMatch(/^prod-probe-capture-/);
    const afterCard = await readProdProbeCaptured(db.database, FAKE);
    expect(afterCard.map((row) => row.body).filter((body) => body === connectUrl)).toHaveLength(2);

    const real = await seedFamily(db.database, 'Real link');
    const parent = await addUser('Real link parent');
    await addPhone(real.familyId, parent, REAL);
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: 'chat-real-link' })
      .where(eq(schema.families.id, real.familyId));
    const fetchSpy = vi.fn(async () => Response.json({ message: { id: 'msg-real-link' } }));
    const realSent = await sendLinqParts({
      chatId: 'chat-real-link',
      parts: [{ type: 'link', value: connectUrl }],
      fetch: fetchSpy as unknown as typeof fetch,
    });
    expect(realSent.providerMessageId).toBe('msg-real-link');
    expect(fetchSpy).toHaveBeenCalled();
    expect(await readProdProbeCaptured(db.database, REAL)).toEqual([]);
    await expect(
      persistProdProbeSend(
        {
          to: REAL,
          body: connectUrl,
          providerMessageId: 'prod-probe-capture-should-refuse',
          capturedAt: new Date().toISOString(),
        },
        db.database,
      ),
    ).rejects.toMatchObject({ reason: 'recipient_not_synthetic' });
    expect(await readProdProbeCaptured(db.database, REAL)).toEqual([]);
    expect(providerFetches()).toEqual([]);
  });

  it('records a media-only chat send', async () => {
    const probe = await seedFamily(db.database, 'Photo');
    await addPhone(probe.familyId, probe.parentUserId, FAKE);
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: 'chat-photo' })
      .where(eq(schema.families.id, probe.familyId));
    const fetchSpy = vi.fn(async () => {
      throw new Error('provider');
    });
    const sent = await sendLinqParts({
      chatId: 'chat-photo',
      parts: [{ type: 'media', url: 'https://example.com/photo.jpg' }],
      fetch: fetchSpy as unknown as typeof fetch,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sent.providerMessageId).toMatch(/^prod-probe-capture-/);
    const rows = await readProdProbeCaptured(db.database, FAKE);
    expect(rows.map((row) => row.body)).toContain('[media] https://example.com/photo.jpg');
  });

  it('folds two texts about 1.5s apart into one captured reply', async () => {
    const heard: string[] = [];
    const jobs: LinqIntakeEnqueue[] = [];
    const door = deps(ON, jobs);
    const intake = door.intake;
    door.intake = (transport, linq) => {
      const built = intake(transport, linq);
      const voice = built.friendVoice;
      if (!voice) return built;
      return {
        ...built,
        friendVoice: {
          async compose(input: FriendVoiceInput) {
            heard.push(input.parentWords);
            return voice.compose(input);
          },
        },
      };
    };
    const first = await handleProdProbeInbound(post({ from: FAKE, text: 'Saturday swim' }), door);
    expect(first.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const second = await handleProdProbeInbound(post({ from: FAKE, text: 'Leo is 6' }), door);
    expect(second.status).toBe(200);
    expect(jobs).toHaveLength(2);

    const stored = await db.database
      .select({ providerMessageId: schema.linqInboundEvents.providerMessageId })
      .from(schema.linqInboundEvents);
    expect(stored).toHaveLength(2);

    await drainIntake(door, jobs);
    expect(heard).toHaveLength(1);
    expect(heard[0]).toContain('Saturday swim');
    expect(heard[0]).toContain('Leo is 6');
    const rows = await readProdProbeCaptured(db.database, FAKE);
    expect(rows.length).toBeGreaterThan(0);
    expect(providerFetches()).toEqual([]);
  }, 20_000);

  it('accepts a listed fictional family and refuses one that is not listed', async () => {
    const seeded = await seedFamily(db.database, 'Listed');
    await addPhone(seeded.familyId, seeded.parentUserId, FAKE);
    const refused = await handleProdProbeInbound(post({ from: FAKE, text: 'hi' }), deps(ON));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: 'family_not_probe' });

    const allowed = await handleProdProbeInbound(
      post({ from: FAKE, text: 'hi' }),
      deps({ ...ON, PROD_PROBE_FAMILIES: seeded.familyId }),
    );
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({ outcome: 'queued' });
    expect(providerFetches()).toEqual([]);
  });

  it('holds a tapback and an edit addressed by a probe message id, and records them', async () => {
    const inboundRes = await handleProdProbeInbound(post({ from: FAKE, text: 'thanks' }), deps(ON));
    expect(inboundRes.status).toBe(200);
    const inbound = (await inboundRes.json()) as { providerId: string };
    const fetchSpy = vi.fn(async () => {
      throw new Error('provider');
    });
    const reacted = await reactToLinqMessage({
      messageId: inbound.providerId,
      operation: 'add',
      type: 'love',
      fetch: fetchSpy as unknown as typeof fetch,
    });
    expect(reacted).toEqual({ accepted: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    const tapbacks = await readProdProbeCaptured(db.database, FAKE);
    expect(tapbacks.map((row) => row.body)).toContain('[tapback love]');

    const sent = await createOutboundTransport({
      fetch: fetchSpy as unknown as typeof fetch,
    }).send({ to: FAKE, body: 'swim at 4' });
    const edited = await editLinqMessage({
      messageId: sent.providerMessageId,
      text: 'swim at 5',
      fetch: fetchSpy as unknown as typeof fetch,
    });
    expect(edited.providerMessageId).toBe(sent.providerMessageId);
    expect(fetchSpy).not.toHaveBeenCalled();
    const rows = await readProdProbeCaptured(db.database, FAKE);
    expect(rows.map((row) => row.body)).toContain('[edit] swim at 5');

    await expect(
      reactToLinqMessage({
        messageId: 'msg-real',
        operation: 'add',
        type: 'like',
        fetch: fetchSpy as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ name: 'LinqSendError' });
    expect(fetchSpy).toHaveBeenCalled();
    expect(providerFetches()).toEqual([]);
  });
});
