import { schema } from '@hale/db';
import { and, eq, ne } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { sentSignupText } from '~/lib/signup/sent-text.fixture';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import type { ActiveNetFetch } from '../activenet-detail';
import { AUTO_REGISTRATION_ENABLED_ENV } from '../auto-registration/flag';
import { BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV } from '../browser-use/flag';
import {
  PROVIDER_ACCOUNT_CREATE_ENABLED_ENV,
  PROVIDER_CREDENTIALS_ENABLED_ENV,
} from '../credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from '../credentials/kms';
import { saveProviderCredentials } from '../credentials/store';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from '../flag';
import { offerSignupFromFacts } from '../offer-from-facts';
import { runAuthorizedSignup } from '../run';
import { askStamp, recordSignupOffer } from '../store';
import { termsAskStamp } from '../terms/store';
import { finishStaleFieldDecisions } from './fill-ask';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from './flag';
import type { PlanReader, PlanReading } from './reader';
import { runDueSignupPlans } from './run';
import { approveSignupPlan, claimDuePlan } from './store';
import { type PlanReplyFacts, type PlanReplyWriter, planReplyUserMessage } from './writer';

const KEY = Buffer.alloc(32, 4).toString('base64');
const NOW = new Date('2026-12-29T18:11:22.000Z');
const URL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/205038';
const THROW_URL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/205039';
const HOST = 'anc.ca.apm.activecommunities.com';
const ADA_DOB = '2019-06-15';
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

async function family(options: { registrationUrl?: string } = {}) {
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
    registrationUrl: options.registrationUrl ?? URL,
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

function activeNetTermsFetch(): ActiveNetFetch {
  return async (url) => {
    if (url.includes('/estimateprice/')) {
      return new Response(
        JSON.stringify({ body: { estimateprice: { estimate_price: '$62.10', free: false } } }),
        { status: 200 },
      );
    }
    if (url.includes('/meetingandregistrationdates/')) {
      return new Response(JSON.stringify({ body: {} }), { status: 200 });
    }
    if (url.includes('/rest/activity/detail/')) {
      return new Response(
        JSON.stringify({
          body: {
            detail: {
              activity_id: 205038,
              activity_name: 'Gymnastics - Beginner',
              first_date: '2027-01-05',
              last_date: '2027-01-05',
              space_status: '7 openings remaining',
              age_min_year: 4,
              age_min_month: 0,
              age_min_week: 0,
              age_max_year: 12,
              age_max_month: 0,
              age_max_week: 0,
              age_description: 'Age at least 4 yrs but less than 12 yrs',
            },
          },
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify('missing'), { status: 404 });
  };
}

async function prodRun2Family() {
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 48, undefined, NOW);
  await db.database
    .update(schema.children)
    .set({ lastName: 'Brightwater', dateOfBirth: ADA_DOB, dobPrecision: 'exact' })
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
  const models = fakes();
  const offered = await offerSignupFromFacts(
    db.database,
    {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      childId,
      now: NOW,
      planOpensAt: NOW,
      activityLabel: 'Gymnastics - Beginner',
      facts: {
        source: 'chat',
        evidence: 'sign Ada up',
        registrationUrl: URL,
        sessions: SESSIONS,
        approvedPriceCents: 6210,
        language: null,
      },
    },
    {
      planWriter: models.planWriter,
      terms: {
        fetchBody: async () => ({ outcome: 'fetched' as const, body: Buffer.from(HTML) }),
        preflightReader: { read: async () => null },
        activeNetFetch: activeNetTermsFetch(),
      },
    },
  );
  if (!offered.ok) throw new Error(offered.reason);
  const sent = await sentSignupText(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    sentAt: new Date(NOW.getTime() - 30_000),
  });
  const keep = await termsAskStamp(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    offerIds: [offered.offerId],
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
  return { ...seeded, childId, offerId: offered.offerId };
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

  it('a take-back during the field-decision hold cancels the plan and does not ask a field', async () => {
    const f = await family();
    const yesId = await leaveFieldDecisionHold(f);
    const models = fakes();
    const takeBack: PlanReader = {
      read: vi.fn(async () => ({ verdict: 'take_back' as const, named: null })),
    };
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: "actually don't sign her up",
        inboundChannelMessageId: await inbound(f, "actually don't sign her up"),
        existingThread: true,
        now: new Date(NOW.getTime() + 1000),
      },
      { ...models, planReader: takeBack },
    );
    expect(yesId).toBeTruthy();
    expect(takeBack.read).toHaveBeenCalled();
    expect(result.outcome).toBe('plan_cancelled');
    expect(result.reply).toBe('reply for cancelled');
    expect(models.asked).toEqual([]);
    const [offer] = await db.database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect(offer?.status).toBe('handed_back');
  });

  it('an unrelated message during the hold is read and not swallowed', async () => {
    const f = await family();
    await leaveFieldDecisionHold(f);
    const models = fakes();
    const unrelated: PlanReader = { read: vi.fn(async () => ({ verdict: 'unrelated' as const })) };
    const questionId = await inbound(f, 'what time does pickup start?');
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'what time does pickup start?',
        inboundChannelMessageId: questionId,
        existingThread: true,
        now: new Date(NOW.getTime() + 1000),
      },
      { ...models, planReader: unrelated },
    );
    expect(unrelated.read).toHaveBeenCalled();
    expect(result.claimed).toBe(false);
    expect(models.asked).toEqual([]);
    const [question] = await db.database
      .select({ signupConsumedAt: schema.channelMessages.signupConsumedAt })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.id, questionId));
    expect(question?.signupConsumedAt).toBeNull();
    const [held] = await db.database
      .select({ autoRegistration: schema.authorizedSignupOffers.autoRegistration })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect(held?.autoRegistration).toMatchObject({ phase: 'awaiting_field_decision' });

    const sent: string[] = [];
    const finished = await finishStaleFieldDecisions(
      db.database,
      { now: new Date(NOW.getTime() + 61_000) },
      {
        fetchRegistrationPage: models.fetchRegistrationPage,
        fieldAskWrite: models.fieldAskWrite,
        transport: {
          send: async (message) => {
            sent.push(message.body);
            return {
              providerMessageId: 'msg-field',
              transport: 'imessage' as const,
              chatId: 'chat-1',
            };
          },
        },
      },
    );
    expect(finished).toBe(1);
    expect(sent).toEqual(['ask for child_last_name']);
    const [after] = await db.database
      .select({ autoRegistration: schema.authorizedSignupOffers.autoRegistration })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect(after?.autoRegistration).toMatchObject({ phase: 'awaiting_field' });
    const [stillOpen] = await db.database
      .select({ signupConsumedAt: schema.channelMessages.signupConsumedAt })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.id, questionId));
    expect(stillOpen?.signupConsumedAt).toBeNull();
  });

  it('a second turn during the yes does not run the field decision again', async () => {
    const f = await family();
    const models = fakes();
    let releaseFetch: () => void = () => undefined;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let fetches = 0;
    const yesId = await inbound(f, 'yes');
    const first = runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'yes',
        inboundChannelMessageId: yesId,
        existingThread: true,
        now: NOW,
      },
      {
        ...models,
        fetchRegistrationPage: async () => {
          fetches += 1;
          if (fetches === 1) await fetchGate;
          return { outcome: 'fetched' as const, body: Buffer.from(HTML) };
        },
      },
    );
    await vi.waitFor(async () => {
      const [offer] = await db.database
        .select({ autoRegistration: schema.authorizedSignupOffers.autoRegistration })
        .from(schema.authorizedSignupOffers)
        .where(eq(schema.authorizedSignupOffers.id, f.offerId));
      expect(offer?.autoRegistration).toMatchObject({ phase: 'awaiting_field_decision' });
    });
    const unrelated: PlanReader = { read: vi.fn(async () => ({ verdict: 'unrelated' as const })) };
    const second = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'what time does pickup start?',
        inboundChannelMessageId: await inbound(f, 'what time does pickup start?'),
        existingThread: true,
        now: new Date(NOW.getTime() + 500),
      },
      {
        ...models,
        planReader: unrelated,
        fetchRegistrationPage: async () => {
          fetches += 1;
          return { outcome: 'fetched' as const, body: Buffer.from(HTML) };
        },
      },
    );
    releaseFetch();
    const firstResult = await first;
    expect(second.claimed).toBe(false);
    expect(unrelated.read).toHaveBeenCalled();
    expect(firstResult.reply).toBe('ask for child_last_name');
    expect(models.asked).toEqual(['child_last_name']);
    expect(fetches).toBe(1);
  });

  it('a group message during the hold does not resume the field decision', async () => {
    const f = await family();
    await leaveFieldDecisionHold(f);
    const models = fakes();
    const takeBackReader: PlanReader = {
      read: vi.fn(async () => ({ verdict: 'unrelated' as const })),
    };
    const [row] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        status: 'delivered',
        body: 'what time does pickup start?',
        inGroup: true,
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    if (!row) throw new Error('no inbound');
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'what time does pickup start?',
        inboundChannelMessageId: row.id,
        existingThread: true,
        now: new Date(NOW.getTime() + 1000),
      },
      { ...models, takeBackReader },
    );
    expect(result.claimed).toBe(false);
    expect(models.asked).toEqual([]);
    expect(takeBackReader.read).toHaveBeenCalled();
  });

  it('retries the authorizing yes and finishes a hold left by a crash', async () => {
    const f = await family();
    const yesId = await leaveFieldDecisionHold(f);
    const models = fakes();
    const retried = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'yes',
        inboundChannelMessageId: yesId,
        existingThread: true,
        now: new Date(NOW.getTime() + 1000),
      },
      models,
    );
    expect(retried.reply).toBe('ask for child_last_name');
    expect(models.asked).toEqual(['child_last_name']);
  });

  it('stops field-decision sweep retries at the cap and does not start a run', async () => {
    const f = await family();
    await leaveFieldDecisionHold(f);
    let writes = 0;
    let pages = 0;
    const error = vi.spyOn(console, 'error').mockImplementation((payload, message) => {
      const site =
        payload && typeof payload === 'object' && 'page' in payload
          ? String((payload as { page: unknown }).page)
          : '';
      if (
        site === 'registration_walkthrough_unwritten' ||
        (typeof message === 'string' && message.includes('registration_walkthrough_unwritten'))
      ) {
        pages += 1;
      }
    });
    const transport = {
      send: async () => ({
        providerMessageId: 'msg-field',
        transport: 'imessage' as const,
        chatId: 'chat-1',
      }),
    };
    const sweep = (now: Date) =>
      finishStaleFieldDecisions(
        db.database,
        { now },
        {
          fetchRegistrationPage: async () => ({
            outcome: 'fetched' as const,
            body: Buffer.from(HTML),
          }),
          fieldAskWrite: async () => {
            writes += 1;
            return null;
          },
          transport,
        },
      );

    try {
      await sweep(new Date(NOW.getTime() + 61_000));
      const [afterFirst] = await db.database
        .select({
          status: schema.authorizedSignupOffers.status,
          autoRegistration: schema.authorizedSignupOffers.autoRegistration,
        })
        .from(schema.authorizedSignupOffers)
        .where(eq(schema.authorizedSignupOffers.id, f.offerId));
      expect(afterFirst?.status).toBe('planned');
      expect(afterFirst?.autoRegistration).toMatchObject({
        phase: 'awaiting_field_decision',
        fieldDecisionAttempts: 1,
      });
      const writesAfterFirst = writes;
      const pagesAfterFirst = pages;
      expect(writesAfterFirst).toBeGreaterThanOrEqual(1);
      expect(pagesAfterFirst).toBeGreaterThanOrEqual(1);

      await sweep(new Date(NOW.getTime() + 71_000));
      expect(writes).toBe(writesAfterFirst);

      await sweep(new Date(NOW.getTime() + 10 * 60_000));
      await sweep(new Date(NOW.getTime() + 20 * 60_000));
      await sweep(new Date(NOW.getTime() + 30 * 60_000));
      const writesAtCap = writes;
      const pagesAtCap = pages;
      await sweep(new Date(NOW.getTime() + 40 * 60_000));
      await sweep(new Date(NOW.getTime() + 50 * 60_000));
      expect(writes).toBe(writesAtCap);
      expect(pages).toBe(pagesAtCap);

      const [offer] = await db.database
        .select({
          status: schema.authorizedSignupOffers.status,
          autoRegistration: schema.authorizedSignupOffers.autoRegistration,
        })
        .from(schema.authorizedSignupOffers)
        .where(eq(schema.authorizedSignupOffers.id, f.offerId));
      expect(offer?.status).toBe('handed_back');
      expect(offer?.autoRegistration).not.toMatchObject({ phase: 'awaiting_field' });
      const audits = await db.database
        .select({ after: schema.auditLog.after })
        .from(schema.auditLog)
        .where(
          and(eq(schema.auditLog.familyId, f.familyId), eq(schema.auditLog.targetId, f.offerId)),
        );
      expect(audits.map((row) => row.after)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            step: 'field_decision_exhausted',
            outcome: 'needs_human',
          }),
        ]),
      );
      const claimed = await claimDuePlan(db.database, {
        now: new Date(NOW.getTime() + 50 * 60_000),
        leadMs: 0,
        leaseMs: 60_000,
      });
      expect(claimed === null || claimed === 'contended' || claimed.offerId !== f.offerId).toBe(
        true,
      );
    } finally {
      error.mockRestore();
    }
  });

  it('approves the Prod run 2 yes on terms when every needed field is already known', async () => {
    vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
    vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', 'true');
    vi.stubEnv(BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV, '');
    const f = await prodRun2Family();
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
      {
        ...models,
        dobReader: { read: async () => ({ said: null, date: null, otherPerson: false }) },
      },
    );
    expect(models.asked).toEqual([]);
    expect(result.outcome).toBe('plan_approved');
    expect(result.reply).toBe('reply for approved');
    expect(models.written.map((row) => row.moment)).toContain('approved');
    const approved = models.written.find((row) => row.moment === 'approved');
    expect(approved?.runsNow).toBe(true);
    expect(approved?.terms?.runsNow).toBe(true);
    expect(approved?.opensAt).toBeNull();
    const message = JSON.parse(planReplyUserMessage(approved as PlanReplyFacts, null));
    expect(message.facts.alsoQueueing).toBeUndefined();
    expect(message.facts.opensAt).toBeUndefined();
    expect(message.facts.terms.runsNow).toBe(true);
    const [terms] = await db.database
      .select({
        approved: schema.authorizedSignupTerms.approved,
        askedMessageId: schema.authorizedSignupTerms.askedMessageId,
      })
      .from(schema.authorizedSignupTerms)
      .where(eq(schema.authorizedSignupTerms.offerId, f.offerId));
    expect(terms?.askedMessageId).toBeTruthy();
    expect(terms?.approved).toBeTruthy();
    const [offer] = await db.database
      .select({
        status: schema.authorizedSignupOffers.status,
        autoRegistration: schema.authorizedSignupOffers.autoRegistration,
      })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect(offer?.status).toBe('planned');
    expect(offer?.autoRegistration).not.toMatchObject({ phase: 'awaiting_field_decision' });
    expect(offer?.autoRegistration).not.toMatchObject({ phase: 'awaiting_field' });
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ status: 'handed_back' })
      .where(
        and(
          eq(schema.authorizedSignupOffers.status, 'planned'),
          ne(schema.authorizedSignupOffers.id, f.offerId),
        ),
      );
    const claimed = await claimDuePlan(db.database, { now: NOW, leadMs: 0, leaseMs: 60_000 });
    expect(claimed).toMatchObject({ offerId: f.offerId });
    const again = await claimDuePlan(db.database, { now: NOW, leadMs: 0, leaseMs: 60_000 });
    expect(again === null || again === 'contended' || again.offerId !== f.offerId).toBe(true);
  });

  it('counts a thrown field-decision hold as a sweep failure and keeps the rest of the sweep running', async () => {
    const throwing = await family({ registrationUrl: THROW_URL });
    const other = await family();
    await leaveFieldDecisionHold(throwing);
    await leaveFieldDecisionHold(other);
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ status: 'handed_back' })
      .where(
        and(
          eq(schema.authorizedSignupOffers.status, 'planned'),
          ne(schema.authorizedSignupOffers.id, throwing.offerId),
          ne(schema.authorizedSignupOffers.id, other.offerId),
        ),
      );
    const models = fakes();
    const transport = {
      send: async () => ({
        providerMessageId: 'msg-field',
        transport: 'imessage' as const,
        chatId: 'chat-1',
      }),
    };
    const fetchRegistrationPage = async (url: string) => {
      if (url === THROW_URL) throw new Error('page fetch failed');
      return { outcome: 'fetched' as const, body: Buffer.from(HTML) };
    };
    const sweep = (now: Date) =>
      runDueSignupPlans(
        db.database,
        { now },
        {
          runner: null,
          notifyParent: async () => 'sent',
          fetchRegistrationPage,
          fieldAskWrite: models.fieldAskWrite,
          transport,
        },
      );

    await expect(sweep(new Date(NOW.getTime() + 61_000))).resolves.toMatchObject({
      skipped: 'not_configured',
    });
    const [afterThrow] = await db.database
      .select({
        status: schema.authorizedSignupOffers.status,
        autoRegistration: schema.authorizedSignupOffers.autoRegistration,
      })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, throwing.offerId));
    expect(afterThrow?.status).toBe('planned');
    expect(afterThrow?.autoRegistration).toMatchObject({
      phase: 'awaiting_field_decision',
      fieldDecisionAttempts: 1,
    });
    const [afterOther] = await db.database
      .select({ autoRegistration: schema.authorizedSignupOffers.autoRegistration })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, other.offerId));
    expect(afterOther?.autoRegistration).toMatchObject({ phase: 'awaiting_field' });
    expect(models.asked).toContain('child_last_name');

    await sweep(new Date(NOW.getTime() + 71_000));
    const [duringBackoff] = await db.database
      .select({ autoRegistration: schema.authorizedSignupOffers.autoRegistration })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, throwing.offerId));
    expect(duringBackoff?.autoRegistration).toMatchObject({ fieldDecisionAttempts: 1 });

    await sweep(new Date(NOW.getTime() + 10 * 60_000));
    await sweep(new Date(NOW.getTime() + 20 * 60_000));
    const [handed] = await db.database
      .select({
        status: schema.authorizedSignupOffers.status,
        autoRegistration: schema.authorizedSignupOffers.autoRegistration,
      })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, throwing.offerId));
    expect(handed?.status).toBe('handed_back');
    expect(handed?.autoRegistration).not.toMatchObject({ phase: 'awaiting_field' });
  });

  it('keeps auto-registration state the plan already had when the hold is written', async () => {
    const f = await family();
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({
        autoRegistration: {
          phase: 'ready',
          parentSaidYes: false,
          accountLinkSent: false,
          pendingField: null,
          pendingPageField: null,
          asked: [],
          askedPageKeys: [],
          pageQueue: [],
          accountUsername: null,
          actions: [],
          hasStoredLogin: true,
          required: ['child_last_name'],
        },
      })
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    await leaveFieldDecisionHold(f);
    const [offer] = await db.database
      .select({ autoRegistration: schema.authorizedSignupOffers.autoRegistration })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect(offer?.autoRegistration).toMatchObject({
      phase: 'awaiting_field_decision',
      hasStoredLogin: true,
      required: ['child_last_name'],
    });
  });
});

async function leaveFieldDecisionHold(f: {
  familyId: string;
  parentUserId: string;
  offerId: string;
}): Promise<string> {
  const yesId = await inbound(f, 'yes');
  const approved = await approveSignupPlan(db.database, {
    offerId: f.offerId,
    familyId: f.familyId,
    parentUserId: f.parentUserId,
    messageId: yesId,
    choiceIds: ['205038-tue-1845'],
    maxPriceCents: 6210,
    opensAt: NOW,
    waiverAccepted: true,
    alreadyOpen: true,
    holdFieldDecision: true,
    now: NOW,
  });
  if (!approved.ok) throw new Error(approved.reason);
  return yesId;
}
