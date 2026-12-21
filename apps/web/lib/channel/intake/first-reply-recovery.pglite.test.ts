import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LINQ_INTAKE_DRAIN_OWNS_MS } from '~/lib/channel/linq/intake-event';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { PostgresRateLimiter } from '~/lib/rate-limit/postgres';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { type FirstReplyRecoveryDeps, runFirstReplyRecoveryCron } from './first-reply-recovery';
import {
  type FriendVoiceComposer,
  type FriendVoiceInput,
  friendVoiceContext,
} from './friend-voice';
import { withModelFields } from './scripted-friend-voice.fixture';
import { loadOpenSession } from './session';
import { FakeTransport } from './transport';

/**
 * A first text that got no reply is recoverable by construction: an open pre-family
 * session whose transcript holds an inbound and no outbound is owed one reply, whatever
 * state the turn left it in. Against the real DDL because the window, the minimum age
 * and the claim are all SQL.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
/** Tuesday 6 Oct 2026, 2:00 p.m. Toronto. */
const NOW = new Date('2026-10-06T18:00:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let db: TestDb;
let phones = 0;

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  process.env.APP_ENCRYPTION_KEY = KEY;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await db.exec('truncate table sms_intake_sessions, rate_limits, linq_inbound_events cascade');
});

interface Seed {
  state?: string;
  createdAt?: Date;
  updatedAt?: Date;
  transcript?: Array<{
    direction: 'in' | 'out';
    body: string;
    crisis?: boolean;
    unsent?: boolean;
  }>;
  place?: { city: string; areaCoarse: string; postalCode: string } | null;
  /** A place the parent declined, stored on the session's given facts. */
  placeDeclined?: boolean;
}

async function seed(over: Seed = {}): Promise<{ id: string; phone: string }> {
  phones += 1;
  const phone = `+1416555${String(4000 + phones)}`;
  const createdAt = over.createdAt ?? new Date(NOW.getTime() - 10 * MINUTE);
  const transcript = (over.transcript ?? [{ direction: 'in', body: 'hi' }]).map((entry, i) => ({
    ...entry,
    providerId: `msg-${phones}-${i}`,
    at: createdAt.toISOString(),
  }));
  const data = {
    collected: { children: [], postalCode: over.place?.postalCode ?? null },
    transcript,
    ladderLanguage: 'en',
    ...(over.place !== undefined
      ? {
          firstTouch: {
            language: 'en',
            place: over.place
              ? {
                  kind: 'postal',
                  areaCoarse: over.place.areaCoarse,
                  postalCode: over.place.postalCode,
                  municipality: 'toronto',
                  city: over.place.city,
                }
              : null,
            locationRequest: null,
            ...(over.placeDeclined
              ? {
                  given: {
                    parentName: null,
                    activityPick: null,
                    connectCalendar: null,
                    connectGmail: null,
                    placeDeclined: true,
                  },
                }
              : {}),
          },
        }
      : {}),
  };
  const [row] = await db.database
    .insert(schema.smsIntakeSessions)
    .values({
      phoneHash: phoneBlindIndex(phone),
      phoneEncrypted: encryptString(phone),
      state: over.state ?? 'awaiting_place',
      dataEncrypted: encryptString(JSON.stringify(data)),
      lastProviderId: `msg-${phones}-0`,
      createdAt,
      updatedAt: over.updatedAt ?? createdAt,
    })
    .returning({ id: schema.smsIntakeSessions.id });
  if (!row) throw new Error('seed: no row');
  return { id: row.id, phone };
}

function composer(): FriendVoiceComposer & { inputs: FriendVoiceInput[] } {
  const inputs: FriendVoiceInput[] = [];
  return {
    inputs,
    async compose(input) {
      inputs.push(input);
      return withModelFields(input, {
        reply:
          input.step === 'ages'
            ? 'How old are your kids?'
            : "Hey, it's Hale. What's your postal code?",
      });
    },
  };
}

function deps(
  transport: FakeTransport,
  friendVoice: FriendVoiceComposer,
  over: Partial<FirstReplyRecoveryDeps> = {},
): FirstReplyRecoveryDeps {
  return {
    transport,
    friendVoice,
    limiter: new PostgresRateLimiter(db.database),
    preflight: async () => ({ proceed: true, health: null }),
    linqThread: async () => 'clear',
    ...over,
  };
}

async function stamp(id: string): Promise<Date | null> {
  const [row] = await db.database
    .select({ at: schema.smsIntakeSessions.firstReplyRecoveredAt })
    .from(schema.smsIntakeSessions)
    .where(eq(schema.smsIntakeSessions.id, id));
  return row?.at ?? null;
}

describe('first-reply recovery reads the transcript, not the state', () => {
  it('sends ONE model-written reply to an awaiting_place session that heard nothing', async () => {
    const { id, phone } = await seed({ state: 'awaiting_place' });
    const transport = new FakeTransport();
    const voice = composer();

    await runFirstReplyRecoveryCron(db.database, deps(transport, voice), NOW);

    expect(transport.sent.map((message) => message.to)).toEqual([phone]);
    expect(transport.bodies()).toEqual(["Hey, it's Hale. What's your postal code?"]);
    expect(voice.inputs.map((input) => input.step)).toEqual(['place']);
    expect(await stamp(id)).toEqual(NOW);
    const session = await loadOpenSession(db.database, phone);
    expect(session?.transcript.map((entry) => entry.direction)).toEqual(['in', 'out']);
    expect(session?.state).toBe('awaiting_place');

    const second = await runFirstReplyRecoveryCron(db.database, deps(transport, voice), NOW);
    expect(second.sent).toBe(0);
    expect(transport.sent).toHaveLength(1);
  });

  it('asks the ages when the silent turn already stored a place', async () => {
    const { phone } = await seed({
      state: 'awaiting_details',
      place: { city: 'Toronto', areaCoarse: 'M5V', postalCode: 'M5V 2T6' },
    });
    const transport = new FakeTransport();
    const voice = composer();

    await runFirstReplyRecoveryCron(db.database, deps(transport, voice), NOW);

    expect(voice.inputs.map((input) => [input.step, input.placeLabel])).toEqual([
      ['ages', 'Toronto'],
    ]);
    expect(transport.bodies()).toEqual(['How old are your kids?']);
    expect((await loadOpenSession(db.database, phone))?.state).toBe('awaiting_ages');
  });

  // VIL-641: a turn mid-onboarding that sent nothing and marked its inbound
  // (`first_touch_unsent`) is owed too.
  it('answers once a mid-onboarding text whose turn marked it unsent, in the thread so far', async () => {
    const { id, phone } = await seed({
      state: 'awaiting_ages',
      place: null,
      placeDeclined: true,
      transcript: [
        { direction: 'in', body: 'hi' },
        { direction: 'out', body: "Hey, it's Hale. What's your postal code?" },
        { direction: 'in', body: 'not even that', unsent: true },
      ],
    });
    const transport = new FakeTransport();
    const voice = composer();

    const first = await runFirstReplyRecoveryCron(db.database, deps(transport, voice), NOW);
    const second = await runFirstReplyRecoveryCron(db.database, deps(transport, voice), NOW);

    expect(first.sent).toBe(1);
    expect(second.sent).toBe(0);
    expect(transport.sent.map((message) => message.to)).toEqual([phone]);
    // A declined place is settled: the next ask is not the place again.
    expect(voice.inputs.map((input) => [input.step, input.introduce])).toEqual([['ages', false]]);
    expect(voice.inputs[0]?.parentWords).toBe('not even that');
    expect(voice.inputs[0]?.recentTurns.map((turn) => turn.role)).toEqual([
      'parent',
      'hale',
      'parent',
    ]);
    expect(await stamp(id)).toEqual(NOW);
    const session = await loadOpenSession(db.database, phone);
    expect(session?.transcript.map((entry) => entry.direction)).toEqual(['in', 'out', 'in', 'out']);
    expect(session?.state).toBe('awaiting_ages');
  });

  // VIL-641 P1: following up mid-onboarding is opt-in. A last inbound with no marker
  // (a crisis text written before `crisis` was recorded reads exactly like this) is
  // never answered by the sweep; only the turn that failed to send may ask for that.
  it('leaves alone a mid-onboarding text that carries no unsent marker', async () => {
    const unmarked = await seed({
      state: 'awaiting_place',
      transcript: [
        { direction: 'in', body: 'hi' },
        { direction: 'out', body: "Hey, it's Hale. What's your postal code?" },
        { direction: 'in', body: 'text with no marks (test fixture)' },
      ],
    });
    const transport = new FakeTransport();
    const voice = composer();

    const result = await runFirstReplyRecoveryCron(db.database, deps(transport, voice), NOW);

    expect(result).toMatchObject({ sent: 0, skipped: 1 });
    expect(voice.inputs).toEqual([]);
    expect(transport.sent).toEqual([]);
    expect(await stamp(unmarked.id)).toBeNull();
  });

  it('never follows a crisis text with an onboarding ask, even one marked unsent', async () => {
    const marked = await seed({
      transcript: [
        { direction: 'in', body: 'hi' },
        { direction: 'out', body: "Hey, it's Hale. What's your postal code?" },
        { direction: 'in', body: 'crisis text (test fixture)', crisis: true, unsent: true },
      ],
    });
    const transport = new FakeTransport();
    const voice = composer();

    const result = await runFirstReplyRecoveryCron(db.database, deps(transport, voice), NOW);

    expect(result).toMatchObject({ sent: 0, skipped: 1 });
    expect(transport.sent).toEqual([]);
    expect(await stamp(marked.id)).toBeNull();
  });

  it('never follows a crisis text with an onboarding ask, whether or not it was answered', async () => {
    const unanswered = await seed({
      transcript: [
        { direction: 'in', body: 'hi' },
        { direction: 'out', body: "Hey, it's Hale. What's your postal code?" },
        { direction: 'in', body: 'crisis text (test fixture)', crisis: true },
      ],
    });
    const opening = await seed({
      state: 'awaiting_details',
      transcript: [{ direction: 'in', body: 'crisis text (test fixture)', crisis: true }],
    });
    const transport = new FakeTransport();
    const voice = composer();

    const result = await runFirstReplyRecoveryCron(db.database, deps(transport, voice), NOW);

    expect(result).toMatchObject({ sent: 0, skipped: 2 });
    expect(voice.inputs).toEqual([]);
    expect(transport.sent).toEqual([]);
    expect(await stamp(unanswered.id)).toBeNull();
    expect(await stamp(opening.id)).toBeNull();
  });

  it('leaves alone a session past the window, one too young, and one with no inbound yet', async () => {
    await seed({ createdAt: new Date(NOW.getTime() - 25 * HOUR) });
    await seed({ updatedAt: new Date(NOW.getTime() - 30_000) });
    await seed({ transcript: [] });
    await seed({
      transcript: [
        { direction: 'in', body: 'hi' },
        { direction: 'out', body: "Hey, it's Hale. What's your postal code?" },
      ],
    });
    const transport = new FakeTransport();
    const voice = composer();

    const result = await runFirstReplyRecoveryCron(db.database, deps(transport, voice), NOW);

    expect(result.sent).toBe(0);
    expect(voice.inputs).toEqual([]);
    expect(transport.sent).toEqual([]);
  });

  it('answers an 11:30 p.m. text at 8:00 a.m., and tells the model how long it waited', async () => {
    /** 11:30 p.m. America/Toronto, Fri 28 Aug 2026 (EDT). */
    const late = new Date('2026-08-29T03:30:00.000Z');
    /** 8:00 a.m. the next morning — quiet hours have just ended, and the text is 8.5h old. */
    const morning = new Date('2026-08-29T12:00:00.000Z');
    // An Eastern-zone place: its night is read on its own clock.
    const { id, phone } = await seed({
      createdAt: late,
      updatedAt: late,
      place: { city: '', areaCoarse: 'K2P', postalCode: 'K2P' },
    });
    const transport = new FakeTransport();
    const voice = composer();

    const night = await runFirstReplyRecoveryCron(
      db.database,
      deps(transport, voice),
      new Date(late.getTime() + 3 * 60_000),
    );
    expect(night.sent).toBe(0);
    expect(voice.inputs).toEqual([]);
    expect(await stamp(id)).toBeNull();

    const answered = await runFirstReplyRecoveryCron(db.database, deps(transport, voice), morning);
    expect(answered.sent).toBe(1);
    expect(transport.sent.map((message) => message.to)).toEqual([phone]);
    const brief = voice.inputs[0];
    expect(brief).toBeDefined();
    if (!brief) return;
    expect(friendVoiceContext(brief)).toMatchObject({
      lastInbound: { minutesAgo: 8 * 60 + 30, overnight: true, yesterday: true },
    });
  });

  it('holds the whole tick while the provider pre-flight reports an incident', async () => {
    const { id } = await seed();
    const transport = new FakeTransport();
    const voice = composer();

    const result = await runFirstReplyRecoveryCron(
      db.database,
      deps(transport, voice, {
        preflight: async () => ({
          proceed: false,
          abort: {
            failure: 'billing',
            httpStatus: 400,
            errorType: 'invalid_request_error',
            alerted: true,
          },
        }),
      }),
      NOW,
    );

    expect(result.held).toMatchObject({ failure: 'billing', skipped: 1 });
    expect(voice.inputs).toEqual([]);
    expect(transport.sent).toEqual([]);
    expect(await stamp(id)).toBeNull();
  });

  it('stops after two failed recovery sends and pages #ops once', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', 'https://hooks.slack.example/ops');
    const pages: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        pages.push(String(init?.body ?? ''));
        return new Response(null, { status: 200 });
      }),
    );
    const { id } = await seed();
    const transport = new FakeTransport();
    const failing: FriendVoiceComposer = {
      async compose() {
        throw new Error('model down');
      },
    };

    const later = new Date(NOW.getTime() + 3 * MINUTE);
    await runFirstReplyRecoveryCron(db.database, deps(transport, failing), NOW);
    await runFirstReplyRecoveryCron(db.database, deps(transport, failing), later);
    await runFirstReplyRecoveryCron(
      db.database,
      deps(transport, failing),
      new Date(later.getTime() + 3 * MINUTE),
    );

    expect(transport.sent).toEqual([]);
    const unsent = pages.filter((body) => body.includes('reason=model_failed'));
    const capped = pages.filter((body) => body.includes('stopped after 2 attempts'));
    expect(unsent).toHaveLength(1);
    expect(capped).toHaveLength(1);
    expect(pages.join('\n')).not.toContain('voice_unavailable');
    expect(await stamp(id)).toEqual(later);
  });

  it('leaves a text the drain still owns, and answers one the drain has given up', async () => {
    const owned = await seed({ state: 'awaiting_place' });
    const [ownedSession] = await db.database
      .select({ lastProviderId: schema.smsIntakeSessions.lastProviderId })
      .from(schema.smsIntakeSessions)
      .where(eq(schema.smsIntakeSessions.id, owned.id));
    await db.database.insert(schema.linqInboundEvents).values({
      eventId: 'evt-owned',
      providerMessageId: ownedSession?.lastProviderId,
      createdAt: NOW,
    });
    const ownedVoice = composer();
    const ownedTransport = new FakeTransport();

    const held = await runFirstReplyRecoveryCron(
      db.database,
      deps(ownedTransport, ownedVoice),
      NOW,
    );

    expect(held.drainHeld).toBe(1);
    expect(held.sent).toBe(0);
    expect(ownedVoice.inputs).toEqual([]);
    expect(ownedTransport.bodies()).toEqual([]);
    expect(await stamp(owned.id)).toBeNull();

    const aged = await seed({ state: 'awaiting_place' });
    const [agedSession] = await db.database
      .select({ lastProviderId: schema.smsIntakeSessions.lastProviderId })
      .from(schema.smsIntakeSessions)
      .where(eq(schema.smsIntakeSessions.id, aged.id));
    await db.database.insert(schema.linqInboundEvents).values({
      eventId: 'evt-aged',
      providerMessageId: agedSession?.lastProviderId,
      createdAt: new Date(NOW.getTime() - LINQ_INTAKE_DRAIN_OWNS_MS - MINUTE),
    });
    const agedVoice = composer();
    const agedTransport = new FakeTransport();

    const released = await runFirstReplyRecoveryCron(
      db.database,
      deps(agedTransport, agedVoice),
      NOW,
    );

    expect(released.sent).toBe(1);
    expect(agedTransport.bodies()).toEqual(["Hey, it's Hale. What's your postal code?"]);
    expect(await stamp(aged.id)).toEqual(NOW);
  });
});
