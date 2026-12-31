import { schema } from '@hale/db';
import { asc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { AUTO_REGISTRATION_ENABLED_ENV } from '~/lib/signup/auto-registration/flag';
import {
  PROVIDER_ACCOUNT_CREATE_ENABLED_ENV,
  PROVIDER_CREDENTIALS_ENABLED_ENV,
} from '~/lib/signup/credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from '~/lib/signup/credentials/kms';
import { saveProviderCredentials } from '~/lib/signup/credentials/store';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from '~/lib/signup/flag';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from '~/lib/signup/plan/flag';
import type { PlanReader, PlanReading } from '~/lib/signup/plan/reader';
import type { PlanReplyFacts, PlanReplyWriter } from '~/lib/signup/plan/writer';
import { runAuthorizedSignup } from '~/lib/signup/run';
import { sentSignupText } from '~/lib/signup/sent-text.fixture';
import { askStamp, recordSignupOffer } from '~/lib/signup/store';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import {
  gateParentText,
  withApprovedSignupStartSend,
  withFamilyParentTextTurn,
} from './parent-text-send-gate';
import { loadSignupSendState } from './signup-send-state';

/**
 * Prod 2026-12-30 20:47 HST. After the parent said yes and answered the two
 * fields, Hale texted that it had not started a signup. The approved reply
 * went out at 20:47:49 with the offer still `planned` and phase `ready`.
 * `plan_started` was written at 20:48:18. The send gate treated that window
 * as no signup underway and replaced the starting text.
 */

const KEY = Buffer.alloc(32, 4).toString('base64');
const NOW = new Date('2026-12-31T06:47:00.000Z');
const URL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/219213';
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
<footer>City of Toronto, 100 Queen Street West.</footer>
</body></html>`;
const SESSIONS = [
  {
    id: '219213-wed-1600',
    label: 'Young Artist',
    startsAt: '2027-01-06T21:00:00.000Z',
    endsAt: '2027-01-06T22:00:00.000Z',
    full: false,
    priceCents: 6210,
  },
];
const APPROVE: PlanReading = {
  verdict: 'approve',
  choiceIds: ['219213-wed-1600'],
  maxPriceCents: 6210,
  waiverAccepted: true,
  named: null,
};
const STARTING = "I'm signing Ada up now.";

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
  const planReader: PlanReader = { read: vi.fn(async () => APPROVE) };
  const planWriter: PlanReplyWriter = {
    write: vi.fn(async (facts: PlanReplyFacts) => {
      written.push(facts);
      return facts.moment === 'approved' ? STARTING : `reply for ${facts.moment}`;
    }),
  };
  return {
    written,
    planReader,
    planWriter,
    fetchRegistrationPage: async () => ({ outcome: 'fetched' as const, body: Buffer.from(HTML) }),
    fieldAskWrite: async (_client: unknown, facts: { field: string }) => `ask for ${facts.field}`,
  };
}

async function family() {
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 104, undefined, NOW);
  await db.database
    .update(schema.children)
    .set({ dobPrecision: 'exact' })
    .where(eq(schema.children.id, childId));
  seq += 1;
  const phone = `+1416555${String(800 + seq).padStart(4, '0')}`;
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
    activityKey: 'young-artist',
    activityLabel: 'Young Artist',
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
    username: 'toronto-parent',
    password: 'saved-pass',
    now: NOW,
  });
  return { ...seeded, childId, offerId: offer.id };
}

async function inbound(f: { familyId: string; parentUserId: string }, body: string, at: Date) {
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
      sentAt: at,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('no inbound');
  return row.id;
}

async function auditSteps(familyId: string) {
  const rows = await db.database
    .select({ after: schema.auditLog.after, occurredAt: schema.auditLog.occurredAt })
    .from(schema.auditLog)
    .where(eq(schema.auditLog.familyId, familyId))
    .orderBy(asc(schema.auditLog.occurredAt));
  return rows
    .map((row) => {
      const after =
        row.after && typeof row.after === 'object' ? (row.after as Record<string, unknown>) : {};
      return {
        step: typeof after.step === 'string' ? after.step : '',
        moment: typeof after.moment === 'string' ? after.moment : null,
        phase: typeof after.phase === 'string' ? after.phase : null,
      };
    })
    .filter((row) => row.step);
}

describe('approved signup reply before plan_started', () => {
  it('does not deny a start Hale is about to make', async () => {
    const f = await family();
    const models = fakes();
    await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'yes',
        inboundChannelMessageId: await inbound(f, 'yes', NOW),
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
        body: 'Lee',
        inboundChannelMessageId: await inbound(f, 'Lee', new Date(NOW.getTime() + 1000)),
        existingThread: true,
        now: new Date(NOW.getTime() + 1000),
      },
      {
        ...models,
        fieldAnswerRead: async () => ({ field: 'child_last_name' as const, value: 'Lee' }),
      },
    );
    expect(answered.reply).toBe(STARTING);
    expect(answered.outcome).toBe('plan_approved');
    expect(answered.offerId).toBe(f.offerId);
    expect(models.written.find((row) => row.moment === 'approved')?.runsNow).toBe(true);

    const steps = await auditSteps(f.familyId);
    const names = steps.map((row) =>
      row.step === 'plan_reply' && row.moment
        ? `plan_reply:${row.moment}`
        : row.step === 'auto_registration_actions' && row.phase
          ? `auto_registration_actions:${row.phase}`
          : row.step,
    );
    expect(names).toContain('consent_field');
    expect(names).toContain('plan_reply:approved');
    expect(names).toContain('auto_registration_actions:ready');
    expect(names.indexOf('consent_field')).toBeLessThan(names.indexOf('plan_reply:approved'));
    expect(names.indexOf('plan_reply:approved')).toBeLessThan(
      names.indexOf('auto_registration_actions:ready'),
    );
    expect(names).not.toContain('plan_started');

    const [offer] = await db.database
      .select({
        status: schema.authorizedSignupOffers.status,
        autoRegistration: schema.authorizedSignupOffers.autoRegistration,
      })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect(offer?.status).toBe('planned');
    expect(offer?.autoRegistration).toMatchObject({ phase: 'ready' });

    const state = await loadSignupSendState(db.database, f.familyId, NOW);
    expect(state.started).toBe(false);
    expect(state.aboutToStartOfferIds).toEqual([f.offerId]);

    const unmarked = await withFamilyParentTextTurn(db.database, f.familyId, () =>
      gateParentText(STARTING),
    );
    expect(unmarked).not.toBe(STARTING);
    expect(unmarked).toContain('No signup has started');

    const gated = await withFamilyParentTextTurn(db.database, f.familyId, () =>
      withApprovedSignupStartSend(f.offerId, () => gateParentText(STARTING)),
    );
    expect(gated).toBe(STARTING);
  });

  it('still corrects a start claim when registration is not open yet', async () => {
    const f = await family();
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({
        status: 'planned',
        planAlreadyOpen: false,
        planOpensAt: new Date(NOW.getTime() + 24 * 60 * 60_000),
        autoRegistration: { phase: 'ready' },
      })
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    const gated = await withFamilyParentTextTurn(db.database, f.familyId, () =>
      withApprovedSignupStartSend(f.offerId, () => gateParentText(STARTING)),
    );
    expect(gated).not.toBe(STARTING);
    expect(gated).toContain('No signup has started');
  });

  it('still corrects a start claim while a field answer is outstanding', async () => {
    const f = await family();
    const models = fakes();
    await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'yes',
        inboundChannelMessageId: await inbound(f, 'yes', NOW),
        existingThread: true,
        now: NOW,
      },
      models,
    );
    const [offer] = await db.database
      .select({
        status: schema.authorizedSignupOffers.status,
        autoRegistration: schema.authorizedSignupOffers.autoRegistration,
      })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect(offer?.status).toBe('planned');
    expect(offer?.autoRegistration).toMatchObject({ phase: 'awaiting_field' });
    const gated = await withFamilyParentTextTurn(db.database, f.familyId, () =>
      withApprovedSignupStartSend(f.offerId, () => gateParentText(STARTING)),
    );
    expect(gated).not.toBe(STARTING);
    expect(gated).toContain('No signup has started');
  });
});
