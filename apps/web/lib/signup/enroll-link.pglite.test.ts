import { schema } from '@hale/db';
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
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { storeProviderSession } from './browser-use/vault';
import { handEnrollLink } from './enroll-link';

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

describe('an ActiveNet enroll link', () => {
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
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('hands the Toronto enroll link to Browser Use with the family and the child', async () => {
    const seeded = await seedFamily(db.database);
    await seedChild(db.database, seeded.familyId, 'Leo', 84, undefined, NOW);
    const stored = await storeProviderSession(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      providerHost: 'anc.ca.apm.activecommunities.com',
      storageState: {
        cookies: [{ name: 'JSESSIONID', value: 'c', domain: '.activecommunities.com' }],
      },
      capturedAt: new Date(NOW.getTime() - 60 * 60 * 1000),
    });
    expect(stored.ok).toBe(true);
    const [inbound] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        status: 'delivered',
        body: `Hi! Can you sign my son Leo up for this? He's 7. ${TORONTO}`,
        inGroup: false,
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    if (!inbound) throw new Error('no inbound row');

    const fetchPage = vi.fn(async () => {
      throw new Error('fetched');
    });
    vi.stubGlobal('fetch', fetchPage);
    const announced: string[] = [];
    const run = vi.fn(
      async (input: {
        familyId?: string;
        registrationUrl: string;
        identity: { childFirstName: string | null };
        session: { startsAt: string };
      }) => {
        expect(input.familyId).toBe(seeded.familyId);
        expect(input.registrationUrl).toContain('/toronto/activity/search/enroll/208717');
        expect(input.identity.childFirstName).toBe('Leo');
        expect(input.session.startsAt).toBe('');
        return CHECKOUT;
      },
    );
    const result = await handEnrollLink(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: `Hi! Can you sign my son Leo up for this? He's 7. ${TORONTO}`,
        now: NOW,
        inboundChannelMessageId: inbound.id,
        openQuestions: async () => [],
      },
      {
        browserUseSignup: { run },
        approvalAsk: {
          write: async (facts) => ({
            bubbles: [`Signing Leo up. ${facts.runId}`],
            attachLink: false,
          }),
        },
        announce: async (bubbles) => {
          announced.push(...bubbles);
        },
        outcomeWriter: { write: async () => 'At checkout.' },
      },
    );

    expect(fetchPage).not.toHaveBeenCalled();
    // The enroll link is the request, not a yes: no run starts, and the parent gets the ask.
    expect(run).not.toHaveBeenCalled();
    expect(result.claimed).toBe(true);
    expect([result.reply ?? '', ...(result.replies ?? []), ...announced].join('\n')).not.toMatch(
      /detail page|class name/i,
    );
    expect(result.reply ?? '').not.toBe('');
  });

  it('starts Browser Use from the first text, query string included', async () => {
    const phone = '+14165550199';
    const opened = await openFamilyOnFirstText(db.database, { phoneE164: phone, sourceCode: null });
    // The first text's own session is open while it runs; without one, a number that
    // already has its channel is a finished family and the text goes to the coach.
    await createSession(db.database, {
      phoneE164: phone,
      state: 'awaiting_details',
      sourceCode: null,
    });
    vi.stubEnv('AUTHORIZED_SIGNUP_FAMILIES', opened.familyId);
    const stored = await storeProviderSession(db.database, {
      familyId: opened.familyId,
      parentUserId: opened.userId,
      providerHost: 'anc.ca.apm.activecommunities.com',
      storageState: {
        cookies: [{ name: 'JSESSIONID', value: 'c', domain: '.activecommunities.com' }],
      },
      capturedAt: new Date(NOW.getTime() - 60 * 60 * 1000),
    });
    expect(stored.ok).toBe(true);
    const body = `Hi! Can you sign my son Leo up for this? He's 7. ${TORONTO}`;
    const transport = new FakeTransport();
    const run = vi.fn(async () => CHECKOUT);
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
      signupApprovalAsk: {
        write: async (facts) => ({
          bubbles: [`Signing Leo up. ${facts.runId}`],
          attachLink: false,
        }),
      },
      signupOutcomeWriter: { write: async () => 'At checkout.' },
    };
    const outcome = await handleInboundSms(db.database, transport.inbound(phone, body), deps);
    expect(outcome).toEqual({ status: 'first_touch', step: 'find_sent' });
    // The enroll link is the request, not a yes: no run starts, and the parent gets the ask.
    expect(run).not.toHaveBeenCalled();
    const sent = transport.bodies().join('\n');
    expect(sent.length).toBeGreaterThan(0);
    expect(sent).not.toContain('run-toronto');
    expect(sent).not.toMatch(/can(?:not|'t|’t)\s+sign/i);
  });
});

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
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('sends the login reply the signup run hands back, instead of going silent', async () => {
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
    expect(sent).not.toContain(loginLine);
  });
});

describe('an ActiveNet enroll link on the first text when signup is closed for this family', () => {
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
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('still sends the registration link and the step left, never "I can\'t" and never silence', async () => {
    const phone = '+14165550197';
    const opened = await openFamilyOnFirstText(db.database, { phoneE164: phone, sourceCode: null });
    await createSession(db.database, {
      phoneE164: phone,
      state: 'awaiting_details',
      sourceCode: null,
    });
    // Allowlist closed: another family is listed, not this one.
    vi.stubEnv('AUTHORIZED_SIGNUP_FAMILIES', '00000000-0000-4000-8000-000000000000');
    expect(opened.familyId).not.toBe('00000000-0000-4000-8000-000000000000');
    const body = `Hi! Can you sign my son Leo up for this? He's 7. ${TORONTO}`;
    const transport = new FakeTransport();
    const run = vi.fn(async () => CHECKOUT);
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
          throw new Error('friend voice must not answer this enroll link');
        },
      },
      browserUseSignup: { run },
    };
    await handleInboundSms(db.database, transport.inbound(phone, body), deps);
    expect(run).not.toHaveBeenCalled();
    const sent = transport.bodies().join('\n');
    expect(sent).toContain(TORONTO);
    expect(sent).toMatch(/complete the registration yourself/);
    expect(sent).not.toMatch(/can(?:'|’)t|cannot/i);
  });
});
