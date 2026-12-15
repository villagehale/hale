import { type Database, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeSilentAnswerComposer,
} from '~/lib/channel/intake/fakes';
import type { IntakeDeps } from '~/lib/channel/intake/machine';
import { openFamilyOnFirstText } from '~/lib/channel/intake/provision';
import { createSession, saveSession } from '~/lib/channel/intake/session';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { recordSignupOffer } from '~/lib/signup/store';
import { type TestDb, createTestDb, seedChild } from '~/lib/testing/pglite';
import {
  type ChannelMessageReceivedJob,
  type InboundRouteDeps,
  routeInboundText,
} from './inbound-route';

const NOW = new Date('2026-12-15T04:17:38.000Z');
const TORONTO =
  'https://anc.ca.apm.activecommunities.com/toronto/activity/search/enroll/208717?wishlist_id=0&locale=en-US';

/** A first text opened the family; intake is still open and no channel row exists yet. */
async function firstTextFamily(database: Database, phone: string) {
  const opened = await openFamilyOnFirstText(database, { phoneE164: phone, sourceCode: null });
  const session = await createSession(database, {
    phoneE164: phone,
    state: 'awaiting_ages',
    sourceCode: null,
  });
  await saveSession(database, session, { familyId: opened.familyId, userId: opened.userId }, NOW);
  const child = await seedChild(database, opened.familyId, 'Leo', 84, undefined, NOW);
  const offer = await recordSignupOffer(database, {
    familyId: opened.familyId,
    childId: typeof child === 'string' ? child : (child as { id: string }).id,
    parentUserId: opened.userId,
    activityKey: 'reg-243f344c3bace4a9',
    activityLabel: 'Gymnastics - Beginner',
    registrationUrl: TORONTO,
    sessions: [
      { id: '208717', label: '208717', startsAt: '', endsAt: '', full: false, priceCents: null },
    ],
    approvedPriceCents: null,
    now: NOW,
  });
  expect(offer.ok).toBe(true);
  return opened;
}

describe('a yes to a signup ask while intake is still open', () => {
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
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function routeDeps(
    transport: FakeTransport,
    jobs: ChannelMessageReceivedJob[],
  ): InboundRouteDeps {
    const intake: IntakeDeps = {
      transport,
      threadMessage: async () => 'conv-1',
      openQuestions: fakeNoOpenQuestions,
      extractor: new FakeExtractor([{ children: [], postalCode: null }]),
      intentReader: new FakeIntentReader([
        { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
      ]),
      radar: {
        async compose() {
          throw new Error('radar');
        },
      },
      answerComposer: fakeSilentAnswerComposer,
      identityAsk: new FakeIdentityAsk(),
      limiter: new FakeRateLimiter(() => NOW.getTime()),
      now: NOW,
      optOutReader: { read: async () => ({ intent: 'none', confirmation: '', language: 'en' }) },
    };
    return {
      database: db.database,
      intake: () => intake,
      enqueue: async (job) => {
        jobs.push(job);
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
      countOutcome: async () => {},
      now: () => NOW,
    };
  }

  it('hands the yes to C1 for the family the first text opened, before its channel exists', async () => {
    const phone = '+14165550197';
    const opened = await firstTextFamily(db.database, phone);
    vi.stubEnv('AUTHORIZED_SIGNUP_FAMILIES', opened.familyId);
    const channels = await db.database
      .select({ id: schema.parentChannels.id })
      .from(schema.parentChannels)
      .where(eq(schema.parentChannels.familyId, opened.familyId));
    expect(channels).toHaveLength(0);

    const transport = new FakeTransport();
    const jobs: ChannelMessageReceivedJob[] = [];
    const outcome = await routeInboundText(
      routeDeps(transport, jobs),
      transport.inbound(phone, 'yes please', { receivedAt: NOW }),
    );
    expect(outcome).toBe('handed_off');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.family_id).toBe(opened.familyId);
    expect(jobs[0]?.parent_user_id).toBe(opened.userId);
  });

  it('still drops a number whose channel was revoked', async () => {
    const phone = '+14165550196';
    const opened = await firstTextFamily(db.database, phone);
    vi.stubEnv('AUTHORIZED_SIGNUP_FAMILIES', opened.familyId);
    await db.database.insert(schema.parentChannels).values({
      userId: opened.userId,
      familyId: opened.familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(phone),
      phoneE164Hash: phoneBlindIndex(phone),
      verifiedAt: NOW,
      revokedAt: NOW,
    });
    const transport = new FakeTransport();
    const jobs: ChannelMessageReceivedJob[] = [];
    const outcome = await routeInboundText(
      routeDeps(transport, jobs),
      transport.inbound(phone, 'yes please', { receivedAt: NOW }),
    );
    expect(outcome).not.toBe('handed_off');
    expect(jobs).toHaveLength(0);
  });
});
