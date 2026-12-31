import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { sentSignupText } from '~/lib/signup/sent-text.fixture';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { AUTO_REGISTRATION_ENABLED_ENV } from './auto-registration/flag';
import {
  PROVIDER_ACCOUNT_CREATE_ENABLED_ENV,
  PROVIDER_CREDENTIALS_ENABLED_ENV,
} from './credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from './credentials/kms';
import { loadCredentialsForRun, saveProviderCredentials } from './credentials/store';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from './flag';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from './plan/flag';
import type { PlanReader, PlanReading } from './plan/reader';
import type { PlanReplyFacts, PlanReplyWriter } from './plan/writer';
import { runAuthorizedSignup } from './run';
import { askStamp, recordSignupOffer } from './store';

/**
 * Prod 2026-12-30 20:45 HST. A City of Toronto signup for item 219213 arrived
 * on ca.apm.activecommunities.com. The family already had a saved ActiveNet
 * sign-in on anc.ca.apm.activecommunities.com. The lookup missed it, Hale asked
 * for an email and a street address already on file, and a second sign-in row
 * was written for ca.apm without the saved password.
 */

const KEY = Buffer.alloc(32, 4).toString('base64');
const NOW = new Date('2026-12-31T06:45:00.000Z');
const CATALOG_HOST = 'ca.apm.activecommunities.com';
const ANC_HOST = 'anc.ca.apm.activecommunities.com';
const CATALOG_URL = 'https://ca.apm.activecommunities.com/toronto/activity/search/detail/219213';
const ANC_URL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/219213';
const ADA_DOB = '2018-04-12';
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

async function torontoFamily(options: { streetOnFile: boolean }) {
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 104, undefined, NOW);
  await db.database
    .update(schema.children)
    .set({ lastName: 'Lee', dateOfBirth: ADA_DOB, dobPrecision: 'exact' })
    .where(eq(schema.children.id, childId));
  if (options.streetOnFile) {
    await db.database
      .update(schema.families)
      .set({ streetAddress: '100 Queen Street West' })
      .where(eq(schema.families.id, seeded.familyId));
  }
  seq += 1;
  const phone = `+1416555${String(700 + seq).padStart(4, '0')}`;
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
    registrationUrl: CATALOG_URL,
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
    providerHost: ANC_HOST,
    username: 'toronto-parent',
    password: 'saved-pass',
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

async function credentialRows(familyId: string) {
  return db.database
    .select({
      id: schema.providerSignupCredentials.id,
      providerHost: schema.providerSignupCredentials.providerHost,
    })
    .from(schema.providerSignupCredentials)
    .where(eq(schema.providerSignupCredentials.familyId, familyId));
}

async function consentFieldSteps(familyId: string) {
  const rows = await db.database
    .select({ after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(eq(schema.auditLog.familyId, familyId));
  return rows
    .map((row) => row.after)
    .filter((after): after is { step?: unknown; fields?: unknown } => {
      return Boolean(
        after &&
          typeof after === 'object' &&
          (after as { step?: unknown }).step === 'consent_field',
      );
    });
}

describe('a ca.apm signup with an anc saved sign-in', () => {
  it('finds the anc sign-in and writes no second row', async () => {
    const f = await torontoFamily({ streetOnFile: true });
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
    expect(result.claimed).toBe(true);
    const rows = await credentialRows(f.familyId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.providerHost).toBe(ANC_HOST);
    expect(
      await loadCredentialsForRun(db.database, {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        providerHost: CATALOG_HOST,
        now: NOW,
      }),
    ).toEqual({
      username: 'toronto-parent',
      password: 'saved-pass',
      totp: null,
    });
    const [offer] = await db.database
      .select({
        providerHost: schema.authorizedSignupOffers.providerHost,
        registrationUrl: schema.authorizedSignupOffers.registrationUrl,
      })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect(offer?.providerHost).toBe(ANC_HOST);
    expect(offer?.registrationUrl === CATALOG_URL || offer?.registrationUrl === ANC_URL).toBe(true);
  });

  it('does not re-ask for an email or street already on file', async () => {
    const f = await torontoFamily({ streetOnFile: true });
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
    expect(models.asked).not.toContain('parent_email');
    expect(models.asked).not.toContain('street_address');
    expect(models.asked).toEqual([]);
    expect(result.outcome).toBe('plan_approved');
    const granted = await consentFieldSteps(f.familyId);
    for (const step of granted) {
      const fields = Array.isArray(step.fields) ? step.fields : [];
      expect(fields).not.toContain('parent_email');
      expect(fields).not.toContain('street_address');
    }
  });

  it('does not ask for a street the saved sign-in already covers', async () => {
    const f = await torontoFamily({ streetOnFile: false });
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
    expect(models.asked).not.toContain('parent_email');
    expect(models.asked).not.toContain('street_address');
    expect(models.asked).toEqual([]);
  });
});
