import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HandlerContext } from '~/lib/channel/router/route';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from './credentials/kms';
import { saveProviderCredentials } from './credentials/store';
import { enrollLinkHandler } from './enroll-link';
import { echoOutcomeWriter } from './test-models';

const NOW = new Date('2026-12-15T13:04:28.000Z');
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
  runId: 'run-returning',
  sessionId: 'bu-session-returning',
  costUsd: '0',
  sessionCostUsd: null,
  browserId: null,
};

describe('a returning family with a saved login sends an enroll link through the router', () => {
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

  it('does not start Browser Use on that first text, and asks the parent instead', async () => {
    const seeded = await seedFamily(db.database);
    await seedChild(db.database, seeded.familyId, 'Leo', 84, undefined, NOW);
    const saved = await saveProviderCredentials(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      providerHost: 'anc.ca.apm.activecommunities.com',
      username: 'dummy@example.com',
      password: 'dummy-password',
      totpSeed: null,
      now: NOW,
    });
    expect(saved.ok).toBe(true);
    const body = "Hi! Can you sign my son Leo up for this? He's 7. " + TORONTO;
    const [inbound] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        status: 'delivered',
        body,
        inGroup: false,
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    if (!inbound) throw new Error('no inbound row');
    const run = vi.fn(async () => CHECKOUT);
    const sent: string[] = [];
    const handler = enrollLinkHandler({
      browserUseSignup: { run },
      approvalAsk: { write: async (facts) => ({ bubbles: ['Signing Leo up. ' + facts.runId], attachLink: false }) },
      outcomeWriter: echoOutcomeWriter(),
    });
    const ctx = {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      conversationId: 'conv-returning',
      body,
      now: NOW,
      inboundChannelMessageId: inbound.id,
      resolved: null,
      openQuestions: async () => [],
      send: async (b: string) => {
        sent.push(b);
        return { status: 'sent' };
      },
    } as unknown as HandlerContext;
    expect(await handler.detects(db.database, ctx)).toBe(true);
    const verdict = await handler.handle(db.database, ctx);
    const offers = await db.database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));
    console.log('REPRO', JSON.stringify({ runs: run.mock.calls.length, verdict, sent, offers }));
    expect(run).not.toHaveBeenCalled();
  });
});
