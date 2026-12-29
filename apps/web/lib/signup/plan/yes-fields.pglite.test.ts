import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { sentSignupText } from '~/lib/signup/sent-text.fixture';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { AUTO_REGISTRATION_ENABLED_ENV } from '../auto-registration/flag';
import {
  PROVIDER_ACCOUNT_CREATE_ENABLED_ENV,
  PROVIDER_CREDENTIALS_ENABLED_ENV,
} from '../credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from '../credentials/kms';
import { saveProviderCredentials } from '../credentials/store';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from '../flag';
import { runAuthorizedSignup } from '../run';
import { askStamp, recordSignupOffer } from '../store';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from './flag';
import type { PlanReader, PlanReading } from './reader';
import { claimDuePlan } from './store';
import type { PlanReplyFacts, PlanReplyWriter } from './writer';

const KEY = Buffer.alloc(32, 4).toString('base64');
const NOW = new Date('2026-12-29T18:11:22.000Z');
const URL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/205038';
const HOST = 'anc.ca.apm.activecommunities.com';
const HTML = `<!doctype html><html><body>
<script>window.__reduxInitialState = { configurations: {
  "conf_customers_lastname_req": true,
  "conf_customers_birthdate_req": true,
  "conf_customers_email_req": true,
  "conf_customers_streetaddress_req": true,
  "conf_customers_hphone_req": true,
  "conf_customers_phone_req": true,
  "conf_customers_emergency1_req": false,
  "conf_customers_medicalalert_req": false
} };</script>
<footer>City of Toronto, 100 Queen Street West. Emergency. Medical.</footer>
</body></html>`;
const SESSIONS = [
  {
    id: '205038-tue-1845',
    label: 'Gymnastics - Beginner',
    startsAt: '2027-01-05T23:45:00.000Z',
    endsAt: '2027-01-05T00:45:00.000Z',
    full: false,
    priceCents: 6210,
  },
];
const APPROVE: PlanReading = {
  verdict: 'approve',
  choiceIds: ['205038-tue-1845'],
  maxPriceCents: 6210,
  waiverAccepted: true,
  named: null,
};

let db: TestDb;
let seq = 0;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
  vi.stubEnv(AUTO_REGISTRATION_ENABLED_ENV, 'true');
  vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, 'true');
  vi.stubEnv(PROVIDER_ACCOUNT_CREATE_ENABLED_ENV, 'true');
  vi.stubEnv(PROVIDER_CREDENTIALS_MASTER_KEY_ENV, KEY);
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function fakes() {
  const written: PlanReplyFacts[] = [];
  const asked: string[] = [];
  const planReader: PlanReader = { read: vi.fn(async () => APPROVE) };
  const planWriter: PlanReplyWriter = {
    write: vi.fn(async (facts: PlanReplyFacts) => {
      written.push(facts);
      return `reply for ${facts.moment}`;
    }),
  };
  return {
    written,
    asked,
    planReader,
    planWriter,
    fetchRegistrationPage: async () => ({ outcome: 'fetched' as const, body: Buffer.from(HTML) }),
    fieldAskWrite: async (_client: unknown, facts: { field: string }) => {
      asked.push(facts.field);
      return `ask for ${facts.field}`;
    },
  };
}

async function family() {
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 48, undefined, NOW);
  await db.database
    .update(schema.children)
    .set({ dobPrecision: 'exact' })
    .where(eq(schema.children.id, childId));
  seq += 1;
  const phone = `+1416555${String(500 + seq).padStart(4, '0')}`;
  await db.database.insert(schema.parentChannels).values({
    userId: seeded.parentUserId,
    familyId: seeded.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: NOW,
  });
  const offer = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: 'gymnastics-beginner',
    activityLabel: 'Gymnastics - Beginner',
    registrationUrl: URL,
    sessions: SESSIONS,
    approvedPriceCents: 6210,
    planOpensAt: NOW,
    planAlreadyOpen: true,
    now: new Date(NOW.getTime() - 60_000),
  });
  if (!offer.ok) throw new Error(offer.reason);
  const sent = await sentSignupText(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    sentAt: new Date(NOW.getTime() - 30_000),
  });
  const keep = await askStamp(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    offerIds: [offer.id],
  })();
  await keep(sent);
  await saveProviderCredentials(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    providerHost: HOST,
    username: 'parent-login',
    password: 'fixture-pass',
    now: NOW,
  });
  return { ...seeded, childId, offerId: offer.id };
}

async function inbound(f: { familyId: string; parentUserId: string }, body: string) {
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      body,
      inGroup: false,
      sentAt: NOW,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('no inbound');
  return row.id;
}

describe('a plan yes that still needs a field', () => {
  it('asks only for the missing child last name and does not send the starting confirmation', async () => {
    const f = await family();
    const models = fakes();
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'yes',
        inboundChannelMessageId: await inbound(f, 'yes'),
        existingThread: true,
        now: NOW,
      },
      models,
    );
    expect(models.asked).toEqual(['child_last_name']);
    expect(models.written.map((row) => row.moment)).not.toContain('approved');
    expect(result.claimed).toBe(true);
    expect(result.reply).toBe('ask for child_last_name');
    const [offer] = await db.database
      .select({ autoRegistration: schema.authorizedSignupOffers.autoRegistration })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect(offer?.autoRegistration).toMatchObject({
      phase: 'awaiting_field',
      pendingField: 'child_last_name',
    });
    const [inboundRow] = await db.database
      .select({ signupConsumedAt: schema.channelMessages.signupConsumedAt })
      .from(schema.channelMessages)
      .where(
        and(
          eq(schema.channelMessages.familyId, f.familyId),
          eq(schema.channelMessages.direction, 'in'),
        ),
      );
    expect(inboundRow?.signupConsumedAt).toEqual(NOW);
  });

  it('does not let the sweep claim the plan while the yes is still deciding fields', async () => {
    const f = await family();
    const models = fakes();
    let claimedDuringFetch: unknown = 'not-run';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'yes',
        inboundChannelMessageId: await inbound(f, 'yes'),
        existingThread: true,
        now: NOW,
      },
      {
        ...models,
        fetchRegistrationPage: async () => {
          claimedDuringFetch = await claimDuePlan(db.database, {
            now: NOW,
            leadMs: 0,
            leaseMs: 60_000,
          });
          return { outcome: 'fetched' as const, body: Buffer.from(HTML) };
        },
      },
    );
    expect(claimedDuringFetch).toBeNull();
    expect(result.reply).toBe('ask for child_last_name');
    const [offer] = await db.database
      .select({
        status: schema.authorizedSignupOffers.status,
        autoRegistration: schema.authorizedSignupOffers.autoRegistration,
      })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect(offer?.status).toBe('planned');
    expect(offer?.autoRegistration).toMatchObject({ phase: 'awaiting_field' });
    expect(await claimDuePlan(db.database, { now: NOW, leadMs: 0, leaseMs: 60_000 })).toBeNull();
  });

  it('leaves an unwritten field question retryable and does not park the plan', async () => {
    const f = await family();
    const models = fakes();
    const messageId = await inbound(f, 'yes');
    const failed = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'yes',
        inboundChannelMessageId: messageId,
        existingThread: true,
        now: NOW,
      },
      {
        ...models,
        fieldAskWrite: async () => null,
      },
    );
    expect(failed).toMatchObject({
      claimed: true,
      reply: null,
      unsent: 'reply_unwritten',
    });
    const [afterFail] = await db.database
      .select({
        status: schema.authorizedSignupOffers.status,
        autoRegistration: schema.authorizedSignupOffers.autoRegistration,
      })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect(afterFail?.autoRegistration).not.toMatchObject({ phase: 'awaiting_field' });
    expect(await claimDuePlan(db.database, { now: NOW, leadMs: 0, leaseMs: 60_000 })).toBeNull();
    const [inboundRow] = await db.database
      .select({ signupConsumedAt: schema.channelMessages.signupConsumedAt })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.id, messageId));
    expect(inboundRow?.signupConsumedAt).toBeNull();

    const retried = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'yes',
        inboundChannelMessageId: messageId,
        existingThread: true,
        now: new Date(NOW.getTime() + 1000),
      },
      models,
    );
    expect(retried.reply).toBe('ask for child_last_name');
    expect(models.asked).toEqual(['child_last_name']);
    const [afterRetry] = await db.database
      .select({ autoRegistration: schema.authorizedSignupOffers.autoRegistration })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect(afterRetry?.autoRegistration).toMatchObject({
      phase: 'awaiting_field',
      pendingField: 'child_last_name',
    });
  });

  it('sends the starting confirmation once the last needed field is in, and not twice', async () => {
    const f = await family();
    const models = fakes();
    await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'yes',
        inboundChannelMessageId: await inbound(f, 'yes'),
        existingThread: true,
        now: NOW,
      },
      models,
    );
    const answered = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'Brightwater',
        inboundChannelMessageId: await inbound(f, 'Brightwater'),
        existingThread: true,
        now: new Date(NOW.getTime() + 1000),
      },
      {
        ...models,
        fieldAnswerRead: async () => ({ field: 'child_last_name' as const, value: 'Brightwater' }),
      },
    );
    expect(answered.claimed).toBe(true);
    expect(answered.reply).toBe('reply for approved');
    expect(models.written.filter((row) => row.moment === 'approved')).toHaveLength(1);

    const again = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'Brightwater',
        inboundChannelMessageId: await inbound(f, 'Brightwater'),
        existingThread: true,
        now: new Date(NOW.getTime() + 2000),
      },
      {
        ...models,
        fieldAnswerRead: async () => ({ field: 'child_last_name' as const, value: 'Brightwater' }),
      },
    );
    expect(models.written.filter((row) => row.moment === 'approved')).toHaveLength(1);
    expect(again.reply).not.toBe('reply for approved');
  });
});
