import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import type { BrowserUsePlanInput, BrowserUsePlanResult } from '../browser-use/plan-engine';
import {
  PROVIDER_ACCOUNT_CREATE_ENABLED_ENV,
  PROVIDER_CREDENTIALS_ENABLED_ENV,
} from '../credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from '../credentials/kms';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from '../plan/flag';
import { type PlanRunDeps, runDueSignupPlans } from '../plan/run';
import { approveSignupPlan } from '../plan/store';
import { recordSignupOffer } from '../store';
import { AUTO_REGISTRATION_ENABLED_ENV } from './flag';
import { freshAutoRun } from './flow';
import { rememberFamilyField } from './memory-store';
import type { writeFieldAsk } from './parent-ask';
import { savePersistedAuto } from './persist';

const KEY = Buffer.alloc(32, 4).toString('base64');
const NOW = new Date('2026-12-07T08:00:00.000Z');
const OPENS = new Date('2026-12-07T07:00:00.000Z');
const HOST = 'register.example-rec.test';
const URL = `https://${HOST}/Clients/BookMe4LandingPages/CoursesLandingPage`;
const HTML = '<form>Child name Date of birth</form>';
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
  runId: 'run-parked',
  sessionId: 'bu-parked',
  costUsd: '0.0100',
  sessionCostUsd: '0.010000',
  browserId: 'browser-parked',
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

async function parkedOnDob() {
  const family = await seedFamily(db.database);
  seq += 1;
  const phone = `+1416555${String(300 + seq).padStart(4, '0')}`;
  await db.database.insert(schema.parentChannels).values({
    userId: family.parentUserId,
    familyId: family.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(NOW.getTime() - 30 * 24 * 60 * 60_000),
  });
  const childId = await seedChild(db.database, family.familyId, 'Ada', 36, undefined, NOW);
  const [child] = await db.database
    .select({ dateOfBirth: schema.children.dateOfBirth })
    .from(schema.children)
    .where(eq(schema.children.id, childId));
  await db.database
    .update(schema.children)
    .set({
      lastName: 'Lovelace',
      dobPrecision: 'derived',
      dateOfBirth: child?.dateOfBirth,
    })
    .where(eq(schema.children.id, childId));
  const offer = await recordSignupOffer(db.database, {
    familyId: family.familyId,
    childId,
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
    messageId: `msg-parked-${seq}`,
    choiceIds: ['sat-0900'],
    maxPriceCents: 10000,
    opensAt: OPENS,
    waiverAccepted: true,
    now: new Date(NOW.getTime() - 90 * 60_000),
  });
  expect(approved).toEqual({ ok: true });
  await savePersistedAuto(db.database, {
    offerId: offer.id,
    familyId: family.familyId,
    parentUserId: family.parentUserId,
    state: {
      ...freshAutoRun(),
      phase: 'awaiting_field',
      parentSaidYes: true,
      pendingField: 'child_dob',
      asked: ['child_last_name', 'child_dob'],
      actions: ['yes', 'field_answer'],
    },
    required: ['child_first_name', 'child_last_name', 'child_dob', 'parent_name', 'parent_email'],
    now: NOW,
    releaseClaim: true,
  });
  return { ...family, childId, offerId: offer.id, dateOfBirth: child?.dateOfBirth ?? null };
}

async function stored(offerId: string) {
  const [row] = await db.database
    .select({
      status: schema.authorizedSignupOffers.status,
      autoRegistration: schema.authorizedSignupOffers.autoRegistration,
    })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, offerId));
  const auto = row?.autoRegistration as { phase?: string; pendingField?: string | null } | null;
  return { status: row?.status, phase: auto?.phase, pendingField: auto?.pendingField ?? null };
}

async function grantedSlots(familyId: string) {
  const [row] = await db.database
    .select({ fieldsAllowed: schema.authorizedSignupConsents.fieldsAllowed })
    .from(schema.authorizedSignupConsents)
    .where(eq(schema.authorizedSignupConsents.familyId, familyId));
  return row?.fieldsAllowed ?? [];
}

function sweepDeps() {
  const inputs: BrowserUsePlanInput[] = [];
  const asked: string[] = [];
  const sent: string[] = [];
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
    send: vi.fn(async (input: { body: string }) => {
      sent.push(input.body);
      return { providerMessageId: `prov-${sent.length}` };
    }),
  } as unknown as ChannelTransport;
  const fieldAskWrite: typeof writeFieldAsk = async (_client, facts) => {
    asked.push(facts.field);
    return 'field-ask';
  };
  const deps: PlanRunDeps = {
    runner,
    notifyParent: async () => 'sent',
    fetchRegistrationPage: async () => ({
      outcome: 'fetched',
      body: Buffer.from(HTML),
    }),
    fieldAskWrite,
    transport,
  };
  return { inputs, asked, sent, runner, deps };
}

describe('a registration parked on a field', () => {
  it('stays parked while the date of birth is only derived', async () => {
    const family = await parkedOnDob();
    const swept = sweepDeps();
    const result = await runDueSignupPlans(db.database, { now: NOW }, swept.deps);
    expect(result.plans.find((plan) => plan.offerId === family.offerId)).toBeUndefined();
    expect(await stored(family.offerId)).toMatchObject({
      status: 'planned',
      phase: 'awaiting_field',
      pendingField: 'child_dob',
    });
    expect(swept.runner.run).not.toHaveBeenCalled();
    expect(swept.asked).toEqual([]);
    expect(swept.sent).toEqual([]);
  });

  it('continues once the pending date of birth is stored and confirmed', async () => {
    const family = await parkedOnDob();
    if (!family.dateOfBirth) throw new Error('seeded child has no date of birth');
    await db.database
      .update(schema.children)
      .set({ dobPrecision: 'exact', dateOfBirth: family.dateOfBirth })
      .where(eq(schema.children.id, family.childId));
    const swept = sweepDeps();
    const result = await runDueSignupPlans(db.database, { now: NOW }, swept.deps);
    expect(swept.asked).toEqual([]);
    expect(swept.runner.run).toHaveBeenCalled();
    expect(swept.inputs[0]?.paymentEnabled).toBe(false);
    expect(await stored(family.offerId)).toMatchObject({ pendingField: null });
    expect((await stored(family.offerId)).phase).not.toBe('awaiting_field');
    expect(result.plans.find((plan) => plan.offerId === family.offerId)?.outcome).not.toBe(
      'awaiting_parent',
    );
  });

  it('leaves stored allergy and postal code off the grant on resume and does not hand back consent_wider', async () => {
    const family = await parkedOnDob();
    if (!family.dateOfBirth) throw new Error('seeded child has no date of birth');
    await savePersistedAuto(db.database, {
      offerId: family.offerId,
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      state: {
        ...freshAutoRun(),
        phase: 'awaiting_field',
        parentSaidYes: true,
        pendingField: 'child_dob',
        asked: ['child_last_name', 'child_dob'],
        actions: ['yes', 'field_answer'],
      },
      required: [
        'child_first_name',
        'child_last_name',
        'child_dob',
        'parent_name',
        'parent_email',
        'street_address',
        'parent_phone',
        'emergency_contact',
        'medical_notes',
        'waiver',
      ],
      now: NOW,
      releaseClaim: true,
    });
    const remembered = {
      familyId: family.familyId,
      childId: family.childId,
      parentUserId: family.parentUserId,
      now: NOW,
    };
    await rememberFamilyField(db.database, {
      ...remembered,
      update: { field: 'allergy_notes', value: '' },
    });
    await rememberFamilyField(db.database, {
      ...remembered,
      update: {
        field: 'emergency_contact',
        value: { name: 'Sam', phone: '+14165550199', relationship: 'aunt' },
      },
    });
    await db.database
      .update(schema.families)
      .set({ postalCode: 'M5V2T6' })
      .where(eq(schema.families.id, family.familyId));
    await db.database
      .update(schema.children)
      .set({ dobPrecision: 'exact', dateOfBirth: family.dateOfBirth })
      .where(eq(schema.children.id, family.childId));
    const before = await grantedSlots(family.familyId);
    expect(before).not.toContain('allergy_notes');
    expect(before).not.toContain('postal_code');
    expect(before).not.toContain('emergency_contact');
    const swept = sweepDeps();
    const result = await runDueSignupPlans(db.database, { now: NOW }, swept.deps);
    const grant = await grantedSlots(family.familyId);
    expect(grant).not.toContain('allergy_notes');
    expect(grant).not.toContain('postal_code');
    expect(grant).not.toContain('medical_notes');
    expect(swept.asked).toEqual([]);
    expect(swept.runner.run).toHaveBeenCalled();
    expect(swept.inputs[0]?.paymentEnabled).toBe(false);
    expect(swept.inputs[0]?.fieldsAllowed).not.toContain('allergy_notes');
    expect(swept.inputs[0]?.fieldsAllowed).not.toContain('postal_code');
    const finished = result.plans.find((plan) => plan.offerId === family.offerId);
    expect(finished && 'detail' in finished ? finished.detail : null).not.toBe('consent_wider');
  });
});
