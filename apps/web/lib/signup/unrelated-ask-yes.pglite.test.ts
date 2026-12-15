import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HandlerContext } from '~/lib/channel/router/route';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from './credentials/kms';
import { saveProviderCredentials } from './credentials/store';
import { enrollLinkHandler } from './enroll-link';
import { runAuthorizedSignup } from './run';
import { askStamp } from './store';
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

  it('a yes after a newer unrelated sign-up ask does not start a run', async () => {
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
    const body = `Hi! Can you sign my son Leo up for this? He's 7. ${TORONTO}`;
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
    const askFacts: { sessions: readonly { label: string }[] }[] = [];
    const approvalAsk = {
      write: async (facts: { sessions: readonly { label: string }[] }) => {
        askFacts.push(facts);
        return {
          bubbles: [`Want me to sign Leo up for ${facts.sessions[0]?.label}? Reply yes.`],
          attachLink: false,
        };
      },
    };
    const handler = enrollLinkHandler({
      browserUseSignup: { run },
      approvalAsk,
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
    const verdict = (await handler.handle(db.database, ctx)) as Extract<
      Awaited<ReturnType<typeof handler.handle>>,
      { claimed: true }
    >;
    const offers = await db.database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));

    expect(run).not.toHaveBeenCalled();
    expect(verdict.claimed).toBe(true);
    const askText = [verdict.reply ?? '', ...(verdict.replies ?? [])].join('\n');
    expect(askText.length).toBeGreaterThan(0);
    expect(askText).not.toContain('208717');
    expect(askFacts[0]?.sessions[0]?.label).toBe('this class');
    expect(offers.map((row) => row.status)).toEqual(['pending']);
    // The router sends the ask and keeps its stamp, so the ask is this offer's.
    expect(verdict.stamp).toBeDefined();
    if (verdict.stamp) {
      const keep = await verdict.stamp();
      const [out] = await db.database
        .insert(schema.channelMessages)
        .values({
          familyId: seeded.familyId,
          parentUserId: seeded.parentUserId,
          channel: 'imessage',
          direction: 'out',
          category: 'reply',
          status: 'delivered',
          body: askText,
          inGroup: false,
          sentAt: NOW,
        })
        .returning({ id: schema.channelMessages.id });
      if (keep && out) await keep(out.id);
    }
    // A newer ask on another offer of theirs: the bare yes answers that one, not this offer.
    const [child] = await db.database
      .select({ id: schema.children.id })
      .from(schema.children)
      .where(eq(schema.children.familyId, seeded.familyId))
      .limit(1);
    const [other] = await db.database
      .insert(schema.authorizedSignupOffers)
      .values({
        familyId: seeded.familyId,
        childId: child?.id ?? '',
        parentUserId: seeded.parentUserId,
        activityKey: 'other-class',
        providerHost: 'anc.ca.apm.activecommunities.com/other',
        activityLabel: 'Other class',
        registrationUrl:
          'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/300001',
        sessions: [
          {
            id: '300001',
            label: 'Other class',
            startsAt: '',
            endsAt: '',
            full: false,
            priceCents: null,
          },
        ],
        approvedPriceCents: null,
        status: 'pending',
      })
      .returning({ id: schema.authorizedSignupOffers.id });
    if (!other) throw new Error('other offer not inserted');
    const keepOther = await askStamp(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerIds: [other.id],
    })();
    const [outOther] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        channel: 'imessage',
        direction: 'out',
        category: 'reply',
        status: 'delivered',
        body: 'Want me to sign Leo up for the other class?',
        inGroup: false,
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    if (outOther) await keepOther(outOther.id);
    const [yesRow] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        status: 'delivered',
        body: 'yes',
        inGroup: false,
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    const yesRun = vi.fn(async () => CHECKOUT);
    const _yes = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body: 'yes',
        inboundChannelMessageId: yesRow?.id ?? null,
        existingThread: true,
        now: NOW,
      },
      {
        browserUseSignup: { run: yesRun },
        consentReader: {
          async read() {
            return { verdict: 'consent', sessionId: null };
          },
        },
        outcomeWriter: echoOutcomeWriter(),
        approvalAsk,
        announce: async () => undefined,
      },
    );
    expect(yesRun).not.toHaveBeenCalled();
  });
});
