import { schema } from '@hale/db';
import { asc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ActivityFinder } from '~/lib/channel/activity/lane';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { deriveDateOfBirth } from './derive';
import type { IntakeCollected } from './extract';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeSilentAnswerComposer,
} from './fakes';
import type { FriendVoiceInput } from './friend-voice';
import { type IntakeDeps, handleInboundSms } from './machine';
import { EMPTY_ONBOARDING_CAPTURE } from './onboarding-turn';
import { withModelFields } from './scripted-friend-voice.fixture';
import { FakeTransport, type InboundMessage } from './transport';

/**
 * Prod dummy d8e6a431, 4:21:19 PM HST. The parent had already named Maya, then
 * said they also had a 6-year-old Ada, then corrected the daughter to Ada.
 * The reply acknowledged Ada. The stored child, and the next turn, must use Ada.
 *
 * Postgres, because adding the second age writes a memory fact the intake fake
 * cannot evaluate.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165550993';
const NOW = new Date('2026-12-29T02:21:19.000Z');
const EARLIER = new Date('2026-12-27T02:21:19.000Z');
const EMPTY: IntakeCollected = { children: [], postalCode: null };
const SIBLING = 'I also have a 6-year-old daughter Ada.';
const CORRECTION = "Quick correction: my daughter's name is Ada, not Maya.";
const NEXT = 'We can keep talking over text';

let db: TestDb;

beforeEach(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  db = await createTestDb();
  vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
  vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
  vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'true');
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'false');
});

afterEach(async () => {
  process.env.APP_ENCRYPTION_KEY = '';
  vi.unstubAllEnvs();
  await db.close();
});

async function walk(options: { sibling: boolean }) {
  const seen: { words: string; names: (string | null)[] }[] = [];
  const finder: ActivityFinder = {
    async find() {
      return { found: false, reason: 'no_picks' };
    },
  };
  const transport = new FakeTransport();
  const deps: IntakeDeps = {
    transport,
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([EMPTY]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: {
      async compose() {
        throw new Error('radar catalog');
      },
    },
    answerComposer: fakeSilentAnswerComposer,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    weekFinder: finder,
    friendVoice: {
      async compose(input: FriendVoiceInput) {
        const words = input.parentWords.trim();
        seen.push({
          words,
          names: (input.children ?? []).map((child) => child.name),
        });
        if (words === 'Toronto, Maya is 7') {
          return withModelFields(input, {
            reply: 'Maya is 7, in Toronto.\n\nWant me to keep going?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              city: 'Toronto',
              children: [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' as const }],
              language: 'en' as const,
            },
          });
        }
        if (words === 'Alex') {
          return withModelFields(input, {
            reply: 'Thanks, Alex.\n\nWant me to keep going?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              parentName: 'Alex',
              language: 'en' as const,
            },
          });
        }
        if (words === SIBLING) {
          return withModelFields(input, {
            reply: 'Ada is 6, and Maya is 7.\n\nWant me to keep going?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              children: [
                { name: 'Ada', ageMonths: 72, agePrecision: 'years' as const, theirs: true },
              ],
              language: 'en' as const,
            },
          });
        }
        if (words === CORRECTION) {
          return withModelFields(input, {
            reply: 'Got it, Ada.\n\nWant me to keep going?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              children: [
                {
                  name: 'Ada',
                  ageMonths: 84,
                  agePrecision: 'years' as const,
                  corrects: 'Maya',
                },
              ],
              language: 'en' as const,
            },
          });
        }
        if (words === NEXT) {
          const stored = input.children?.[0]?.name ?? 'your child';
          return withModelFields(input, {
            reply: `Yes. We can keep talking over text, and I'll use ${stored}.\n\nWant me to keep going?`,
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              language: 'en' as const,
            },
          });
        }
        return withModelFields(input, {
          reply: 'Hey. What city are you in, and how old are the kids?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            language: 'en' as const,
          },
        });
      },
    },
    now: NOW,
  };
  let sequence = 0;
  const say = (body: string) => {
    sequence += 1;
    const inbound: InboundMessage = transport.inbound(PHONE, body, {
      providerId: `rename-${sequence}`,
      receivedAt: new Date(NOW.getTime() + sequence * 60_000),
    });
    return handleInboundSms(db.database, inbound, { ...deps, now: new Date(NOW) });
  };

  await say('Hey Hale');
  await say('Toronto, Maya is 7');
  await say('Alex');
  const named = await db.database.select({ name: schema.children.name }).from(schema.children);
  expect(named.map((row) => row.name)).toEqual(['Maya']);
  if (options.sibling) {
    await say(SIBLING);
    const still = await db.database
      .select({ name: schema.children.name })
      .from(schema.children)
      .orderBy(asc(schema.children.createdAt));
    expect(still.map((row) => row.name)).toEqual(['Maya', 'Ada']);
  }

  const beforeCorrection = transport.bodies().length;
  await say(CORRECTION);
  const correctionReply = transport.bodies().slice(beforeCorrection).join('\n');
  expect(correctionReply).toContain('Ada');
  const stored = await db.database
    .select({ name: schema.children.name })
    .from(schema.children)
    .orderBy(asc(schema.children.createdAt));
  expect(stored.map((row) => row.name)).toEqual(options.sibling ? ['Ada', 'Ada'] : ['Ada']);

  const beforeNext = transport.bodies().length;
  await say(NEXT);
  const nextTurn = seen.find((turn) => turn.words === NEXT);
  expect(nextTurn?.names.includes('Maya')).toBe(false);
  expect(nextTurn?.names.includes('Ada')).toBe(true);
  expect(transport.bodies().slice(beforeNext).join('\n')).toContain('Ada');
  expect(transport.bodies().slice(beforeNext).join('\n')).not.toContain('Maya');
}

it('stores a corrected child name and uses it on the next turn', async () => {
  await walk({ sibling: false });
});

it('stores the correction when the new name already belongs to the other child', async () => {
  await walk({ sibling: true });
});

/**
 * A same-age name that is not a correction must leave the stored child alone.
 * The fixture is the model's reading: a new name at Maya's age, and no `corrects`.
 * A sibling or a twin is this family's child. A friend, a cousin, or a nickname
 * is listed without that reading.
 */
async function storedNameAfter(reading: {
  words: string;
  name: string;
  theirs?: boolean;
}): Promise<(string | null)[]> {
  const finder: ActivityFinder = {
    async find() {
      return { found: false, reason: 'no_picks' };
    },
  };
  const transport = new FakeTransport();
  const deps: IntakeDeps = {
    transport,
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([EMPTY]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: {
      async compose() {
        throw new Error('radar catalog');
      },
    },
    answerComposer: fakeSilentAnswerComposer,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    weekFinder: finder,
    friendVoice: {
      async compose(input: FriendVoiceInput) {
        const words = input.parentWords.trim();
        if (words === 'Toronto, Maya is 7') {
          return withModelFields(input, {
            reply: 'Maya is 7, in Toronto.\n\nWant me to keep going?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              city: 'Toronto',
              children: [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' as const }],
              language: 'en' as const,
            },
          });
        }
        if (words === 'Alex') {
          return withModelFields(input, {
            reply: 'Thanks, Alex.\n\nWant me to keep going?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              parentName: 'Alex',
              language: 'en' as const,
            },
          });
        }
        if (words === reading.words) {
          return withModelFields(input, {
            reply: 'Thanks.\n\nWant me to keep going?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              children: [
                {
                  name: reading.name,
                  ageMonths: 84,
                  agePrecision: 'years' as const,
                  ...(reading.theirs === true ? { theirs: true } : {}),
                },
              ],
              language: 'en' as const,
            },
          });
        }
        return withModelFields(input, {
          reply: 'Hey. What city are you in, and how old are the kids?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            language: 'en' as const,
          },
        });
      },
    },
    now: NOW,
  };
  let sequence = 0;
  const say = (body: string) => {
    sequence += 1;
    const inbound: InboundMessage = transport.inbound(PHONE, body, {
      providerId: `guard-${reading.name}-${sequence}`,
      receivedAt: new Date(NOW.getTime() + sequence * 60_000),
    });
    return handleInboundSms(db.database, inbound, { ...deps, now: new Date(NOW) });
  };
  await say('Hey Hale');
  await say('Toronto, Maya is 7');
  await say('Alex');
  await say(reading.words);
  const stored = await db.database
    .select({ name: schema.children.name })
    .from(schema.children)
    .orderBy(asc(schema.children.createdAt));
  return stored.map((row) => row.name);
}

it('keeps the stored child when a same-age sibling is named', async () => {
  expect(
    await storedNameAfter({
      words: 'I also have a 7-year-old daughter Ada.',
      name: 'Ada',
      theirs: true,
    }),
  ).toEqual(['Maya', 'Ada']);
});

it('keeps the stored child when a same-age twin is named', async () => {
  expect(
    await storedNameAfter({ words: 'Maya has a twin named Zoe, also 7.', name: 'Zoe', theirs: true }),
  ).toEqual(['Maya', 'Zoe']);
});

it("keeps the stored child when a friend's same-age child is named", async () => {
  expect(await storedNameAfter({ words: "Maya's friend Leo is 7 too.", name: 'Leo' })).toEqual([
    'Maya',
  ]);
});

it("keeps the stored child when a cousin's same-age child is named", async () => {
  expect(await storedNameAfter({ words: 'My cousin Nora is 7.', name: 'Nora' })).toEqual(['Maya']);
});

it('keeps the stored child when the same child is named by a nickname', async () => {
  expect(await storedNameAfter({ words: 'We call Maya May.', name: 'May' })).toEqual(['Maya']);
});

/**
 * The same dummy later said they also had a 6-year-old Ada. The model put Ada
 * in `children`. That sibling has to land as a second `children` row, and a
 * repeat mention must not write her again.
 */
async function siblingWalk(mentions: number): Promise<(string | null)[]> {
  const finder: ActivityFinder = {
    async find() {
      return { found: false, reason: 'no_picks' };
    },
  };
  const transport = new FakeTransport();
  const deps: IntakeDeps = {
    transport,
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([EMPTY]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: {
      async compose() {
        throw new Error('radar catalog');
      },
    },
    answerComposer: fakeSilentAnswerComposer,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    weekFinder: finder,
    friendVoice: {
      async compose(input: FriendVoiceInput) {
        const words = input.parentWords.trim();
        if (words === 'Toronto, Maya is 7') {
          return withModelFields(input, {
            reply: 'Maya is 7, in Toronto.\n\nWant me to keep going?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              city: 'Toronto',
              children: [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' as const }],
              language: 'en' as const,
            },
          });
        }
        if (words === 'Alex') {
          return withModelFields(input, {
            reply: 'Thanks, Alex.\n\nWant me to keep going?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              parentName: 'Alex',
              language: 'en' as const,
            },
          });
        }
        if (words === SIBLING) {
          return withModelFields(input, {
            reply: 'Ada is 6, and Maya is 7.\n\nWant me to keep going?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              children: [
                { name: 'Ada', ageMonths: 72, agePrecision: 'years' as const, theirs: true },
              ],
              language: 'en' as const,
            },
          });
        }
        return withModelFields(input, {
          reply: 'Hey. What city are you in, and how old are the kids?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            language: 'en' as const,
          },
        });
      },
    },
    now: NOW,
  };
  let sequence = 0;
  const say = (body: string) => {
    sequence += 1;
    const inbound: InboundMessage = transport.inbound(PHONE, body, {
      providerId: `sibling-${sequence}`,
      receivedAt: new Date(NOW.getTime() + sequence * 60_000),
    });
    return handleInboundSms(db.database, inbound, { ...deps, now: new Date(NOW) });
  };
  await say('Hey Hale');
  await say('Toronto, Maya is 7');
  await say('Alex');
  for (let i = 0; i < mentions; i++) await say(SIBLING);
  const stored = await db.database
    .select({ name: schema.children.name })
    .from(schema.children)
    .orderBy(asc(schema.children.createdAt));
  return stored.map((row) => row.name);
}

it('stores a newly introduced sibling the model put in children', async () => {
  expect(await siblingWalk(1)).toEqual(['Maya', 'Ada']);
});

it('does not store a second row when that sibling is mentioned again', async () => {
  expect(await siblingWalk(2)).toEqual(['Maya', 'Ada']);
});

/**
 * Prod dummy d8e6a431 after #2141. The session had used Maya, then Ada. The
 * family's one children row was later renamed to Ada outside the session. On
 * "Sorry, her name is Addie, not Ada" the reply named Maya or Addie, and the
 * stored row became Maya.
 */
it('renames the stored child the correction named, even when the session still has an earlier name', async () => {
  const seen: { words: string; names: (string | null)[] }[] = [];
  const finder: ActivityFinder = {
    async find() {
      return { found: false, reason: 'no_picks' };
    },
  };
  const transport = new FakeTransport();
  const ADDIE = 'Sorry, her name is Addie, not Ada.';
  const deps: IntakeDeps = {
    transport,
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([EMPTY]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: {
      async compose() {
        throw new Error('radar catalog');
      },
    },
    answerComposer: fakeSilentAnswerComposer,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    weekFinder: finder,
    friendVoice: {
      async compose(input: FriendVoiceInput) {
        const words = input.parentWords.trim();
        seen.push({
          words,
          names: (input.children ?? []).map((child) => child.name),
        });
        if (words === 'Toronto, Maya is 7') {
          return withModelFields(input, {
            reply: 'Maya is 7, in Toronto.\n\nWant me to keep going?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              city: 'Toronto',
              children: [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' as const }],
              language: 'en' as const,
            },
          });
        }
        if (words === 'Alex') {
          return withModelFields(input, {
            reply: 'Thanks, Alex.\n\nWant me to keep going?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              parentName: 'Alex',
              language: 'en' as const,
            },
          });
        }
        if (words === SIBLING) {
          return withModelFields(input, {
            reply: 'Ada is 6, and Maya is 7.\n\nWant me to keep going?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              children: [
                { name: 'Ada', ageMonths: 72, agePrecision: 'years' as const, theirs: true },
              ],
              language: 'en' as const,
            },
          });
        }
        if (words === ADDIE) {
          const names = (input.children ?? []).map((child) => child.name).filter(Boolean);
          return withModelFields(input, {
            reply: `Got it, Addie. I'll use ${names.join(' and ')}.\n\nWant me to keep going?`,
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              children: [
                {
                  name: 'Addie',
                  ageMonths: 72,
                  agePrecision: 'years' as const,
                  corrects: 'Ada',
                },
              ],
              language: 'en' as const,
            },
          });
        }
        if (words === NEXT) {
          const stored = (input.children ?? []).map((child) => child.name).filter(Boolean);
          return withModelFields(input, {
            reply: `Yes. We can keep talking over text, and I'll use ${stored.join(' and ')}.\n\nWant me to keep going?`,
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              language: 'en' as const,
            },
          });
        }
        return withModelFields(input, {
          reply: 'Hey. What city are you in, and how old are the kids?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            language: 'en' as const,
          },
        });
      },
    },
    now: NOW,
  };
  let sequence = 0;
  const say = (body: string) => {
    sequence += 1;
    const inbound: InboundMessage = transport.inbound(PHONE, body, {
      providerId: `stale-${sequence}`,
      receivedAt: new Date(NOW.getTime() + sequence * 60_000),
    });
    return handleInboundSms(db.database, inbound, { ...deps, now: new Date(NOW) });
  };

  await say('Hey Hale');
  await say('Toronto, Maya is 7');
  await say('Alex');
  await say(SIBLING);
  const rows = await db.database
    .select({ id: schema.children.id, name: schema.children.name })
    .from(schema.children)
    .orderBy(asc(schema.children.createdAt));
  expect(rows.map((row) => row.name)).toEqual(['Maya', 'Ada']);
  const maya = rows.find((row) => row.name === 'Maya');
  const ada = rows.find((row) => row.name === 'Ada');
  expect(maya?.id).toBeTruthy();
  expect(ada?.id).toBeTruthy();
  // The prod family had one row. Drop the sibling row and rename the remaining
  // child to Ada outside the session, which still holds Maya.
  if (ada) await db.database.delete(schema.children).where(eq(schema.children.id, ada.id));
  if (maya) {
    await db.database
      .update(schema.children)
      .set({ name: 'Ada' })
      .where(eq(schema.children.id, maya.id));
  }
  const storedOutside = await db.database
    .select({ name: schema.children.name })
    .from(schema.children);
  expect(storedOutside.map((row) => row.name)).toEqual(['Ada']);

  const beforeCorrection = transport.bodies().length;
  await say(ADDIE);
  const stored = await db.database
    .select({ name: schema.children.name })
    .from(schema.children)
    .orderBy(asc(schema.children.createdAt));
  expect(stored.map((row) => row.name)).toEqual(['Addie']);
  const correctionTurn = seen.find((turn) => turn.words === ADDIE);
  expect(correctionTurn?.names).toEqual(['Ada']);
  expect(correctionTurn?.names.includes('Maya')).toBe(false);
  const correctionReply = transport.bodies().slice(beforeCorrection).join('\n');
  expect(correctionReply).toContain('Addie');
  expect(correctionReply).not.toContain('Maya');

  const beforeNext = transport.bodies().length;
  await say(NEXT);
  const nextTurn = seen.find((turn) => turn.words === NEXT);
  expect(nextTurn?.names).toEqual(['Addie']);
  expect(transport.bodies().slice(beforeNext).join('\n')).toContain('Addie');
  expect(transport.bodies().slice(beforeNext).join('\n')).not.toContain('Maya');
});

it('does not insert an unnamed child row', async () => {
  const finder: ActivityFinder = {
    async find() {
      return { found: false, reason: 'no_picks' };
    },
  };
  const transport = new FakeTransport();
  const deps: IntakeDeps = {
    transport,
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([EMPTY]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: {
      async compose() {
        throw new Error('radar catalog');
      },
    },
    answerComposer: fakeSilentAnswerComposer,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    weekFinder: finder,
    friendVoice: {
      async compose(input: FriendVoiceInput) {
        const words = input.parentWords.trim();
        if (words === 'Toronto, Maya is 7') {
          return withModelFields(input, {
            reply: 'Maya is 7, in Toronto.\n\nWant me to keep going?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              city: 'Toronto',
              children: [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' as const }],
              language: 'en' as const,
            },
          });
        }
        if (words === 'and a 5-year-old') {
          return withModelFields(input, {
            reply: 'A 5-year-old too.\n\nWant me to keep going?',
            asks: true,
            capture: {
              ...EMPTY_ONBOARDING_CAPTURE,
              children: [{ name: null, ageMonths: 60, agePrecision: 'years' as const }],
              language: 'en' as const,
            },
          });
        }
        return withModelFields(input, {
          reply: 'Hey. What city are you in, and how old are the kids?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            language: 'en' as const,
          },
        });
      },
    },
    now: NOW,
  };
  let sequence = 0;
  const say = (body: string) => {
    sequence += 1;
    const inbound: InboundMessage = transport.inbound(PHONE, body, {
      providerId: `unnamed-${sequence}`,
      receivedAt: new Date(NOW.getTime() + sequence * 60_000),
    });
    return handleInboundSms(db.database, inbound, { ...deps, now: new Date(NOW) });
  };
  await say('Hey Hale');
  await say('Toronto, Maya is 7');
  await say('and a 5-year-old');
  const stored = await db.database
    .select({ name: schema.children.name })
    .from(schema.children)
    .orderBy(asc(schema.children.createdAt));
  expect(stored.map((row) => row.name)).toEqual(['Maya']);
  expect(stored.every((row) => row.name)).toBe(true);
});

function reviewDeps(options: {
  compose: (input: FriendVoiceInput) => ReturnType<typeof withModelFields>;
  seen?: { words: string; children: { name: string | null; ageMonths: number | null }[] }[];
}): IntakeDeps {
  const finder: ActivityFinder = {
    async find() {
      return { found: false, reason: 'no_picks' };
    },
  };
  return {
    transport: new FakeTransport(),
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([EMPTY]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: {
      async compose() {
        throw new Error('radar catalog');
      },
    },
    answerComposer: fakeSilentAnswerComposer,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    weekFinder: finder,
    friendVoice: {
      async compose(input: FriendVoiceInput) {
        options.seen?.push({
          words: input.parentWords.trim(),
          children: (input.children ?? []).map((child) => ({
            name: child.name,
            ageMonths: child.ageMonths,
          })),
        });
        return options.compose(input);
      },
    },
    now: NOW,
  };
}

async function storedNames() {
  const stored = await db.database
    .select({ name: schema.children.name })
    .from(schema.children)
    .orderBy(asc(schema.children.createdAt));
  return stored.map((row) => row.name);
}

it('keeps a named sibling with no age yet on the next turn', async () => {
  const seen: { words: string; children: { name: string | null; ageMonths: number | null }[] }[] =
    [];
  const LEO = 'I also have a daughter Leo.';
  const deps = reviewDeps({
    seen,
    compose(input) {
      const words = input.parentWords.trim();
      if (words === 'Toronto, Maya is 7') {
        return withModelFields(input, {
          reply: 'Maya is 7, in Toronto.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            city: 'Toronto',
            children: [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' as const }],
            language: 'en' as const,
          },
        });
      }
      if (words === 'Alex') {
        return withModelFields(input, {
          reply: 'Thanks, Alex.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            parentName: 'Alex',
            language: 'en' as const,
          },
        });
      }
      if (words === LEO) {
        return withModelFields(input, {
          reply: 'Leo too.\n\nHow old is Leo?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            children: [{ name: 'Leo', ageMonths: null, agePrecision: null, theirs: true }],
            language: 'en' as const,
          },
        });
      }
      if (words === NEXT) {
        return withModelFields(input, {
          reply: 'Yes. We can keep talking over text.\n\nWant me to keep going?',
          asks: true,
          capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' as const },
        });
      }
      return withModelFields(input, {
        reply: 'Hey. What city are you in, and how old are the kids?',
        asks: true,
        capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' as const },
      });
    },
  });
  let sequence = 0;
  const say = (body: string) => {
    sequence += 1;
    return handleInboundSms(
      db.database,
      (deps.transport as FakeTransport).inbound(PHONE, body, {
        providerId: `no-age-${sequence}`,
        receivedAt: new Date(NOW.getTime() + sequence * 60_000),
      }),
      { ...deps, now: new Date(NOW) },
    );
  };
  await say('Hey Hale');
  await say('Toronto, Maya is 7');
  await say('Alex');
  await say(LEO);
  await say(NEXT);
  const nextTurn = seen.find((turn) => turn.words === NEXT);
  expect(nextTurn?.children.map((child) => child.name)).toEqual(['Maya', 'Leo']);
  expect(await storedNames()).toEqual(['Maya']);
});

async function childrenSeenAfter(options: {
  words: string;
  captureChildren: {
    name: string | null;
    ageMonths: number | null;
    agePrecision: 'years' | 'months' | null;
    dueDate?: string;
    theirs?: boolean;
  }[];
  prefix: string;
}): Promise<{ name: string | null; ageMonths: number | null }[] | undefined> {
  const seen: { words: string; children: { name: string | null; ageMonths: number | null }[] }[] =
    [];
  const deps = reviewDeps({
    seen,
    compose(input) {
      const words = input.parentWords.trim();
      if (words === 'Toronto, Maya is 7') {
        return withModelFields(input, {
          reply: 'Maya is 7, in Toronto.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            city: 'Toronto',
            children: [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' as const }],
            language: 'en' as const,
          },
        });
      }
      if (words === 'Alex') {
        return withModelFields(input, {
          reply: 'Thanks, Alex.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            parentName: 'Alex',
            language: 'en' as const,
          },
        });
      }
      if (words === options.words) {
        return withModelFields(input, {
          reply: 'Got it.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            children: options.captureChildren,
            language: 'en' as const,
          },
        });
      }
      if (words === NEXT) {
        return withModelFields(input, {
          reply: 'Yes. We can keep talking over text.\n\nWant me to keep going?',
          asks: true,
          capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' as const },
        });
      }
      return withModelFields(input, {
        reply: 'Hey. What city are you in, and how old are the kids?',
        asks: true,
        capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' as const },
      });
    },
  });
  let sequence = 0;
  const say = (body: string) => {
    sequence += 1;
    return handleInboundSms(
      db.database,
      (deps.transport as FakeTransport).inbound(PHONE, body, {
        providerId: `${options.prefix}-${sequence}`,
        receivedAt: new Date(NOW.getTime() + sequence * 60_000),
      }),
      { ...deps, now: new Date(NOW) },
    );
  };
  await say('Hey Hale');
  await say('Toronto, Maya is 7');
  await say('Alex');
  await say(options.words);
  await say(NEXT);
  return seen.find((turn) => turn.words === NEXT)?.children;
}

it('keeps an expecting child with only a due date on the next turn', async () => {
  expect(
    await childrenSeenAfter({
      words: 'And a baby due March 3.',
      prefix: 'due-date',
      captureChildren: [
        {
          name: 'True',
          ageMonths: null,
          agePrecision: null,
          dueDate: '2027-03-03',
          theirs: true,
        },
      ],
    }),
  ).toEqual([
    { name: 'Maya', ageMonths: 84 },
    { name: 'True', ageMonths: null },
  ]);
  expect(await storedNames()).toEqual(['Maya']);
});

it('keeps an unnamed extra age on the next turn', async () => {
  const seen: { words: string; children: { name: string | null; ageMonths: number | null }[] }[] =
    [];
  const EXTRA = 'and a 5-year-old';
  const deps = reviewDeps({
    seen,
    compose(input) {
      const words = input.parentWords.trim();
      if (words === 'Toronto, Maya is 7') {
        return withModelFields(input, {
          reply: 'Maya is 7, in Toronto.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            city: 'Toronto',
            children: [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' as const }],
            language: 'en' as const,
          },
        });
      }
      if (words === 'Alex') {
        return withModelFields(input, {
          reply: 'Thanks, Alex.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            parentName: 'Alex',
            language: 'en' as const,
          },
        });
      }
      if (words === SIBLING) {
        return withModelFields(input, {
          reply: 'Ada is 6, and Maya is 7.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            children: [
              { name: 'Ada', ageMonths: 72, agePrecision: 'years' as const, theirs: true },
            ],
            language: 'en' as const,
          },
        });
      }
      if (words === EXTRA) {
        return withModelFields(input, {
          reply: 'A 5-year-old too.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            children: [{ name: null, ageMonths: 60, agePrecision: 'years' as const }],
            language: 'en' as const,
          },
        });
      }
      if (words === NEXT) {
        return withModelFields(input, {
          reply: 'Yes. We can keep talking over text.\n\nWant me to keep going?',
          asks: true,
          capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' as const },
        });
      }
      return withModelFields(input, {
        reply: 'Hey. What city are you in, and how old are the kids?',
        asks: true,
        capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' as const },
      });
    },
  });
  let sequence = 0;
  const say = (body: string) => {
    sequence += 1;
    return handleInboundSms(
      db.database,
      (deps.transport as FakeTransport).inbound(PHONE, body, {
        providerId: `unnamed-extra-${sequence}`,
        receivedAt: new Date(NOW.getTime() + sequence * 60_000),
      }),
      { ...deps, now: new Date(NOW) },
    );
  };
  await say('Hey Hale');
  await say('Toronto, Maya is 7');
  await say('Alex');
  await say(SIBLING);
  await say(EXTRA);
  await say(NEXT);
  const nextTurn = seen.find((turn) => turn.words === NEXT);
  expect(nextTurn?.children).toEqual([
    { name: 'Maya', ageMonths: 84 },
    { name: 'Ada', ageMonths: 72 },
    { name: null, ageMonths: 60 },
  ]);
  expect(await storedNames()).toEqual(['Maya', 'Ada']);
});

it('pairs a leftover stored rename with the session child of the same age', async () => {
  const seen: { words: string; children: { name: string | null; ageMonths: number | null }[] }[] =
    [];
  const deps = reviewDeps({
    seen,
    compose(input) {
      const words = input.parentWords.trim();
      if (words === 'Toronto, Maya is 7') {
        return withModelFields(input, {
          reply: 'Maya is 7, in Toronto.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            city: 'Toronto',
            children: [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' as const }],
            language: 'en' as const,
          },
        });
      }
      if (words === 'Alex') {
        return withModelFields(input, {
          reply: 'Thanks, Alex.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            parentName: 'Alex',
            language: 'en' as const,
          },
        });
      }
      if (words === SIBLING) {
        return withModelFields(input, {
          reply: 'Ada is 6, and Maya is 7.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            children: [
              { name: 'Ada', ageMonths: 72, agePrecision: 'years' as const, theirs: true },
            ],
            language: 'en' as const,
          },
        });
      }
      if (words === NEXT) {
        return withModelFields(input, {
          reply: 'Yes. We can keep talking over text.\n\nWant me to keep going?',
          asks: true,
          capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' as const },
        });
      }
      return withModelFields(input, {
        reply: 'Hey. What city are you in, and how old are the kids?',
        asks: true,
        capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' as const },
      });
    },
  });
  let sequence = 0;
  const say = (body: string) => {
    sequence += 1;
    return handleInboundSms(
      db.database,
      (deps.transport as FakeTransport).inbound(PHONE, body, {
        providerId: `same-age-${sequence}`,
        receivedAt: new Date(NOW.getTime() + sequence * 60_000),
      }),
      { ...deps, now: new Date(NOW) },
    );
  };
  await say('Hey Hale');
  await say('Toronto, Maya is 7');
  await say('Alex');
  await say(SIBLING);
  const rows = await db.database
    .select({ id: schema.children.id, name: schema.children.name })
    .from(schema.children)
    .orderBy(asc(schema.children.createdAt));
  expect(rows.map((row) => row.name)).toEqual(['Maya', 'Ada']);
  const maya = rows.find((row) => row.name === 'Maya');
  const ada = rows.find((row) => row.name === 'Ada');
  if (maya) await db.database.delete(schema.children).where(eq(schema.children.id, maya.id));
  if (ada) {
    await db.database
      .update(schema.children)
      .set({ name: 'Zoe' })
      .where(eq(schema.children.id, ada.id));
  }
  await say(NEXT);
  const nextTurn = seen.find((turn) => turn.words === NEXT);
  expect(nextTurn?.children).toEqual([{ name: 'Zoe', ageMonths: 72 }]);
});

it('still renames when the second speak repeats the child without corrects', async () => {
  const ADDIE = 'Sorry, her name is Addie, not Ada.';
  let addieSpeaks = 0;
  const deps = reviewDeps({
    compose(input) {
      const words = input.parentWords.trim();
      if (words === 'Toronto, Maya is 7') {
        return withModelFields(input, {
          reply: 'Maya is 7, in Toronto.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            city: 'Toronto',
            children: [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' as const }],
            language: 'en' as const,
          },
        });
      }
      if (words === 'Alex') {
        return withModelFields(input, {
          reply: 'Thanks, Alex.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            parentName: 'Alex',
            language: 'en' as const,
          },
        });
      }
      if (words === SIBLING) {
        return withModelFields(input, {
          reply: 'Ada is 6, and Maya is 7.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            children: [
              { name: 'Ada', ageMonths: 72, agePrecision: 'years' as const, theirs: true },
            ],
            language: 'en' as const,
          },
        });
      }
      if (words === ADDIE) {
        addieSpeaks += 1;
        return withModelFields(input, {
          reply: 'Got it, Addie.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            children: [
              addieSpeaks === 1
                ? {
                    name: 'Addie',
                    ageMonths: 72,
                    agePrecision: 'years' as const,
                    corrects: 'Ada',
                    theirs: true,
                  }
                : { name: 'Addie', ageMonths: 72, agePrecision: 'years' as const },
            ],
            ...(addieSpeaks === 1 ? { findAsk: 'swim' } : {}),
            language: 'en' as const,
          },
        });
      }
      return withModelFields(input, {
        reply: 'Hey. What city are you in, and how old are the kids?',
        asks: true,
        capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' as const },
      });
    },
  });
  let sequence = 0;
  const say = (body: string) => {
    sequence += 1;
    return handleInboundSms(
      db.database,
      (deps.transport as FakeTransport).inbound(PHONE, body, {
        providerId: `second-speak-${sequence}`,
        receivedAt: new Date(NOW.getTime() + sequence * 60_000),
      }),
      { ...deps, now: new Date(NOW) },
    );
  };
  await say('Hey Hale');
  await say('Toronto, Maya is 7');
  await say('Alex');
  await say(SIBLING);
  const rows = await db.database
    .select({ id: schema.children.id, name: schema.children.name })
    .from(schema.children)
    .orderBy(asc(schema.children.createdAt));
  const maya = rows.find((row) => row.name === 'Maya');
  const ada = rows.find((row) => row.name === 'Ada');
  if (ada) await db.database.delete(schema.children).where(eq(schema.children.id, ada.id));
  if (maya) {
    await db.database
      .update(schema.children)
      .set({ name: 'Ada' })
      .where(eq(schema.children.id, maya.id));
  }
  await say(ADDIE);
  expect(addieSpeaks).toBeGreaterThan(1);
  expect(await storedNames()).toEqual(['Addie']);
});

it('does not let a newly named sibling take the unnamed child already in the session', async () => {
  const ADA = 'I also have a 6-year-old daughter Ada.';
  const deps = reviewDeps({
    compose(input) {
      const words = input.parentWords.trim();
      if (words === 'Toronto, Maya is 7') {
        return withModelFields(input, {
          reply: 'Maya is 7, in Toronto.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            city: 'Toronto',
            children: [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' as const }],
            language: 'en' as const,
          },
        });
      }
      if (words === 'Alex') {
        return withModelFields(input, {
          reply: 'Thanks, Alex.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            parentName: 'Alex',
            language: 'en' as const,
          },
        });
      }
      if (words === ADA) {
        return withModelFields(input, {
          reply: 'Ada is 6, and Maya is 7.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            children: [
              { name: 'Ada', ageMonths: 72, agePrecision: 'years' as const, theirs: true },
            ],
            language: 'en' as const,
          },
        });
      }
      return withModelFields(input, {
        reply: 'Hey. What city are you in, and how old are the kids?',
        asks: true,
        capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' as const },
      });
    },
  });
  let sequence = 0;
  const say = (body: string) => {
    sequence += 1;
    return handleInboundSms(
      db.database,
      (deps.transport as FakeTransport).inbound(PHONE, body, {
        providerId: `unnamed-claim-${sequence}`,
        receivedAt: new Date(NOW.getTime() + sequence * 60_000),
      }),
      { ...deps, now: new Date(NOW) },
    );
  };
  await say('Hey Hale');
  await say('Toronto, Maya is 7');
  await say('Alex');
  const family = await db.database
    .select({ familyId: schema.children.familyId })
    .from(schema.children)
    .limit(1);
  const familyId = family[0]?.familyId;
  expect(familyId).toBeTruthy();
  if (!familyId) return;
  await db.database.insert(schema.children).values({
    familyId,
    name: null,
    dateOfBirth: deriveDateOfBirth(60, 'years', NOW),
    dobPrecision: 'derived',
  });
  await say(ADA);
  expect(await storedNames()).toEqual(['Maya', null, 'Ada']);
});

it('names a stored your-child row when the parent gives the name', async () => {
  const NAMED = 'Her name is Maya.';
  const deps = reviewDeps({
    compose(input) {
      const words = input.parentWords.trim();
      if (words === 'Toronto, my kid is 7') {
        return withModelFields(input, {
          reply: 'A 7-year-old, in Toronto.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            city: 'Toronto',
            children: [{ name: null, ageMonths: 84, agePrecision: 'years' as const }],
            language: 'en' as const,
          },
        });
      }
      if (words === 'Alex') {
        return withModelFields(input, {
          reply: 'Thanks, Alex.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            parentName: 'Alex',
            language: 'en' as const,
          },
        });
      }
      if (words === NAMED) {
        return withModelFields(input, {
          reply: 'Maya.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            children: [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' as const }],
            language: 'en' as const,
          },
        });
      }
      return withModelFields(input, {
        reply: 'Hey. What city are you in, and how old are the kids?',
        asks: true,
        capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' as const },
      });
    },
  });
  let sequence = 0;
  const say = (body: string) => {
    sequence += 1;
    return handleInboundSms(
      db.database,
      (deps.transport as FakeTransport).inbound(PHONE, body, {
        providerId: `stand-in-${sequence}`,
        receivedAt: new Date(NOW.getTime() + sequence * 60_000),
      }),
      { ...deps, now: new Date(NOW) },
    );
  };
  await say('Hey Hale');
  await say('Toronto, my kid is 7');
  await say('Alex');
  expect(await storedNames()).toEqual(['your child']);
  await say(NAMED);
  expect(await storedNames()).toEqual(['Maya']);
});

it('does not keep an unnamed session age beside a named stored row derived on an earlier day', async () => {
  const seen: { words: string; children: { name: string | null; ageMonths: number | null }[] }[] =
    [];
  const deps = reviewDeps({
    seen,
    compose(input) {
      const words = input.parentWords.trim();
      if (words === 'Toronto, my kid is 7') {
        return withModelFields(input, {
          reply: 'A 7-year-old, in Toronto.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            city: 'Toronto',
            children: [{ name: null, ageMonths: 84, agePrecision: 'years' as const }],
            language: 'en' as const,
          },
        });
      }
      if (words === 'Alex') {
        return withModelFields(input, {
          reply: 'Thanks, Alex.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            parentName: 'Alex',
            language: 'en' as const,
          },
        });
      }
      if (words === NEXT) {
        return withModelFields(input, {
          reply: 'Yes. We can keep talking over text.\n\nWant me to keep going?',
          asks: true,
          capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' as const },
        });
      }
      return withModelFields(input, {
        reply: 'Hey. What city are you in, and how old are the kids?',
        asks: true,
        capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' as const },
      });
    },
  });
  let sequence = 0;
  const say = (body: string) => {
    sequence += 1;
    return handleInboundSms(
      db.database,
      (deps.transport as FakeTransport).inbound(PHONE, body, {
        providerId: `earlier-unnamed-${sequence}`,
        receivedAt: new Date(NOW.getTime() + sequence * 60_000),
      }),
      { ...deps, now: new Date(NOW) },
    );
  };
  await say('Hey Hale');
  await say('Toronto, my kid is 7');
  await say('Alex');
  await db.database
    .update(schema.children)
    .set({ name: 'Maya', dateOfBirth: deriveDateOfBirth(84, 'years', EARLIER) });
  await say(NEXT);
  const nextTurn = seen.find((turn) => turn.words === NEXT);
  expect(nextTurn?.children.map((child) => child.name)).toEqual(['Maya']);
});

it('keeps a named session child for an unnamed stored row derived on an earlier day', async () => {
  const seen: { words: string; children: { name: string | null; ageMonths: number | null }[] }[] =
    [];
  const deps = reviewDeps({
    seen,
    compose(input) {
      const words = input.parentWords.trim();
      if (words === 'Toronto, Maya is 7') {
        return withModelFields(input, {
          reply: 'Maya is 7, in Toronto.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            city: 'Toronto',
            children: [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' as const }],
            language: 'en' as const,
          },
        });
      }
      if (words === 'Alex') {
        return withModelFields(input, {
          reply: 'Thanks, Alex.\n\nWant me to keep going?',
          asks: true,
          capture: {
            ...EMPTY_ONBOARDING_CAPTURE,
            parentName: 'Alex',
            language: 'en' as const,
          },
        });
      }
      if (words === NEXT) {
        return withModelFields(input, {
          reply: 'Yes. We can keep talking over text.\n\nWant me to keep going?',
          asks: true,
          capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' as const },
        });
      }
      return withModelFields(input, {
        reply: 'Hey. What city are you in, and how old are the kids?',
        asks: true,
        capture: { ...EMPTY_ONBOARDING_CAPTURE, language: 'en' as const },
      });
    },
  });
  let sequence = 0;
  const say = (body: string) => {
    sequence += 1;
    return handleInboundSms(
      db.database,
      (deps.transport as FakeTransport).inbound(PHONE, body, {
        providerId: `earlier-named-${sequence}`,
        receivedAt: new Date(NOW.getTime() + sequence * 60_000),
      }),
      { ...deps, now: new Date(NOW) },
    );
  };
  await say('Hey Hale');
  await say('Toronto, Maya is 7');
  await say('Alex');
  await db.database
    .update(schema.children)
    .set({ name: 'your child', dateOfBirth: deriveDateOfBirth(84, 'years', EARLIER) });
  await say(NEXT);
  const nextTurn = seen.find((turn) => turn.words === NEXT);
  expect(nextTurn?.children.map((child) => child.name)).toEqual(['Maya']);
});
