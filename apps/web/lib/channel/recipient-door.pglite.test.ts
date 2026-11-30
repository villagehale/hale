import { schema } from '@hale/db';
import { FLAGS, PAYMENT_ENV_ONLY } from '@hale/flags';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildIntakeDeps } from '~/lib/channel/inbound-deps';
import { type InboundRouteDeps, routeInboundText } from '~/lib/channel/inbound-route';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeRadar,
  fakeSilentAnswerComposer,
} from '~/lib/channel/intake/fakes';
import type { IntakeDeps } from '~/lib/channel/intake/machine';
import { scriptedFriendVoice } from '~/lib/channel/intake/scripted-friend-voice.fixture';
import { addLinqParticipant, createOutboundTransport } from '~/lib/channel/outbound-transport';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { askWriter, yesNoReader } from '~/lib/testing/consent-double';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { launchSetEnv } from '../../../../scripts/ci/all-flags-on.mjs';

/**
 * VIL-838 · What the syntax tree cannot show (recipient-door.test.ts): that
 * `resolveSendablePhone` answers only for a live channel, and that a parent on iMessage who
 * asks Hale to add somebody by number, and says yes, puts nothing on that number. Both in
 * three states of the flags, read from the catalog, so that a flag a change adds is on here.
 *
 * The turn is the real one: routeInboundText, the production choice of transport and the real
 * Linq modules. Only `fetch` and the model's composers are scripted.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PARENT_PHONE = '+14165550111';
const PERSON_PHONE = '+16475550199';
const LINE = '+16475550100';
const PARENT_CHAT = 'chat-parent-1';
const NOW = new Date('2026-11-24T15:00:00.000Z');
const NO_COLD_TEXT = 'ADD_COMMAND_NO_COLD_TEXT_ENABLED';

const CATALOG_ENV = [...FLAGS, ...PAYMENT_ENV_ONLY].flatMap((spec) =>
  'allowlistEnv' in spec && spec.allowlistEnv ? [spec.env, spec.allowlistEnv] : [spec.env],
);
const launchSet = launchSetEnv(FLAGS, PAYMENT_ENV_ONLY).env;

const INVITED = ['awaiting_caregiver_reply'];
/** Each state, and the invite the two turns leave: the control that the yes was acted on. */
const STATES: Record<
  string,
  { flags: Record<string, string>; coParent: string[]; caregiver: string[] }
> = {
  'every flag off': { flags: {}, coParent: [], caregiver: INVITED },
  'the launch set': { flags: launchSet, coParent: [], caregiver: [] },
  [`the launch set without ${NO_COLD_TEXT}`]: {
    flags: { ...launchSet, [NO_COLD_TEXT]: '' },
    coParent: INVITED,
    caregiver: INVITED,
  },
};

type Post = { method: string; path: string; body: string };

let db: TestDb;
let posts: Post[];
let inboundCount = 0;

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  posts = [];
  for (const name of CATALOG_ENV) vi.stubEnv(name, undefined);
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv('ANTHROPIC_API_KEY', 'not-a-key');
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_FROM_E164', LINE);
  for (const level of ['log', 'info', 'warn', 'error'] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname.replace(/^.*\/v3/, '');
      posts.push({ method: init?.method ?? 'GET', path, body: String(init?.body ?? '') });
      const id = `out-${posts.length}`;
      const payload =
        path === '/chats'
          ? { chat: { id: `chat-new-${posts.length}`, message: { id } } }
          : { message: { id } };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  process.env.APP_ENCRYPTION_KEY = KEY;
  await db.exec('truncate table families, users, rate_limits cascade');
});

async function seedParent(
  channel: { verifiedAt: Date | null; revokedAt: Date | null } | null,
): Promise<string> {
  const [family] = await db.database
    .insert(schema.families)
    .values({
      displayName: 'Ana + kids',
      onboardingStage: 'sms_active',
      country: 'CA',
      provinceOrState: 'ON',
    })
    .returning({ id: schema.families.id });
  const [user] = await db.database
    .insert(schema.users)
    .values({ externalAuthId: `sms:${phoneBlindIndex(PARENT_PHONE)}`, name: 'Ana' })
    .returning({ id: schema.users.id });
  if (!family || !user) throw new Error('seed');
  await db.database
    .insert(schema.familyMembers)
    .values({ familyId: family.id, userId: user.id, role: 'primary_parent' });
  if (channel)
    await db.database.insert(schema.parentChannels).values({
      userId: user.id,
      familyId: family.id,
      kind: 'sms',
      phoneE164Encrypted: encryptString(PARENT_PHONE),
      phoneE164Hash: phoneBlindIndex(PARENT_PHONE),
      ...channel,
    });
  return user.id;
}

/** The production turn's transport, with the composers that would call the model scripted. */
function turnDeps(chatId: string): IntakeDeps {
  return {
    transport: buildIntakeDeps('imessage', { chatId }).transport,
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([{ children: [], postalCode: null }]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: fakeRadar,
    answerComposer: fakeSilentAnswerComposer,
    friendVoice: scriptedFriendVoice,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    consent: yesNoReader(),
    consentAsk: askWriter(),
    addThemYourself: {
      compose: async () => ({ status: 'composed' as const, body: 'Have them text me.' }),
    },
    now: NOW,
  } as IntakeDeps;
}

async function parentTexts(body: string): Promise<void> {
  inboundCount += 1;
  const deps: InboundRouteDeps = {
    database: db.database,
    intake: () => turnDeps(PARENT_CHAT),
    enqueue: async () => {},
    log: { info: () => {}, warn: () => {}, error: () => {} },
    countOutcome: async () => {},
    now: () => NOW,
  };
  await routeInboundText(deps, {
    from: PARENT_PHONE,
    body,
    providerId: `in-parent-${inboundCount}`,
    receivedAt: NOW,
    transport: 'imessage',
    chatId: PARENT_CHAT,
    isGroup: false,
  });
}

/** Every request that can put Hale on a phone by number: a new chat, or a new participant. */
function reaching(phone: string): Post[] {
  return posts.filter(
    (post) =>
      post.method === 'POST' &&
      /^\/chats$|\/participants$/.test(post.path) &&
      post.body.includes(phone),
  );
}

async function inviteStates(): Promise<string[]> {
  const rows = await db.database
    .select({ state: schema.caregiverInvites.state })
    .from(schema.caregiverInvites);
  return rows.map((row) => row.state);
}

const ledgered = (body: string) =>
  db.database
    .select({ id: schema.channelMessages.id })
    .from(schema.channelMessages)
    .where(and(eq(schema.channelMessages.direction, 'in'), eq(schema.channelMessages.body, body)));

describe.each(Object.entries(STATES))('with %s', (_name, state) => {
  beforeEach(() => {
    for (const [name, value] of Object.entries(state.flags)) vi.stubEnv(name, value);
  });

  it.each([
    ['a number that never texted', null, null],
    ['an unverified row', { verifiedAt: null, revokedAt: null }, null],
    ['a number that said stop', { verifiedAt: NOW, revokedAt: NOW }, null],
    ['positive control: a live number', { verifiedAt: NOW, revokedAt: null }, PARENT_PHONE],
  ])('resolveSendablePhone answers for %s', async (_case, channel, expected) => {
    const userId = await seedParent(channel);
    expect(await resolveSendablePhone(db.database, userId)).toBe(expected);
  });

  it.each([
    ['a co-parent', 'add Sam 647-555-0199 as my partner', state.coParent],
    ['a caregiver', 'add grandma 647-555-0199 as grandparent', state.caregiver],
  ])('asked to add %s, then told yes, nothing reaches the number', async (_who, command, left) => {
    await seedParent({ verifiedAt: NOW, revokedAt: null });

    await parentTexts(command);
    await parentTexts('yes');

    expect(reaching(PERSON_PHONE)).toEqual([]);
    expect(await ledgered(command)).toHaveLength(1);
    expect(await inviteStates()).toEqual(left);
  });

  it('positive control: a text to a number, and a person added to a group, are seen', async () => {
    await createOutboundTransport().send({ to: PARENT_PHONE, body: 'hello' });
    expect(reaching(PARENT_PHONE)).toHaveLength(1);
    await addLinqParticipant({ chatId: 'chat-group-1', handle: PERSON_PHONE });
    expect(reaching(PERSON_PHONE)).toHaveLength(1);
  });
});
