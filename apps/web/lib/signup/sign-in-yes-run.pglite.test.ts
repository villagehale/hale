import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeSilentAnswerComposer,
} from '~/lib/channel/intake/fakes';
import { type IntakeDeps, handleInboundSms } from '~/lib/channel/intake/machine';
import { openFamilyOnFirstText } from '~/lib/channel/intake/provision';
import { createSession } from '~/lib/channel/intake/session';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from './credentials/kms';
import { saveProviderCredentials } from './credentials/store';
import { runAuthorizedSignup } from './run';
import { echoOutcomeWriter } from './test-models';

const NOW = new Date('2026-12-14T23:22:33.832Z');
const TORONTO =
  'https://anc.ca.apm.activecommunities.com/toronto/activity/search/enroll/208717?wishlist_id=0&locale=en-US';
const CHECKOUT = {
  outcome: 'reached_checkout' as const,
  detail: 'none' as const,
  liveViewUrl: null,
  checkoutUrl: null,
  holdExpiresAt: null,
  cartTotalCents: null,
  confirmationNumber: null,
  opensAt: null,
  amountChargedCents: null,
  runId: 'run-toronto',
  sessionId: 'bu-session-toronto',
  costUsd: '0',
  sessionCostUsd: null,
  browserId: null,
};

describe('an ActiveNet enroll link on the first text with no saved login', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.close();
  });
  beforeEach(() => {
    vi.stubEnv('AUTHORIZED_SIGNUP_ENABLED', 'on');
    vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_PLAN_RUN_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
    vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', '');
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
    vi.stubEnv('PROVIDER_CREDENTIALS_ENABLED', 'true');
    vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', 'true');
    vi.stubEnv('AUTO_REGISTRATION_ENABLED', 'true');
    vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', 'false');
    vi.stubEnv(PROVIDER_CREDENTIALS_MASTER_KEY_ENV, Buffer.alloc(32, 9).toString('base64'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('after the login is saved, a bare yes reaches the signup handler and starts Browser Use', async () => {
    const phone = '+14165550198';
    const opened = await openFamilyOnFirstText(db.database, { phoneE164: phone, sourceCode: null });
    // The first text's own session is open while it runs; without one, a number that
    // already has its channel is a finished family and the text goes to the coach.
    await createSession(db.database, {
      phoneE164: phone,
      state: 'awaiting_details',
      sourceCode: null,
    });
    vi.stubEnv('AUTHORIZED_SIGNUP_FAMILIES', opened.familyId);
    const body = `Hi! Can you sign my son Leo up for this? He's 7. ${TORONTO}`;
    const transport = new FakeTransport();
    const run = vi.fn(async () => CHECKOUT);
    const loginLine = 'To sign Leo up I need you to sign in to your ActiveNet account first.';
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
          throw new Error('the enroll link never reaches the radar');
        },
      },
      answerComposer: fakeSilentAnswerComposer,
      identityAsk: new FakeIdentityAsk(),
      limiter: new FakeRateLimiter(() => NOW.getTime()),
      now: NOW,
      optOutReader: { read: async () => ({ intent: 'none', confirmation: '', language: 'en' }) },
      friendVoice: {
        async compose() {
          throw new Error('friend voice must not refuse this enroll link');
        },
      },
      browserUseSignup: { run },
      signupOutcomeWriter: { write: async () => loginLine },
    };
    const outcome = await handleInboundSms(db.database, transport.inbound(phone, body), deps);
    expect(outcome).toEqual({ status: 'first_touch', step: 'find_sent' });
    // No saved ActiveNet session: Browser Use is not started, and the parent hears why.
    expect(run).not.toHaveBeenCalled();
    const sent = transport.bodies().join('\n');
    // Fixed words: the registration link, then the sign-in step left for the parent.
    // Never the outcome model's "I can't complete sign-ups on this site yet".
    expect(sent).toContain(TORONTO);
    expect(sent).toMatch(/sign in to your account/);
    expect(sent).not.toMatch(/can(?:'|’)t|cannot/i);
    const offers = () =>
      db.database
        .select({
          id: schema.authorizedSignupOffers.id,
          status: schema.authorizedSignupOffers.status,
          familyId: schema.authorizedSignupOffers.familyId,
        })
        .from(schema.authorizedSignupOffers)
        .where(eq(schema.authorizedSignupOffers.familyId, opened.familyId));
    const saved = await saveProviderCredentials(db.database, {
      familyId: opened.familyId,
      parentUserId: opened.userId,
      providerHost: 'anc.ca.apm.activecommunities.com',
      username: 'dummy@example.com',
      password: 'dummy-password',
      totpSeed: null,
      now: NOW,
    });
    expect(saved.ok).toBe(true);
    expect((await offers()).map((row) => row.status)).toEqual(['handed_back']);
    const stamped = () =>
      db.database
        .select({
          id: schema.authorizedSignupOffers.id,
          status: schema.authorizedSignupOffers.status,
          lastAskedSeq: schema.authorizedSignupOffers.lastAskedSeq,
        })
        .from(schema.authorizedSignupOffers)
        .where(eq(schema.authorizedSignupOffers.familyId, opened.familyId));
    const yes = await handleInboundSms(db.database, transport.inbound(phone, 'yes'), deps);
    const [inRow] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: opened.familyId,
        parentUserId: opened.userId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        body: 'yes',
        inGroup: false,
        status: 'delivered',
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    const runs: unknown[] = [];
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: opened.familyId,
        parentUserId: opened.userId,
        body: 'yes',
        inboundChannelMessageId: inRow?.id ?? null,
        existingThread: true,
        now: NOW,
      },
      {
        browserUseSignup: {
          run: async () => {
            runs.push(1);
            return CHECKOUT;
          },
        },
        consentReader: {
          async read() {
            return { verdict: 'consent', sessionId: '208717' };
          },
        },
        outcomeWriter: echoOutcomeWriter(),
        approvalAsk: { write: async () => null },
        announce: async () => undefined,
      },
    );
    expect(yes).toEqual({ status: 'ignored', reason: 'no_open_conversation' });
    expect(runs.length).toBe(1);
    expect(result.outcome).toBe('reached_checkout');
    expect((await stamped()).map((row) => row.lastAskedSeq)).not.toEqual([null]);
  });
});
