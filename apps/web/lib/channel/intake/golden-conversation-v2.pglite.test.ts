import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeInboundText } from '~/lib/channel/inbound-route';
import { HALE_CONTACT_FIRST_NAME } from '~/lib/channel/linq/contact-card';
import { LinqSendError } from '~/lib/channel/linq/transport';
import { StructuredOutputError } from '~/lib/pipeline/structured';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeSilentAnswerComposer,
} from './fakes';
import type { FriendComposeOptions, FriendVoiceInput } from './friend-voice';
import { type ScriptedTurn, findResult, v2Turn } from './golden-conversation-v2.fixture';
import { KID_PROFILE_FACT_KEY } from './kid-profile-facts';
import type { IntakeDeps } from './machine';
import type { KidActivity } from './onboarding-turn';
import type { OptOutReader } from './opt-out-reader';
import { scriptedOptOutRead } from './scripted-opt-out-reader.fixture';
import { FakeTransport, type InboundMessage } from './transport';

/**
 * VIL-721 · what the in-thread walk keeps, on real Postgres through the real machine:
 * the kids' names, ages and activities, each read by the model (a stand-in at the
 * composer port drives the walk) and each in family memory with its provenance.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165551234';
const CHAT = '8f392755-6865-4b18-880a-227f9d8b458f';
const GROUP_CHAT = '5b7c1e52-0d55-4a0e-9c55-0c4a4f6f2b11';
const T0 = new Date('2026-07-30T12:00:00.000Z');
const FROM = '+15555550100';
const LINK = /https:\/\/\S+/g;

function conversation(
  database: TestDb['database'],
  compose: (input: FriendVoiceInput, options?: FriendComposeOptions) => ScriptedTurn = v2Turn,
  extras: { optOutReader?: OptOutReader } = {},
) {
  const transport = new FakeTransport();
  const events: { event: string; properties: Record<string, unknown> }[] = [];
  const seen: FriendVoiceInput[] = [];
  let clock = new Date(T0.getTime() - 60_000);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/contact_card') && (init?.method ?? 'GET') === 'GET') {
        return Response.json({
          contact_cards: [
            { phone_number: FROM, first_name: HALE_CONTACT_FIRST_NAME, is_active: true },
          ],
        });
      }
      if (target.includes('/contact_card')) {
        return Response.json({
          phone_number: FROM,
          first_name: HALE_CONTACT_FIRST_NAME,
          is_active: true,
        });
      }
      return new Response(null, { status: 204 });
    }),
  );
  const deps = (): IntakeDeps => ({
    transport,
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([{ children: [], postalCode: null }]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: { compose: async () => findResult() },
    answerComposer: fakeSilentAnswerComposer,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => clock.getTime()),
    friendVoice: {
      async compose(input: FriendVoiceInput, options?: FriendComposeOptions) {
        seen.push(input);
        return compose(input, options);
      },
    },
    ...(extras.optOutReader ? { optOutReader: extras.optOutReader } : {}),
    capture: async (event, _distinctId, properties) => {
      events.push({ event, properties: (properties ?? {}) as Record<string, unknown> });
      return 'sent' as const;
    },
    now: clock,
  });
  let sequence = 0;
  return {
    transport,
    events,
    seen,
    say: async (
      body: string,
      where: { group?: boolean; providerAnsweredKeyword?: 'stop' | 'start' | 'help' | null } = {},
    ) => {
      sequence += 1;
      clock = new Date(clock.getTime() + 60_000);
      vi.setSystemTime(clock);
      const sentFrom = transport.bodies().length;
      const inbound: InboundMessage = {
        from: PHONE,
        body,
        providerId: `v2-pg-${sequence}`,
        receivedAt: clock,
        transport: 'imessage',
        chatId: where.group ? GROUP_CHAT : CHAT,
        ...(where.group ? { isGroup: true } : {}),
        ...(where.providerAnsweredKeyword
          ? { providerAnsweredKeyword: where.providerAnsweredKeyword }
          : {}),
      };
      await routeInboundText(
        {
          database,
          log: { info: () => undefined, warn: () => undefined, error: () => undefined },
          countOutcome: async () => undefined,
          intake: () => ({ ...deps(), now: clock }),
          enqueue: async () => undefined,
          now: () => clock,
        },
        inbound,
      );
      return { bodies: transport.bodies().slice(sentFrom) };
    },
  };
}

function linksIn(bodies: readonly string[]): string[] {
  return bodies.flatMap((body) => body.match(LINK) ?? []);
}

describe('VIL-721 what the walk keeps, on Postgres', () => {
  let db: TestDb;

  beforeEach(async () => {
    process.env.APP_ENCRYPTION_KEY = KEY;
    db = await createTestDb();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    // Pinned, not assumed: the flags-on CI job turns every default-off flag on, and this
    // stand-in does not fill the marks the model-fields flag would require.
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'false');
    vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'false');
    // It replaces the Family page the join link is made on, and the co-parent step then waits.
    vi.stubEnv('INTEREST_PASSPORT_ENABLED', 'false');
    vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
    vi.stubEnv('LINQ_FROM_E164', FROM);
    vi.stubEnv('APP_URL', 'https://app.example.com');
  });

  afterEach(async () => {
    process.env.APP_ENCRYPTION_KEY = '';
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    await db.close();
  });

  const facts = () => db.database.select().from(schema.familyMemoryFacts);
  const audited = (action: string) =>
    db.database.select().from(schema.auditLog).where(eq(schema.auditLog.actionTaken, action));

  it('walks postal, kids, ages, a short confirm, name, ONE Google link, schedule, co-parent', async () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    const talk = conversation(db.database);
    expect((await talk.say('hi')).bodies.join('\n')).toMatch(/postal code\?$/);
    expect((await talk.say('M5V 2T6')).bodies.join('\n')).toMatch(/kids' names\?$/);
    expect((await talk.say('Maya')).bodies.join('\n')).toMatch(/How old are your kids\?$/);

    // No program list on the reply that first knows the kids. One short confirm, then the question.
    const shown = await talk.say("she's 4");
    expect(shown.bodies.join('\n')).not.toContain('Swim at the rec centre');
    expect(shown.bodies[0]).toMatch(/^Got it:/);
    expect(shown.bodies.at(-1)).toMatch(/already do.*\?$/);

    // First text at T0, the kids confirmed on the fourth text, three minutes in.
    const completed = talk.events.find((entry) => entry.event === 'intake_completed');
    expect(completed?.properties.duration_s).toBe(180);
    expect(Number(completed?.properties.duration_s)).toBeLessThan(600);

    const named = await talk.say('she swims on Saturdays');
    expect(named.bodies.join('\n')).toMatch(/What should I call you\?$/);

    // One link, for both. No per-provider link, ever.
    const google = await talk.say('Dana');
    const googleText = google.bodies.join('\n');
    expect(googleText.replace(LINK, '')).toMatch(/Gmail and calendar/);
    expect(googleText).toMatch(/unverified app/);
    expect(linksIn(google.bodies)).toHaveLength(1);
    expect(linksIn(google.bodies)[0]).toContain('to=google');

    const yes = await talk.say('yes');
    expect(yes.bodies.join('\n')).toContain('Tap it when');
    expect(yes.bodies.join('\n')).not.toContain('?');
    expect(linksIn(yes.bodies)).toEqual([]);

    expect((await talk.say('ok')).bodies.join('\n')).toMatch(/weekly reminder\?$/);
    expect((await talk.say('yes')).bodies.join('\n')).toBe(
      'Done, a weekly reminder for the first one.',
    );
    expect((await talk.say('sounds good')).bodies.join('\n')).toMatch(/other parent\?$/);

    const all = talk.transport.bodies();
    expect(linksIn(all)).toHaveLength(1);
    expect(all.join('\n')).not.toMatch(/to=gmail|to=gcal/);
    expect(all.join('\n')).not.toMatch(/booked|enrolled|signed up|registered/i);
  });

  it('a no-thanks to the open Google ask declines Google and keeps the chat', async () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    const talk = conversation(db.database, v2Turn, {
      optOutReader: {
        read: async (input) =>
          input.text.trim().toLowerCase() === 'ok no thanks'
            ? { intent: 'stop', confirmation: 'Got it, I will not text you again.' }
            : scriptedOptOutRead(input.text),
      },
    });
    await talk.say('hi');
    await talk.say('M5V 2T6');
    await talk.say('Maya');
    await talk.say("she's 4");
    await talk.say('she swims on Saturdays');
    await talk.say('Dana');
    const declined = await talk.say('ok no thanks');
    const text = declined.bodies.join('\n');
    expect(text).not.toMatch(/will not text you again/);
    expect(text).toMatch(/\?$/);
  });

  it('a real stop while the Google offer is open still stops', async () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    const talk = conversation(db.database, v2Turn);
    for (const words of ['hi', 'M5V 2T6', 'Maya', "she's 4", 'she swims on Saturdays', 'Dana']) {
      await talk.say(words);
    }
    const stopped = await talk.say('stop');
    expect(stopped.bodies.join('\n')).toContain('Done, you will not hear from me again.');
  });

  it('a carrier STOP while the Google offer is open stops, even when the words decline the offer', async () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    const talk = conversation(db.database, v2Turn, {
      optOutReader: {
        read: async (input) =>
          input.text.trim().toLowerCase() === 'ok no thanks'
            ? { intent: 'stop', confirmation: 'Got it, I will not text you again.' }
            : scriptedOptOutRead(input.text),
      },
    });
    for (const words of ['hi', 'M5V 2T6', 'Maya', "she's 4", 'she swims on Saturdays', 'Dana']) {
      await talk.say(words);
    }
    const stopped = await talk.say('ok no thanks', { providerAnsweredKeyword: 'stop' });
    // The carrier already sent the STOP confirmation, so Hale sends nothing and does not continue.
    expect(stopped.bodies.join('\n')).not.toMatch(/\?/);
    const [session] = await db.database.select().from(schema.smsIntakeSessions);
    expect(session?.state).toBe('stopped');
  });

  const readAs = (ask: string, handOff: string) => (input: FriendVoiceInput) => {
    const turn = v2Turn(input);
    if (input.parentWords !== ask) return turn;
    return { ...turn, capture: { ...turn.capture, handOff } as ScriptedTurn['capture'] };
  };

  const handedOff = () =>
    db.database
      .select({ after: schema.auditLog.after, audience: schema.auditLog.audience })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'onboarding_walk_handed_off'));

  it.each([
    ['give me a fresh one', 'fresh_link'],
    ['take Hale off my Google account', 'disconnect_google'],
    ['remove my gmail access', 'disconnect_gmail'],
    ['please stop reading my email', 'disconnect_gmail'],
  ])('lit, the model reads %j as %s and the turn leaves the walk', async (ask, read) => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    const talk = conversation(db.database, readAs(ask, read));
    for (const words of ['hi', 'M5V 2T6', 'Maya', "she's 4", 'she swims on Saturdays', 'Dana']) {
      await talk.say(words);
    }
    await talk.say('yes');

    const turn = await talk.say(ask);

    expect(turn.bodies).toEqual([]);
    expect(talk.seen.map((input) => input.parentWords)).toContain(ask);
    const inbound = await db.database
      .select({ body: schema.channelMessages.body, category: schema.channelMessages.category })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.direction, 'in'));
    expect(inbound.filter((row) => row.body === ask)).toEqual([{ body: ask, category: 'reply' }]);
    const [parent] = await db.database.select().from(schema.users);
    expect(await handedOff()).toEqual([{ after: { read }, audience: parent?.id }]);
    const [session] = await db.database.select().from(schema.smsIntakeSessions);
    expect(session?.closedAt).toBeNull();
  });

  it('lit, an answer that only sounds like a link ask stays in the walk', async () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    const answer = 'the swim one, her old pass, it expired';
    const talk = conversation(db.database);
    for (const words of ['hi', 'M5V 2T6', 'Maya', "she's 4", 'she swims on Saturdays', 'Dana']) {
      await talk.say(words);
    }
    await talk.say('yes');

    const turn = await talk.say(answer);

    expect(talk.seen.map((input) => input.parentWords)).toContain(answer);
    expect(turn.bodies.length).toBeGreaterThan(0);
    expect(await handedOff()).toEqual([]);
  });

  it('lit, a new-link read before any link went out stays in the walk', async () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    const ask = 'can you send that again';
    const talk = conversation(db.database, readAs(ask, 'fresh_link'));
    for (const words of ['hi', 'M5V 2T6', 'Maya', "she's 4"]) await talk.say(words);

    const turn = await talk.say(ask);

    expect(turn.bodies.length).toBeGreaterThan(0);
    expect(await handedOff()).toEqual([]);
  });

  it('dark, a stray hand-off field moves nothing', async () => {
    const ask = 'take Hale off my Google account';
    const talk = conversation(db.database, readAs(ask, 'disconnect_google'));
    for (const words of ['hi', 'M5V 2T6', 'Maya', "she's 4", 'Dana']) await talk.say(words);

    await talk.say(ask);

    expect(talk.seen.map((input) => input.parentWords)).toContain(ask);
    expect(await handedOff()).toEqual([]);
    const inbound = await db.database
      .select({ body: schema.channelMessages.body, category: schema.channelMessages.category })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.direction, 'in'));
    expect(inbound.filter((row) => row.body === ask)).toEqual([{ body: ask, category: 'intake' }]);
  });

  describe.each([
    ['refused', () => new LinqSendError('2001', 400, true)],
    ['unclear', () => new LinqSendError('timeout', 0, false)],
  ])('lit, the Google ask fails (%s)', (kind, failure) => {
    it('sends no keyless copy of the ask, and the next turn retries through the card', async () => {
      vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
      const talk = conversation(db.database);
      const real = talk.transport.send.bind(talk.transport);
      const attempts: { body: string; key: string | undefined }[] = [];
      let failNext = true;
      vi.spyOn(talk.transport, 'send').mockImplementation(async (input) => {
        if (input.body.includes('Gmail and calendar')) {
          attempts.push({ body: input.body, key: input.sendKey });
          if (failNext) {
            failNext = false;
            throw failure();
          }
        }
        return real(input);
      });
      for (const words of ['hi', 'M5V 2T6', 'Maya', "she's 4", 'she swims on Saturdays', 'Dana']) {
        await talk.say(words);
      }

      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.key).toBeTruthy();
      expect(linksIn(talk.transport.bodies())).toEqual([]);

      await talk.say('hello?');

      expect(attempts).toHaveLength(2);
      expect(attempts.every((attempt) => Boolean(attempt.key))).toBe(true);
      if (kind === 'unclear') expect(attempts[1]?.key).toBe(attempts[0]?.key);
      else expect(attempts[1]?.key).not.toBe(attempts[0]?.key);
      expect(linksIn(talk.transport.bodies())).toHaveLength(1);
    });
  });

  describe('lit, "not right now, maybe later" to the Google link (VIL-883)', () => {
    const WEBHOOK = 'https://hooks.example.com/ops';
    const LATER = 'not right now, maybe later';
    const UP_TO_GOOGLE = ['hi', 'M5V 2T6', 'Maya', "she's 4", 'she swims on Saturdays', 'Dana'];

    /** The reported turn: call markup in the full draft, then a retry that reads the later and asks nothing. */
    const markupThenNoAsk = (input: FriendVoiceInput, options?: FriendComposeOptions) => {
      const turn = v2Turn(input);
      if (input.parentWords !== LATER) return turn;
      if (options?.prompt !== 'short') {
        throw new StructuredOutputError('reply', 'tool_markup', 'tool_use', null, 'markup');
      }
      return {
        reply: 'No problem, maybe later.',
        capture: { ...turn.capture, googleLater: true },
        asks: false,
      };
    };

    const pagesPosted = () =>
      vi
        .mocked(fetch)
        .mock.calls.filter(([url]) => String(url) === WEBHOOK)
        .map(([, init]) => (JSON.parse(String(init?.body)) as { text: string }).text);

    beforeEach(() => {
      vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
      vi.stubEnv('VERCEL_ENV', 'production');
      vi.stubEnv('OPS_SLACK_WEBHOOK_URL', WEBHOOK);
    });

    it('dark, as on main: nothing goes out, #ops is paged, and the next reply asks Google again', async () => {
      vi.stubEnv('GOOGLE_DECLINE_KEPT_ENABLED', 'false');
      const talk = conversation(db.database, markupThenNoAsk);
      for (const words of UP_TO_GOOGLE) await talk.say(words);

      expect((await talk.say(LATER)).bodies).toEqual([]);
      expect(pagesPosted()[0]).toMatch(
        /^onboarding friend voice unsent step=google reason=unusable(?: family=[0-9a-f]+)?(?: session=[0-9a-f]+)?$/,
      );
      expect(pagesPosted()[0]).toMatch(/family=|session=/);
      expect(pagesPosted()[0]).not.toMatch(/\+\d/);

      const next = await talk.say('nothing on the calendar this week really');
      expect(talk.seen.at(-1)?.step).toBe('google');
      expect(next.bodies.join('\n')).toMatch(/Gmail and calendar/);
      expect(await audited('onboarding_ask_declined')).toEqual([]);
    });

    it('lit: nothing goes out and #ops is paged, the later is kept, and Google is not asked again', async () => {
      vi.stubEnv('GOOGLE_DECLINE_KEPT_ENABLED', 'true');
      const talk = conversation(db.database, markupThenNoAsk);
      for (const words of UP_TO_GOOGLE) await talk.say(words);

      expect((await talk.say(LATER)).bodies).toEqual([]);
      expect(pagesPosted()[0]).toMatch(
        /^onboarding friend voice unsent step=google reason=unusable(?: family=[0-9a-f]+)?(?: session=[0-9a-f]+)?$/,
      );
      expect(pagesPosted()[0]).toMatch(/family=|session=/);
      expect(pagesPosted()[0]).not.toMatch(/\+\d/);
      expect((await audited('onboarding_ask_declined')).map((row) => row.after)).toEqual([
        { ask: 'google', choice: 'later' },
      ]);

      const next = await talk.say('nothing on the calendar this week really');
      expect(talk.seen.at(-1)?.step).toBe('schedule');
      expect(next.bodies.join('\n')).toMatch(/weekly reminder\?$/);
      expect(next.bodies.join('\n')).not.toMatch(/connect Gmail/);
    });
  });

  describe('lit, with group onboarding off, a group turn', () => {
    const UP_TO_NAME = ['hi', 'M5V 2T6', 'Maya', "she's 4", 'she swims on Saturdays'];

    beforeEach(() => {
      vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
      vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'false');
    });

    const openSession = async () => {
      const [session] = await db.database.select().from(schema.smsIntakeSessions);
      return { state: session?.state, closedAt: session?.closedAt };
    };

    it('never carries the sign-in link, and the parent gets it in their own thread', async () => {
      const talk = conversation(db.database);
      for (const words of UP_TO_NAME) await talk.say(words);

      const inGroup = await talk.say('Dana', { group: true });

      expect(inGroup.bodies.length).toBeGreaterThan(0);
      expect(linksIn(inGroup.bodies)).toEqual([]);
      expect(inGroup.bodies.join('\n')).not.toContain('unverified');

      const own = await talk.say('hello?');

      expect(linksIn(own.bodies)).toHaveLength(1);
      expect(linksIn(own.bodies)[0]).toContain('to=google');
      expect(linksIn(talk.transport.bodies())).toHaveLength(1);
    });

    it('holds a yes said in the group until their own thread', async () => {
      const yesInGroup = (input: FriendVoiceInput) => {
        const turn = v2Turn(input);
        return input.parentWords === 'connect my google'
          ? { ...turn, capture: { ...turn.capture, connectGoogle: true } }
          : turn;
      };
      const talk = conversation(db.database, yesInGroup);
      for (const words of [...UP_TO_NAME.slice(0, -1), 'she swims on Saturdays']) {
        await talk.say(words);
      }

      const inGroup = await talk.say('connect my google', { group: true });
      expect(linksIn(inGroup.bodies)).toEqual([]);

      const own = await talk.say('Dana');
      expect(linksIn(own.bodies)).toHaveLength(1);
    });

    it('does not close the walk while the Google item is still owed', async () => {
      const closing = (input: FriendVoiceInput) => {
        const turn = v2Turn(input);
        return input.parentWords === 'no group for us'
          ? { ...turn, capture: { ...turn.capture, coparentGroup: false } }
          : turn;
      };
      const talk = conversation(db.database, closing);
      for (const words of UP_TO_NAME) await talk.say(words);
      await talk.say('Dana', { group: true });
      await talk.say('yes', { group: true });
      await talk.say('no group for us', { group: true });

      const held = await openSession();
      expect(held.closedAt).toBeNull();
      expect(held.state).not.toBe('complete');
      expect(linksIn(talk.transport.bodies())).toEqual([]);

      const own = await talk.say('hello?');
      expect(linksIn(own.bodies)).toHaveLength(1);
    });

    it('hands the model no health activity, and its own thread still does', async () => {
      const therapy: KidActivity = {
        child: 'Maya',
        activity: 'speech therapy',
        when: 'Mondays',
        health: true,
      };
      const withTherapy = (input: FriendVoiceInput) => {
        const turn = v2Turn(input);
        return input.parentWords === 'she has speech therapy'
          ? { ...turn, capture: { ...turn.capture, activities: [therapy] } }
          : turn;
      };
      const talk = conversation(db.database, withTherapy);
      for (const words of ['hi', 'M5V 2T6', 'Maya', "she's 4", 'she has speech therapy']) {
        await talk.say(words);
      }

      await talk.say('Dana', { group: true });
      const groupInput = talk.seen.at(-1);
      expect(groupInput?.parentWords).toBe('Dana');
      expect(groupInput?.kidActivities).toEqual([]);

      await talk.say('hello?');
      const ownInput = talk.seen.at(-1);
      expect(ownInput?.parentWords).toBe('hello?');
      expect(ownInput?.kidActivities).toEqual([therapy]);
    });
  });

  it('dark, the same words stay in the walk, as they do on main', async () => {
    const talk = conversation(db.database);
    for (const words of ['hi', 'M5V 2T6', 'Maya', "she's 4", 'Dana']) await talk.say(words);

    await talk.say('give me a fresh one');

    expect(talk.seen.map((input) => input.parentWords)).toContain('give me a fresh one');
  });

  it('lit, keeps the name, the age and the activity, each with where it came from', async () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    const talk = conversation(db.database);
    for (const words of ['hi', 'M5V 2T6', 'Maya']) await talk.say(words);
    // No family yet: nothing can be kept, and nothing is.
    expect(await facts()).toEqual([]);

    await talk.say("she's 4");
    await talk.say('she swims on Saturdays');

    const [child] = await db.database.select().from(schema.children);
    const [parent] = await db.database.select().from(schema.users);
    const kept = await facts();
    expect(kept).toHaveLength(2);
    const profile = kept.find((row) => row.factKey === KID_PROFILE_FACT_KEY);
    const activity = kept.find((row) => row.factKey === 'kid-activity-swim-lessons');
    expect(profile).toMatchObject({
      childId: child?.id,
      factType: 'logistic',
      factValue: {
        schemaVersion: 1,
        kind: 'kid_profile',
        name: 'Maya',
        ageMonths: 48,
        agePrecision: 'years',
      },
      inferredBy: 'onboarding_thread_v2_record',
      sourceAudience: 'one_to_one',
      sourceUserId: parent?.id,
      memorySource: 'parent_message',
    });
    expect(activity).toMatchObject({
      childId: child?.id,
      factType: 'routine',
      factValue: {
        schemaVersion: 1,
        kind: 'kid_activity',
        activity: 'swim lessons',
        when: 'Saturdays',
      },
      inferredBy: 'onboarding_thread_v2',
      sourceAudience: 'one_to_one',
      sourceUserId: parent?.id,
      memorySource: 'parent_message',
    });
    // The activity's value never carries the kid's name: the row points at the child.
    expect(JSON.stringify(activity?.factValue)).not.toContain('Maya');

    const kidsKept = await audited('onboarding_kids_kept');
    expect(kidsKept.map((row) => row.after)).toEqual([{ count: 1 }]);
    const activitiesKept = await audited('onboarding_activities_kept');
    expect(activitiesKept.map((row) => row.after)).toEqual([{ count: 1, linked: 1 }]);
  });

  it('lit, a corrected age moves the record and the memory together', async () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    const talk = conversation(db.database, (input) => {
      const turn = v2Turn(input);
      if (input.parentWords !== 'actually she is 5') return turn;
      return {
        ...turn,
        capture: {
          ...turn.capture,
          children: [{ name: 'Maya', ageMonths: 60, agePrecision: 'years' as const }],
        },
      };
    });
    for (const words of ['hi', 'M5V 2T6', 'Maya', "she's 4"]) await talk.say(words);
    await talk.say('actually she is 5');

    const rows = (await facts()).filter((row) => row.factKey === KID_PROFILE_FACT_KEY);
    const live = rows.filter((row) => row.validUntil === null);
    expect(live).toHaveLength(1);
    expect(live[0]?.factValue).toMatchObject({ name: 'Maya', ageMonths: 60 });
    expect(rows.find((row) => row.validUntil !== null)?.factValue).toMatchObject({
      ageMonths: 48,
    });
  });

  it('lit, "nothing yet" keeps no activity', async () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    const talk = conversation(db.database);
    for (const words of ['hi', 'M5V 2T6', 'Maya', "she's 4", 'nothing yet']) await talk.say(words);
    const keys = (await facts()).map((row) => row.factKey);
    expect(keys).toEqual([KID_PROFILE_FACT_KEY]);
    expect(await audited('onboarding_activities_kept')).toEqual([]);
  });

  it('dark, the kids stay in the record and nothing new is kept', async () => {
    const talk = conversation(db.database);
    for (const words of ['hi', 'M5V 2T6', 'Maya', "she's 4"]) await talk.say(words);
    const [child] = await db.database.select().from(schema.children);
    expect(child?.name).toBe('Maya');
    expect(await facts()).toEqual([]);
    expect(await audited('onboarding_kids_kept')).toEqual([]);
  });
});
