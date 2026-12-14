import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import type { IntakeAnswerInput, IntakeAnswerOutcome, RegistrationHand } from './answer';
import {
  type FakeDb,
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeRadar,
  makeFakeDb,
} from './fakes';
import type { IntentReading } from './intent';
import { type IntakeDeps, handleInboundSms } from './machine';
import { scriptedFriendVoice } from './scripted-friend-voice.fixture';
import { loadOpenSession } from './session';
import { FakeTransport } from './transport';

/**
 * The second registration ask restated the opening because the mark never
 * survived the save, and the ladder's live read never saw it. These turns go
 * through the machine. alreadySent is whatever the previous save kept.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165551696';
const NOW = new Date('2026-12-08T15:00:00.000Z');
const DATE = 'Winter 2027 registration opened Tue Dec 8 at 7 a.m. for Toronto and East York.';
const PAGE =
  'https://www.toronto.ca/explore-enjoy/parks-recreation/program-activities/register-for-recreation-activities/';
const FORWARD = 'The page is the next step.';
const ASK = 'When does swim registration open?';
const KIDS = 'Maya is 4. M6G 2L7.';

function assent(reply: string): IntentReading {
  return { intent: 'assent', verbatim: reply, interpretation: 'plain yes' };
}

function openingBody(alreadySent: string | undefined): string {
  const prose = alreadySent?.includes('Tue Dec 8') ? FORWARD : DATE;
  return `${prose}\n${PAGE}`;
}

/** The fixture's stand-in for the live read. It restates until it is shown the line. */
class OpeningComposer {
  readonly registrationCalls: Array<string | undefined> = [];
  readonly composeCalls: Array<string | undefined> = [];

  // The machine calls this as a bare function, so it cannot be a method.
  registrationAnswer = async (ask: {
    parentWords: string;
    alreadySent?: string;
  }): Promise<RegistrationHand | null> => {
    if (!asksOpening(ask.parentWords)) return null;
    this.registrationCalls.push(ask.alreadySent);
    return { body: openingBody(ask.alreadySent), openingStatesDate: true };
  };

  compose = async (input: IntakeAnswerInput): Promise<IntakeAnswerOutcome> => {
    if (!asksOpening(input.parentWords)) return { status: 'nothing_to_answer' };
    this.composeCalls.push(input.alreadySent);
    return { status: 'answered', body: openingBody(input.alreadySent), registration: true };
  };
}

function asksOpening(words: string): boolean {
  return /\bwhen\b/i.test(words) && /\bswim\b/i.test(words) && /\bregistration\b/i.test(words);
}

function harness(composer: OpeningComposer): {
  fake: FakeDb;
  transport: FakeTransport;
  deps: IntakeDeps;
} {
  const fake = makeFakeDb();
  const transport = new FakeTransport();
  return {
    fake,
    transport,
    deps: {
      transport,
      threadMessage: async () => 'conv-1',
      openQuestions: fakeNoOpenQuestions,
      extractor: new FakeExtractor([]),
      intentReader: new FakeIntentReader([assent('yes')]),
      radar: { compose: (input) => fakeRadar.compose(input) },
      answerComposer: composer,
      friendVoice: scriptedFriendVoice,
      identityAsk: new FakeIdentityAsk(),
      limiter: new FakeRateLimiter(() => NOW.getTime()),
      now: NOW,
    },
  };
}

function say(deps: IntakeDeps, fake: FakeDb, transport: FakeTransport, body: string) {
  return handleInboundSms(fake.db, transport.inbound(PHONE, body, { receivedAt: NOW }), deps);
}

beforeEach(() => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'false');
  vi.stubEnv('COLD_START_LADDER_ENABLED', 'false');
  vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'false');
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.env.APP_ENCRYPTION_KEY = '';
});

describe('a second registration ask does not restate the opening', () => {
  it('keeps the mark from the provisioning turn and answers the next ask forward', async () => {
    const composer = new OpeningComposer();
    const { fake, transport, deps } = harness(composer);

    await say(deps, fake, transport, 'hi');
    await say(deps, fake, transport, `${KIDS} ${ASK}`);
    const saved = await loadOpenSession(fake.db, PHONE);
    const marked = saved?.transcript.filter((entry) => entry.registration === true) ?? [];
    expect(marked.map((entry) => entry.body)).toEqual([DATE, PAGE]);
    const linkAt = transport.bodies().findIndex((body) => body.includes(PAGE));
    expect(transport.bodies().slice(linkAt).join('\n')).not.toMatch(/What should I call you/i);

    const before = transport.bodies().length;
    await say(deps, fake, transport, ASK);
    const third = transport.bodies().slice(before).join('\n');

    expect(composer.composeCalls.at(-1)).toContain('Tue Dec 8');
    expect(third).toContain(FORWARD);
    expect(third).not.toContain('Tue Dec 8');
    expect(third).not.toContain('Winter 2027');
  });

  it('keeps the mark from the off-script ladder and answers the next ask forward', async () => {
    const composer = new OpeningComposer();
    const { fake, transport, deps } = harness(composer);

    await say(deps, fake, transport, KIDS);
    await say(deps, fake, transport, ASK);
    const saved = await loadOpenSession(fake.db, PHONE);
    const marked = saved?.transcript.filter((entry) => entry.registration === true) ?? [];
    expect(marked.map((entry) => entry.body)).toEqual([DATE, PAGE]);
    const linkAt = transport.bodies().findIndex((body) => body.includes(PAGE));
    expect(transport.bodies().slice(linkAt).join('\n')).not.toMatch(/What should I call you/i);

    const before = transport.bodies().length;
    await say(deps, fake, transport, ASK);
    const third = transport.bodies().slice(before).join('\n');

    expect(composer.composeCalls).toHaveLength(2);
    expect(composer.composeCalls[0]).toBeUndefined();
    expect(composer.composeCalls[1]).toContain('Tue Dec 8');
    expect(third).toContain(FORWARD);
    expect(third).not.toContain('Tue Dec 8');
    expect(third).not.toContain('Winter 2027');
  });
});
