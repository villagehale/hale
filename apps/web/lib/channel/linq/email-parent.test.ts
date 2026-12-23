import { createHmac } from 'node:crypto';
import { type Database, schema } from '@hale/db';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivityQuery } from '~/lib/channel/activity/deidentify';
import type { ActivityFindOptions, ActivityFinder } from '~/lib/channel/activity/lane';
import type { InboundRouteDeps } from '~/lib/channel/inbound-route';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeRadar,
  fakeSilentAnswerComposer,
  makeFakeDb,
} from '~/lib/channel/intake/fakes';
import type { FriendVoiceInput } from '~/lib/channel/intake/friend-voice';
import type { IntakeDeps } from '~/lib/channel/intake/machine';
import {
  EMPTY_ONBOARDING_CAPTURE,
  type OnboardingCapture,
} from '~/lib/channel/intake/onboarding-turn';
import {
  scriptedFriendVoice,
  withModelFields,
} from '~/lib/channel/intake/scripted-friend-voice.fixture';
import {
  SCRIPTED_START_CONFIRMATION,
  SCRIPTED_STOP_CONFIRMATION,
} from '~/lib/channel/intake/scripted-opt-out-reader.fixture';
import { loadOpenSession } from '~/lib/channel/intake/session';
import { FakeTransport } from '~/lib/channel/intake/transport';
import type { CrisisUnanswered } from '~/lib/channel/voice/said-line';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { decryptString } from '~/lib/crypto/string-cipher';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { handleLinqInboundRequest } from './inbound';

/**
 * A 1:1 iMessage whose Apple ID is an email is a parent text. The email-handle
 * lane used to answer without a family and without a search, then tell them to
 * text from a mobile. Resend inbound is a different door and is not this.
 */

const ENC_KEY = Buffer.alloc(32, 7).toString('base64');
const KEY_BYTES = Buffer.alloc(32, 9);
const SECRET = `whsec_${KEY_BYTES.toString('base64')}`;
const API_KEY = 'linq_test_key_not_a_secret';
const APP_URL = 'https://app.villagehale.com';
const INBOUND_URL = `${APP_URL}/api/channels/linq/inbound?version=2026-02-03`;
const EMAIL = 'Parent.One@icloud.com';
const EMAIL_KEY = 'parent.one@icloud.com';
const CHAT_ID = '8f392755-6865-4b18-880a-227f9d8b458f';
const NOW = new Date('2026-12-15T16:00:00.000Z');
const TS = String(Math.floor(NOW.getTime() / 1000));
const PREFILL = "Hey Hale, what's going on? (via eemf)";
const REFUSAL = /own mobile|from an email|came from an email address/i;

function sign(body: string): string {
  const mac = createHmac('sha256', KEY_BYTES).update(`evt_fixture.${TS}.${body}`).digest('base64');
  return `v1,${mac}`;
}

function messageBody(text: string, messageId: string, sentAt: Date = NOW): string {
  return JSON.stringify({
    api_version: 'v3',
    webhook_version: '2026-02-03',
    event_type: 'message.received',
    event_id: 'evt_fixture',
    created_at: NOW.toISOString(),
    data: {
      chat: { id: CHAT_ID, is_group: false },
      id: messageId,
      direction: 'inbound',
      sender_handle: { handle: EMAIL, is_me: false },
      from_handle: { handle: EMAIL, is_me: false },
      parts: [{ type: 'text', value: text }],
      sent_at: sentAt.toISOString(),
      service: 'iMessage',
    },
  });
}

function request(body: string): Request {
  return new Request(INBOUND_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'webhook-id': 'evt_fixture',
      'webhook-timestamp': TS,
      'webhook-signature': sign(body),
    },
    body,
  });
}

function harness(options?: {
  finder?: ActivityFinder;
  intake?: Partial<IntakeDeps>;
  database?: Database;
  now?: () => Date;
}): {
  fake: ReturnType<typeof makeFakeDb>;
  transport: FakeTransport;
  deps: InboundRouteDeps;
  calls: { query: ActivityQuery; options?: ActivityFindOptions }[];
} {
  const fake = makeFakeDb();
  const transport = new FakeTransport();
  const calls: { query: ActivityQuery; options?: ActivityFindOptions }[] = [];
  const now = options?.now ?? (() => NOW);
  const weekFinder: ActivityFinder = options?.finder ?? {
    async find(query, options) {
      calls.push({ query, options });
      return {
        found: true,
        picks: [
          {
            name: 'Beginner Ballet',
            ageFit: 'Age at least 3 yrs but less than 6 yrs',
            when: 'Tuesdays 4:00 PM',
            price: null,
            sourceName: 'City of Toronto',
            source: 'web',
            url: 'https://www.toronto.ca/explore-enjoy/recreation/dance/',
          },
        ],
      };
    },
  };
  const intake: IntakeDeps = {
    transport,
    threadMessage: async () => 'conv-1',
    extractor: new FakeExtractor([{ children: [], postalCode: null }]),
    intentReader: new FakeIntentReader([]),
    radar: fakeRadar,
    answerComposer: fakeSilentAnswerComposer,
    friendVoice: {
      async compose(input: FriendVoiceInput) {
        return compose(input);
      },
    },
    openQuestions: fakeNoOpenQuestions,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => now().getTime()),
    weekFinder,
    ...(options?.now ? {} : { now: NOW }),
    ...options?.intake,
  };
  return {
    fake,
    transport,
    calls,
    deps: {
      database: options?.database ?? fake.db,
      intake: () => intake,
      enqueue: async () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
      countOutcome: async () => {},
      now,
      markRead: async () => ({ status: 'accepted' }),
    } as InboundRouteDeps,
  };
}

async function compose(input: FriendVoiceInput) {
  const words = input.parentWords.trim();
  if (words === 'Toronto, 3') {
    return withModelFields(input, {
      reply: 'Toronto, and a 3-year-old. What are their names?',
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        city: 'Toronto',
        children: [{ name: null, ageMonths: 36, agePrecision: 'years' as const }],
        language: 'en' as const,
      },
    });
  }
  if (input.step === 'kids_names' && words === 'A') {
    const turn = await scriptedFriendVoice.compose(input);
    const capture = turn.capture as OnboardingCapture;
    return {
      ...turn,
      capture: {
        ...capture,
        children: [{ name: 'A', ageMonths: null, agePrecision: null }],
      },
    };
  }
  if (/dance/i.test(words)) {
    if (input.findLines.length === 0 && input.search?.ran !== true) {
      return withModelFields(input, {
        reply: 'Nothing came up for dance just now.',
        asks: false,
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          findAsk: 'dance',
          activities: [{ child: null, activity: 'dance', when: null }],
          language: 'en' as const,
        },
      });
    }
    return withModelFields(input, {
      reply: 'Beginner Ballet is on Tuesdays.\n\nWant that one?',
      asks: true,
      capture: {
        ...EMPTY_ONBOARDING_CAPTURE,
        findAsk: 'dance',
        activities: [{ child: null, activity: 'dance', when: null }],
        language: 'en' as const,
      },
    });
  }
  return scriptedFriendVoice.compose(input);
}

beforeEach(() => {
  process.env.APP_ENCRYPTION_KEY = ENC_KEY;
  vi.stubEnv('LINQ_API_KEY', API_KEY);
  vi.stubEnv('LINQ_WEBHOOK_SECRET', SECRET);
  vi.stubEnv('EMAIL_HANDLE_INTAKE_ENABLED', 'true');
  vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
  vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
  vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'true');
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'false');
});

afterEach(() => {
  process.env.APP_ENCRYPTION_KEY = '';
  vi.unstubAllEnvs();
});

describe('an iMessage from an Apple ID email', () => {
  it('onboards the first text instead of refusing it, and keeps the source tag', async () => {
    const { transport, deps } = harness();
    const body = messageBody(PREFILL, 'msg-hello');

    const res = await handleLinqInboundRequest(request(body), deps);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ outcome: 'intake' });
    const sent = transport.bodies().join('\n');
    expect(sent.length).toBeGreaterThan(0);
    expect(sent).not.toMatch(REFUSAL);
    const session = await loadOpenSession(deps.database, EMAIL_KEY);
    expect(session?.sourceCode).toBe('eemf');
    expect(session?.phoneHash).toBe(phoneBlindIndex(EMAIL_KEY));
  });

  it("runs find for the family's dance ask instead of an empty refusal", async () => {
    const { fake, transport, deps, calls } = harness();
    const say = async (text: string, id: string) => {
      const res = await handleLinqInboundRequest(request(messageBody(text, id)), deps);
      expect(res.status).toBe(200);
      return res.json();
    };

    await say(PREFILL, 'msg-hello');
    await say('Toronto, 3', 'msg-place');
    await say('A', 'msg-name');
    expect(calls.length).toBeGreaterThan(0);
    const before = transport.bodies().length;
    await say('Anything in dance?', 'msg-dance');

    const dance = calls.filter((call) => call.options?.toronto?.keyword === 'dance');
    expect(dance.length).toBeGreaterThan(0);
    expect(dance[0]?.query.subject).toBe('dance');
    const sent = transport.bodies().slice(before).join('\n');
    expect(sent).toMatch(/Beginner Ballet/);
    expect(sent).not.toMatch(REFUSAL);
    expect(fake.rows(schema.families)).toHaveLength(1);
    expect(fake.rows(schema.parentChannels)).toEqual([
      expect.objectContaining({ phoneE164Hash: phoneBlindIndex(EMAIL_KEY) }),
    ]);
  });

  it('sends a 911 text the crisis reply and does not keep onboarding', async () => {
    const pages: CrisisUnanswered[] = [];
    const { transport, deps } = harness({ intake: crisisIntake(pages, true) });

    const res = await handleLinqInboundRequest(request(messageBody('911', 'msg-911')), deps);

    expect(res.status).toBe(200);
    expect(transport.bodies()).toEqual(['Call 911 now.']);
    expect(transport.bodies().join('\n')).not.toMatch(REFUSAL);
    expect(pages).toEqual([]);
    expect(transport.sent.map((message) => message.to)).toEqual(['unaddressed']);
  });

  it('pages when a 911 text has no sendable reply, and sends nothing', async () => {
    const pages: CrisisUnanswered[] = [];
    const { transport, deps } = harness({ intake: crisisIntake(pages, false) });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await handleLinqInboundRequest(request(messageBody('911', 'msg-911-page')), deps);

    expect(res.status).toBe(200);
    expect(transport.sent).toEqual([]);
    expect(
      pages.map((page) => ({ kind: page.kind, where: page.where, reason: page.reason })),
    ).toEqual([{ kind: 'emergency', where: 'intake crisis', reason: 'no_writer' }]);
  });
});

describe('the email key is not a phone number', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.close();
  });

  it('is stored on the family, revoked by stop, and never dialed', async () => {
    const clock = { at: new Date(NOW) };
    const fetches: { url: string; body: string }[] = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetches.push({ url, body: typeof init?.body === 'string' ? init.body : '' });
      return realFetch(input, init);
    });
    try {
      const { transport, deps } = harness({ database: db.database, now: () => clock.at });
      const say = async (text: string, id: string, sentAt?: Date) => {
        const res = await handleLinqInboundRequest(request(messageBody(text, id, sentAt)), deps);
        expect(res.status).toBe(200);
        return res.json() as Promise<{ outcome: string }>;
      };

      await say(PREFILL, 'row-hello');
      await say('Toronto, 3', 'row-place');
      await say('A', 'row-name');

      const families = await db.database.select().from(schema.families);
      expect(families).toHaveLength(1);
      const channels = await db.database.select().from(schema.parentChannels);
      expect(channels).toHaveLength(1);
      const channel = channels[0];
      expect(channel?.phoneE164Hash).toBe(phoneBlindIndex(EMAIL_KEY));
      expect(decryptString(channel?.phoneE164Encrypted ?? '')).toBe(EMAIL_KEY);
      expect(await resolveSendablePhone(db.database, channel?.userId ?? '')).toBeNull();

      const beforeStop = transport.sent.length;
      await say('stop', 'row-stop');
      expect(transport.sent.slice(beforeStop).map((message) => message.body)).toEqual([
        SCRIPTED_STOP_CONFIRMATION,
      ]);
      const revoked = await db.database.select().from(schema.parentChannels);
      expect(revoked).toHaveLength(1);
      expect(revoked[0]?.revokedAt).not.toBeNull();

      const beforeQuiet = transport.sent.length;
      await say('hello again', 'row-after-stop');
      expect(transport.sent.slice(beforeQuiet)).toEqual([]);

      clock.at = new Date(NOW.getTime() + 60_000);
      const beforeStart = transport.sent.length;
      await say('start', 'row-start', clock.at);
      expect(transport.sent.slice(beforeStart).map((message) => message.body)).toEqual([
        SCRIPTED_START_CONFIRMATION,
      ]);
      const after = await db.database.select().from(schema.parentChannels);
      expect(after.filter((row) => row.revokedAt == null)).toHaveLength(1);
      expect(after.filter((row) => row.revokedAt != null)).toHaveLength(1);
      for (const row of after) expect(decryptString(row.phoneE164Encrypted)).toBe(EMAIL_KEY);
      expect(await resolveSendablePhone(db.database, after[0]?.userId ?? '')).toBeNull();

      expect(transport.sent.length).toBeGreaterThan(0);
      for (const message of transport.sent) expect(message.to).toBe('unaddressed');
      for (const call of fetches) {
        expect(call.url.toLowerCase()).not.toContain('twilio');
        expect(call.body.toLowerCase()).not.toContain(EMAIL_KEY);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  }, 60_000);
});

function crisisIntake(pages: CrisisUnanswered[], writer: boolean): Partial<IntakeDeps> {
  return {
    optOutReader: {
      read: async () => ({ intent: 'crisis_emergency', confirmation: '', language: 'en' }),
    },
    ...(writer ? { saidLine: { write: async () => 'Call 911 now.' } } : {}),
    crisisPager: {
      record: async () => {},
      page: async (alert) => {
        pages.push(alert);
        return 'paged';
      },
    },
  };
}
