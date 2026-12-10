import { resolveTaskRoute } from '@hale/agent';
import { type Database, schema } from '@hale/db';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { linqApiKey, linqFromE164 } from '~/lib/channel/linq/config';
import { readCapturedSends } from '~/lib/channel/preview-capture-store';
import { previewCaptureRequested } from '~/lib/channel/preview-capture-transport';
import { familyIsAllSyntheticProbe } from '~/lib/channel/preview-reminder-trigger';
import { isSyntheticProbeNumber } from '~/lib/channels/phone';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { isPreviewDeploy } from '~/lib/preview/family-scope';
import { autoRegistrationEnabled } from '../auto-registration/flag';
import { providerCredentialsEnabled } from '../credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from '../credentials/kms';
import { authorizedSignupEnabled } from '../flag';
import { paymentHandoffEnabled } from '../payment-handoff/flag';
import { recordSignupOffer } from '../store';
import { registrationPreflightEnabled } from '../terms/flag';
import { registrationPlanRunEnabled } from './flag';
import { signupPlanDepsFromEnv } from './notice';
import { runDueSignupPlans } from './run';
import { approveSignupPlan } from './store';

/**
 * Preview-only door for the already-open login wall (the #1783 proof).
 *
 * VERCEL_ENV must be exactly `preview`. The only family it will seed or run is
 * the constant below, and that family's only number is one fictional +1 437-555
 * probe. Anywhere else the route is an empty 404. The sweep is
 * `runDueSignupPlans` with `onlyFamilyId`, so it does not claim, free, or text
 * any other family. The runner refuses to start a browser or a payment.
 *
 * This file is for a throwaway proof branch. It is not a product route.
 */

type Env = Readonly<Record<string, string | undefined>>;

/** Fixed dummy family. Not a real parent. */
export const PROOF_FAMILY_ID = 'f14e0897-0000-4000-8000-000000000781';
const PROOF_USER_ID = 'f14e0897-0000-4000-8000-000000000782';
const PROOF_CHILD_ID = 'f14e0897-0000-4000-8000-000000000783';
/** Fictional +1 437-555 probe. Never a real handset. */
export const PROOF_PHONE = '+14375550199';

const ALLOWED_PHONES = new Set([PROOF_PHONE]);
const REGISTRATION_URL =
  'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/207168';
const SESSION = {
  id: 'sat-0900',
  label: 'Preschool Swim Sat 9:00',
  startsAt: '2027-01-09T14:00:00.000Z',
  endsAt: '2027-01-09T14:45:00.000Z',
  full: false,
  priceCents: 9800,
};

function json(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status });
}

function plainNotFound(): Response {
  return new Response(null, { status: 404 });
}

function last4(phone: string): string {
  return phone.slice(-4);
}

/** Preview parent text stays on Gemini. A Claude or gateway route does not run. */
function voiceOnGemini(env: Env): boolean {
  try {
    return (
      resolveTaskRoute('parent_reply', env, 'runtime').provider === 'gemini' &&
      Boolean((env.GEMINI_API_KEY ?? '').trim())
    );
  } catch {
    return false;
  }
}

function proofGates(env: Env) {
  return {
    credentials: providerCredentialsEnabled(env),
    authorized: authorizedSignupEnabled(PROOF_FAMILY_ID, env),
    planRun: registrationPlanRunEnabled(PROOF_FAMILY_ID, env),
    handoff: paymentHandoffEnabled(PROOF_FAMILY_ID, env),
    autoRegistration: autoRegistrationEnabled(env),
    preflight: registrationPreflightEnabled(PROOF_FAMILY_ID, env),
    voiceOnGemini: voiceOnGemini(env),
    masterKeyPresent: Boolean((env[PROVIDER_CREDENTIALS_MASTER_KEY_ENV] ?? '').trim()),
    hedge: env.MODEL_HEDGE_ENABLED === 'true',
  };
}

/** Empty 404 off Preview, when capture is off, or beside a Linq door. */
export function previewNeedsLoginRefusal(env: Env = process.env): Response | null {
  if (!isPreviewDeploy(env)) return plainNotFound();
  if (!previewCaptureRequested(env)) return plainNotFound();
  if (linqApiKey() !== null || linqFromE164() !== null) return plainNotFound();
  if (!(env.PREVIEW_FAMILY_ALLOWLIST ?? '').toLowerCase().includes(PROOF_FAMILY_ID)) {
    return plainNotFound();
  }
  return null;
}

async function offerRows(database: Database) {
  const offers = schema.authorizedSignupOffers;
  const rows = await database
    .select({
      id: offers.id,
      status: offers.status,
      planAvailability: offers.planAvailability,
      planAvailabilityAt: offers.planAvailabilityAt,
      planAlreadyOpen: offers.planAlreadyOpen,
      planOpensAt: offers.planOpensAt,
      updatedAt: offers.updatedAt,
    })
    .from(offers)
    .where(eq(offers.familyId, PROOF_FAMILY_ID))
    .orderBy(desc(offers.updatedAt));
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    planAvailability: row.planAvailability,
    planAvailabilityAt: row.planAvailabilityAt?.toISOString() ?? null,
    planAlreadyOpen: row.planAlreadyOpen,
    planOpensAt: row.planOpensAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  }));
}

async function captured(database: Database) {
  const sends = await readCapturedSends(database, PROOF_PHONE);
  return sends.map((send) => ({
    body: send.body,
    capturedAt: send.capturedAt.toISOString(),
    toLast4: last4(PROOF_PHONE),
  }));
}

async function ensureDummyFamily(database: Database, now: Date): Promise<void> {
  const families = schema.families;
  const [existing] = await database
    .select({ id: families.id, displayName: families.displayName })
    .from(families)
    .where(eq(families.id, PROOF_FAMILY_ID))
    .limit(1);
  if (!existing) {
    await database.insert(families).values({
      id: PROOF_FAMILY_ID,
      displayName: 'Proof Family',
      provinceOrState: 'ON',
      postalCode: 'M5V',
    });
    await database.insert(schema.users).values({
      id: PROOF_USER_ID,
      email: 'proof-needs-login@example.test',
      name: 'Proof Parent',
    });
    await database.insert(schema.familyMembers).values({
      familyId: PROOF_FAMILY_ID,
      userId: PROOF_USER_ID,
      role: 'primary_parent',
    });
    await database.insert(schema.children).values({
      id: PROOF_CHILD_ID,
      familyId: PROOF_FAMILY_ID,
      name: 'Proof',
      dateOfBirth: '2022-06-15',
      dobPrecision: 'derived',
    });
  } else if (existing.displayName !== 'Proof Family') {
    throw new Error('proof family id is already a different family');
  }
  const channels = await database
    .select({ id: schema.parentChannels.id })
    .from(schema.parentChannels)
    .where(
      and(
        eq(schema.parentChannels.userId, PROOF_USER_ID),
        eq(schema.parentChannels.kind, 'sms'),
        sql`${schema.parentChannels.revokedAt} is null`,
      ),
    )
    .limit(1);
  if (channels.length === 0) {
    await database.insert(schema.parentChannels).values({
      userId: PROOF_USER_ID,
      familyId: PROOF_FAMILY_ID,
      kind: 'sms',
      phoneE164Encrypted: encryptString(PROOF_PHONE),
      phoneE164Hash: phoneBlindIndex(PROOF_PHONE),
      verifiedAt: now,
    });
  }
  if (!(await familyIsAllSyntheticProbe(database, PROOF_FAMILY_ID))) {
    throw new Error('proof family is not entirely a fictional number');
  }
}

async function ensureOpenPlan(database: Database, now: Date): Promise<string> {
  const offers = schema.authorizedSignupOffers;
  const [open] = await database
    .select({ id: offers.id, status: offers.status })
    .from(offers)
    .where(
      and(
        eq(offers.familyId, PROOF_FAMILY_ID),
        inArray(offers.status, ['pending', 'planned', 'submitting']),
      ),
    )
    .limit(1);
  if (open) return open.id;
  const recorded = await recordSignupOffer(database, {
    familyId: PROOF_FAMILY_ID,
    childId: PROOF_CHILD_ID,
    parentUserId: PROOF_USER_ID,
    activityKey: 'swim-preschool',
    activityLabel: 'Preschool Swim',
    registrationUrl: REGISTRATION_URL,
    sessions: [SESSION],
    approvedPriceCents: null,
    planOpensAt: new Date(now.getTime() - 60 * 60_000),
    planAlreadyOpen: true,
    now,
  });
  if (!recorded.ok) throw new Error(`offer not recorded: ${recorded.reason}`);
  const approved = await approveSignupPlan(database, {
    offerId: recorded.id,
    familyId: PROOF_FAMILY_ID,
    parentUserId: PROOF_USER_ID,
    messageId: 'proof-needs-login-781a',
    choiceIds: [SESSION.id],
    maxPriceCents: 10000,
    opensAt: new Date(now.getTime() - 60 * 60_000),
    waiverAccepted: true,
    alreadyOpen: true,
    now,
  });
  if (!approved.ok) throw new Error(`plan not approved: ${approved.reason}`);
  return recorded.id;
}

/** Hands the dummy plan back and deletes its ciphertext. Audit rows stay. */
async function sealProof(database: Database, now: Date) {
  const offers = schema.authorizedSignupOffers;
  const handed = await database
    .update(offers)
    .set({
      status: 'handed_back',
      planAvailability: null,
      planAvailabilityAt: null,
      planResume: null,
      planLeaseUntil: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(offers.familyId, PROOF_FAMILY_ID),
        inArray(offers.status, ['pending', 'planned', 'submitting']),
        sql`coalesce(${offers.planResume}->>'phase', '') <> 'paying'`,
        sql`(${offers.planResume}->>'runId') is null`,
      ),
    )
    .returning({ id: offers.id });
  const removed = await database
    .delete(schema.providerSignupCredentials)
    .where(eq(schema.providerSignupCredentials.familyId, PROOF_FAMILY_ID))
    .returning({ id: schema.providerSignupCredentials.id });
  return { handedBack: handed.length, credentialsRemoved: removed.length };
}

/**
 * POST { action: 'run' | 'rows' | 'seal', phone }.
 * `run` seeds the dummy family, runs the scoped sweep, and returns the offer
 * rows and the captured texts. `rows` reads them. `seal` takes the plan out of
 * the claim queue and deletes the saved ciphertext.
 */
export async function handlePreviewNeedsLogin(
  req: Request,
  deps: { database: Database; env?: Env },
): Promise<Response> {
  const env = deps.env ?? process.env;
  const shut = previewNeedsLoginRefusal(env);
  if (shut) return shut;

  let payload: { action?: unknown; phone?: unknown };
  try {
    payload = (await req.json()) as typeof payload;
  } catch {
    return json({ error: 'malformed' }, 400);
  }
  const phone = typeof payload.phone === 'string' ? payload.phone : '';
  if (!ALLOWED_PHONES.has(phone) || !isSyntheticProbeNumber(phone)) return plainNotFound();
  const action = payload.action;
  if (action !== 'run' && action !== 'rows' && action !== 'seal') {
    return json({ error: 'action' }, 400);
  }

  const now = new Date();
  try {
    if (action === 'rows') {
      return json({
        offers: await offerRows(deps.database),
        sends: await captured(deps.database),
      });
    }
    if (action === 'seal') {
      if (!(await familyIsAllSyntheticProbe(deps.database, PROOF_FAMILY_ID))) {
        return plainNotFound();
      }
      const sealed = await sealProof(deps.database, now);
      return json({ sealed, offers: await offerRows(deps.database) });
    }
    const gates = proofGates(env);
    if (!gates.voiceOnGemini) return json({ error: 'voice_not_gemini', gates }, 409);
    if (gates.autoRegistration) return json({ error: 'auto_registration_on', gates }, 409);
    await ensureDummyFamily(deps.database, now);
    const offerId = await ensureOpenPlan(deps.database, now);
    const wired = signupPlanDepsFromEnv(deps.database);
    const sweep = await runDueSignupPlans(
      deps.database,
      { now, onlyFamilyId: PROOF_FAMILY_ID },
      {
        ...wired,
        readSessionCost: null,
        runner: {
          run: async () => {
            throw new Error('proof_browser_refused');
          },
          release: async () => null,
          settlePayment: async () => {
            throw new Error('proof_payment_refused');
          },
        },
      },
    );
    const plans =
      sweep.skipped === null ? sweep.plans.filter((plan) => plan.offerId === offerId) : [];
    return json({
      offerId,
      sweep: sweep.skipped === null ? { plans } : { skipped: sweep.skipped },
      offers: await offerRows(deps.database),
      sends: await captured(deps.database),
      gates,
    });
  } catch (err) {
    if (await familyIsAllSyntheticProbe(deps.database, PROOF_FAMILY_ID).catch(() => false)) {
      await sealProof(deps.database, now).catch(() => undefined);
    }
    const message = err instanceof Error ? err.message : 'unknown';
    if (/key|token|secret|password|bearer/i.test(message)) {
      return json({ error: 'failed' }, 500);
    }
    return json({ error: 'failed', detail: message.slice(0, 180) }, 500);
  }
}
