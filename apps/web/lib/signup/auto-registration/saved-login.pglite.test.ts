import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { saveGeneratedSignupAccount } from '../auto-account';
import type { BrowserUsePlanInput, BrowserUsePlanResult } from '../browser-use/plan-engine';
import {
  PROVIDER_ACCOUNT_CREATE_ENABLED_ENV,
  PROVIDER_CREDENTIALS_ENABLED_ENV,
} from '../credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from '../credentials/kms';
import { loadCredentialsForRun, saveProviderCredentials } from '../credentials/store';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from '../plan/flag';
import { type PlanRunDeps, runDueSignupPlans } from '../plan/run';
import { approveSignupPlan } from '../plan/store';
import { recordSignupOffer } from '../store';
import { prepareAutoFill } from './fill';
import { AUTO_REGISTRATION_ENABLED_ENV } from './flag';

const KEY = Buffer.alloc(32, 4).toString('base64');
const NOW = new Date('2026-12-07T08:00:00.000Z');
const OPENS = new Date('2026-12-07T07:00:00.000Z');
const HOST = 'register.example-rec.test';
const URL = `https://${HOST}/Clients/BookMe4LandingPages/CoursesLandingPage`;
const HTML = '<form>Child name Date of birth</form>';
const CITY_USER = 'city-parent';
const CITY_PASS = 'city-pass';
const SESSIONS = [
  {
    id: 'sat-0900',
    label: 'Preschool Swim Sat 9:00',
    startsAt: '2027-01-09T14:00:00.000Z',
    endsAt: '2027-01-09T14:45:00.000Z',
    full: false,
    priceCents: 9800,
  },
];

const STOPPED: BrowserUsePlanResult = {
  outcome: 'needs_human',
  detail: 'no_saved_card',
  choiceIndex: 0,
  liveViewUrl: null,
  checkoutUrl: null,
  holdExpiresAt: null,
  cartTotalCents: 9800,
  confirmationNumber: null,
  opensAt: null,
  amountChargedCents: null,
  runId: 'run-saved-login',
  sessionId: 'bu-saved-login',
  costUsd: '0.0100',
  sessionCostUsd: '0.010000',
  browserId: 'browser-saved-login',
  charged: 'nothing',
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
  vi.stubEnv(AUTO_REGISTRATION_ENABLED_ENV, 'true');
  vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, 'true');
  vi.stubEnv(PROVIDER_ACCOUNT_CREATE_ENABLED_ENV, 'true');
  vi.stubEnv(PROVIDER_CREDENTIALS_MASTER_KEY_ENV, KEY);
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
  vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function readyFamily() {
  const family = await seedFamily(db.database);
  const childId = await seedChild(db.database, family.familyId, 'Ada', 36, undefined, NOW);
  const [child] = await db.database
    .select({ dateOfBirth: schema.children.dateOfBirth })
    .from(schema.children)
    .where(eq(schema.children.id, childId));
  await db.database
    .update(schema.children)
    .set({ lastName: 'Lovelace', dobPrecision: 'exact', dateOfBirth: child?.dateOfBirth })
    .where(eq(schema.children.id, childId));
  seq += 1;
  const phone = `+1416555${String(400 + seq).padStart(4, '0')}`;
  await db.database.insert(schema.parentChannels).values({
    userId: family.parentUserId,
    familyId: family.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(NOW.getTime() - 30 * 24 * 60 * 60_000),
  });
  return { ...family, childId };
}

async function saveCityLogin(family: { familyId: string; parentUserId: string }) {
  expect(
    (
      await saveProviderCredentials(db.database, {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        providerHost: HOST,
        username: CITY_USER,
        password: CITY_PASS,
        now: NOW,
      })
    ).ok,
  ).toBe(true);
}

async function storedLogin(family: { familyId: string; parentUserId: string }) {
  return loadCredentialsForRun(db.database, {
    familyId: family.familyId,
    providerHost: HOST,
    now: NOW,
    parentUserId: family.parentUserId,
  });
}

describe('a saved readable city login', () => {
  it('is treated as stored and is not overwritten by prepareAutoFill', async () => {
    const family = await readyFamily();
    await saveCityLogin(family);
    const prepared = await prepareAutoFill(db.database, {
      familyId: family.familyId,
      childId: family.childId,
      parentUserId: family.parentUserId,
      html: HTML,
      streetRequired: false,
      alreadyApproved: true,
      state: null,
      messageId: null,
      activityKey: 'swim-preschool',
      providerHost: HOST,
      now: NOW,
    });
    expect(prepared.action).toBe('go');
    if (prepared.action !== 'go') return;
    expect(prepared.creatingAccount).toBe(false);
    expect(prepared.state.hasStoredLogin).toBe(true);
    expect(prepared.state.phase).toBe('registering');
    expect(await storedLogin(family)).toEqual({
      username: CITY_USER,
      password: CITY_PASS,
      totp: null,
    });
  });

  it('is not overwritten when saveGeneratedSignupAccount is called over it', async () => {
    const family = await readyFamily();
    await saveCityLogin(family);
    expect(
      await saveGeneratedSignupAccount(db.database, {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        providerHost: HOST,
        username: 'generated-user',
        parentSaidYes: true,
        now: NOW,
      }),
    ).toEqual({ ok: true });
    expect(await storedLogin(family)).toEqual({
      username: CITY_USER,
      password: CITY_PASS,
      totp: null,
    });
  });

  it('signs the plan run in with the saved login and leaves the password', async () => {
    const family = await readyFamily();
    await saveCityLogin(family);
    const offer = await recordSignupOffer(db.database, {
      familyId: family.familyId,
      childId: family.childId,
      parentUserId: family.parentUserId,
      activityKey: 'swim-preschool',
      activityLabel: 'Preschool Swim',
      registrationUrl: URL,
      sessions: SESSIONS,
      approvedPriceCents: null,
      now: new Date(NOW.getTime() - 2 * 60 * 60_000),
    });
    if (!offer.ok) throw new Error(offer.reason);
    const approved = await approveSignupPlan(db.database, {
      offerId: offer.id,
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      messageId: `msg-saved-login-${seq}`,
      choiceIds: ['sat-0900'],
      maxPriceCents: 10000,
      opensAt: OPENS,
      waiverAccepted: true,
      now: new Date(NOW.getTime() - 90 * 60_000),
    });
    expect(approved).toEqual({ ok: true });

    const inputs: BrowserUsePlanInput[] = [];
    const runner = {
      run: vi.fn(async (input: BrowserUsePlanInput) => {
        inputs.push(input);
        return STOPPED;
      }),
      release: vi.fn(async () => null),
      settlePayment: vi.fn(async () => {
        throw new Error('no payment under way');
      }),
    };
    const transport = {
      send: vi.fn(async () => ({ providerMessageId: 'prov-saved-login' })),
    } as unknown as ChannelTransport;
    const deps: PlanRunDeps = {
      runner,
      notifyParent: async () => 'sent',
      fetchRegistrationPage: async () => ({
        outcome: 'fetched',
        body: Buffer.from(HTML),
      }),
      transport,
    };

    await runDueSignupPlans(db.database, { now: NOW }, deps);
    expect(runner.run).toHaveBeenCalled();
    expect(inputs[0]?.credentials).toEqual({
      username: CITY_USER,
      password: CITY_PASS,
      totp: null,
    });
    expect(inputs[0]?.accountCreate).toBe(false);
    expect(await storedLogin(family)).toEqual({
      username: CITY_USER,
      password: CITY_PASS,
      totp: null,
    });
  });
});
