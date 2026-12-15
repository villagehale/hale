import { schema } from '@hale/db';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
    expect(run).toHaveBeenCalledTimes(1);
    expect(announced.join('\n')).toContain('run-toronto');
    expect(result.claimed).toBe(true);
    expect(announced.join('\n')).not.toMatch(/detail page|class name/i);
  });
});
