import { schema } from '@hale/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeSilentAnswerComposer,
  makeFakeDb,
} from './fakes';
import type { FriendVoiceInput } from './friend-voice';
import { type IntakeDeps, handleInboundSms } from './machine';
import { scriptedTurn } from './scripted-friend-voice.fixture';
import { loadOpenSession } from './session';
import { FakeTransport } from './transport';

/**
 * After a location answer the cold-start provision turn used to save the family
 * and send nothing. A later "Hello?" took the same silent path.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165551234';
const NOW = new Date('2026-12-15T23:19:16.000Z');

function harness(): {
  fake: ReturnType<typeof makeFakeDb>;
  transport: FakeTransport;
  deps: IntakeDeps;
} {
  const fake = makeFakeDb();
  const transport = new FakeTransport();
  const deps: IntakeDeps = {
    transport,
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([{ children: [], postalCode: null }]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: {
      async compose() {
        return {
          message: 'RADAR',
          itemCount: 0,
          followUpNeeded: false,
          checkpointTold: null,
          weekendPickOffered: false,
          findWon: true,
          firstFindPromised: false,
          actionMove: null,
          actionHeld: 'no_move',
          voiceFallback: null,
        };
      },
    },
    answerComposer: fakeSilentAnswerComposer,
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    friendVoice: {
      async compose(input: FriendVoiceInput) {
        const { capture, ...rest } = await scriptedTurn(input);
        const { parentRole, ...fields } = capture;
        return {
          ...rest,
          capture: {
            ...fields,
            parentRole: parentRole?.role ?? null,
            parentRoleBasis: parentRole?.basis ?? null,
          },
        };
      },
    },
    now: NOW,
  };
  return { fake, transport, deps };
}

function inbound(transport: FakeTransport, body: string, providerId?: string) {
  return transport.inbound(PHONE, body, providerId ? { providerId } : {});
}

function blockProvisionVoice(deps: IntakeDeps): void {
  const scripted = deps.friendVoice;
  if (!scripted) throw new Error('no voice');
  deps.friendVoice = {
    async compose(input, options) {
      const provisioning =
        input.checklist?.postal === true &&
        input.checklist?.kids === true &&
        input.checklist?.ages === true &&
        input.checklist?.name !== true;
      if (provisioning) throw new Error('model down');
      return scripted.compose(input, options);
    },
  };
}

beforeEach(() => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
  vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'false');
  vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'false');
});

afterEach(() => {
  process.env.APP_ENCRYPTION_KEY = '';
  vi.unstubAllEnvs();
});

describe('cold-start provision silence', () => {
  it('sends the model reply after a location answer', async () => {
    const { fake, transport, deps } = harness();
    await handleInboundSms(fake.db, inbound(transport, 'hi'), deps);
    await handleInboundSms(fake.db, inbound(transport, 'Maya is 4'), deps);
    const before = transport.bodies().length;
    const done = await handleInboundSms(fake.db, inbound(transport, 'M5V 2T6', 'loc-ok'), deps);
    expect(done.status).toBe('provisioned');
    expect(transport.bodies().slice(before).join('\n')).toMatch(/call you/i);
    const session = await loadOpenSession(fake.db, PHONE);
    expect(session?.state).toBe('awaiting_cold_start');
    expect(
      session?.transcript.some((entry) => entry.direction === 'out' && entry.body === ''),
    ).toBe(false);
  });

  it('marks a location answer unsent when provision writes nothing', async () => {
    const { fake, transport, deps } = harness();
    await handleInboundSms(fake.db, inbound(transport, 'hi'), deps);
    await handleInboundSms(fake.db, inbound(transport, 'Maya is 4'), deps);
    blockProvisionVoice(deps);
    const before = transport.bodies().length;
    const silent = await handleInboundSms(fake.db, inbound(transport, 'M5V 2T6', 'loc-1'), deps);
    expect(silent).toEqual({ status: 'first_touch_unsent', reason: 'model_failed' });
    expect(transport.bodies().slice(before)).toEqual([]);
    const session = await loadOpenSession(fake.db, PHONE);
    expect(session?.state).toBe('awaiting_cold_start');
    expect(session?.familyId).toBeTruthy();
    expect(session?.lastProviderId ?? null).toBeNull();
    expect(session?.transcript.at(-1)).toMatchObject({ direction: 'in', unsent: true });
    expect(
      session?.transcript.some((entry) => entry.direction === 'out' && entry.body === ''),
    ).toBe(false);
  });

  it('marks a later Hello? unsent when the cold-start turn writes nothing', async () => {
    const { fake, transport, deps } = harness();
    await handleInboundSms(fake.db, inbound(transport, 'hi'), deps);
    await handleInboundSms(fake.db, inbound(transport, 'Maya is 4'), deps);
    blockProvisionVoice(deps);
    await handleInboundSms(fake.db, inbound(transport, 'M5V 2T6', 'loc-1'), deps);
    const scripted = deps.friendVoice;
    if (!scripted) throw new Error('no voice');
    deps.friendVoice = {
      async compose() {
        throw new Error('model down');
      },
    };
    const beforeHello = transport.bodies().length;
    const hello = await handleInboundSms(fake.db, inbound(transport, 'Hello?', 'hello-1'), deps);
    expect(hello).toEqual({ status: 'first_touch_unsent', reason: 'model_failed' });
    expect(transport.bodies().slice(beforeHello)).toEqual([]);
    const session = await loadOpenSession(fake.db, PHONE);
    expect(session?.state).toBe('awaiting_cold_start');
    expect(session?.lastProviderId ?? null).toBeNull();
    expect(session?.transcript.at(-1)).toMatchObject({
      direction: 'in',
      body: 'Hello?',
      unsent: true,
    });
    expect(
      fake.rows(schema.channelMessages).some((row) => row.providerMessageId === 'hello-1'),
    ).toBe(true);
  });

  it('answers Hello? on the next text once the model can write', async () => {
    const { fake, transport, deps } = harness();
    await handleInboundSms(fake.db, inbound(transport, 'hi'), deps);
    await handleInboundSms(fake.db, inbound(transport, 'Maya is 4'), deps);
    blockProvisionVoice(deps);
    await handleInboundSms(fake.db, inbound(transport, 'M5V 2T6', 'loc-1'), deps);
    const scripted = harness().deps.friendVoice;
    if (!scripted) throw new Error('no voice');
    deps.friendVoice = scripted;
    const beforeHello = transport.bodies().length;
    const hello = await handleInboundSms(fake.db, inbound(transport, 'Hello?', 'hello-2'), deps);
    expect(hello.status).toBe('first_touch');
    expect(transport.bodies().slice(beforeHello).length).toBeGreaterThan(0);
  });
});
