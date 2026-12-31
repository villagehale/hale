import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { schema } from '@hale/db';
import { MAX_ENTITLEMENTS, PLUS_ENTITLEMENTS, entitlementsFor } from '@hale/types';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import type { BrowserUsePlanInput, BrowserUsePlanResult } from './browser-use/plan-engine';
import { storeProviderSession } from './browser-use/vault';
import { offerSignupFromFacts } from './offer-from-facts';
import type { PlanReading } from './plan/reader';
import { type PlanRunDeps, runDueSignupPlans } from './plan/run';
import type { PlanReplyFacts, PlanReplyWriter } from './plan/writer';
import { runAuthorizedSignup } from './run';
import { sentSignupText } from './sent-text.fixture';
import type { PreflightReader, SignupPreflightRead } from './terms/read-page';
import { termsAskStamp } from './terms/store';

/**
 * Prod 2026-12-31: a free-tier family was refused with refusal season_cap after
 * two attempts that never signed anyone up. One ended needs_login. The other
 * ended handed_back / payee_mismatch. Neither booked, and neither reached a
 * payment handoff.
 */

const PAGE = readFileSync(join(__dirname, '../channel/spots/fixtures/markham-course.html'), 'utf8');
const HOST = 'cityofmarkham.perfectmind.com';
const NOW = new Date('2026-03-01T12:00:00.000Z');
const YES: PlanReading = {
  verdict: 'approve',
  choiceIds: ['s-1'],
  maxPriceCents: 8488,
  waiverAccepted: false,
  named: null,
};
const READ: SignupPreflightRead = {
  refund_quote: null,
  prerequisite_quote: null,
  prerequisite: 'none_stated',
  age_band_quote: null,
  prices: [],
  tax_quote: null,
  tax: 'unknown',
  currency_quote: null,
  currency: null,
};
const SESSIONS = [
  {
    id: 's-1',
    label: 'Sat 9:30',
    startsAt: '2026-03-28T09:30:00',
    endsAt: '2026-03-28T10:30:00',
    full: false,
    priceCents: null,
  },
];

const BASE_RUN: BrowserUsePlanResult = {
  outcome: 'needs_human',
  detail: 'cart_mismatch',
  cartDifferences: ['price'],
  choiceIndex: 0,
  liveViewUrl: 'https://live.browser-use.com/s/fixture-live-view-token',
  checkoutUrl: null,
  holdExpiresAt: new Date('2026-03-01T12:30:00.000Z'),
  cartTotalCents: 8488,
  confirmationNumber: null,
  opensAt: null,
  amountChargedCents: null,
  runId: 'run-1',
  sessionId: 'bu-session-1',
  costUsd: '0.0500',
  sessionCostUsd: '0.090000',
  browserId: 'browser-1',
  charged: 'nothing',
};

const NEEDS_LOGIN: BrowserUsePlanResult = {
  ...BASE_RUN,
  outcome: 'needs_login',
  detail: 'no_provider_session',
  cartDifferences: undefined,
  liveViewUrl: null,
  holdExpiresAt: null,
  cartTotalCents: null,
  browserId: null,
};

const PAYEE_MISMATCH: BrowserUsePlanResult = {
  ...BASE_RUN,
  outcome: 'needs_human',
  detail: 'payee_mismatch',
  cartDifferences: undefined,
};

const PAYMENT_OFF: BrowserUsePlanResult = {
  ...BASE_RUN,
  outcome: 'needs_human',
  detail: 'payment_off',
  cartDifferences: undefined,
};

const COMPLETED: BrowserUsePlanResult = {
  ...BASE_RUN,
  outcome: 'completed',
  detail: 'none',
  cartDifferences: undefined,
  confirmationNumber: 'R-1001',
  amountChargedCents: 8488,
  charged: { cents: 8488 },
  liveViewUrl: null,
  holdExpiresAt: null,
  browserId: null,
};

function courseUrl(courseId: string) {
  return `https://${HOST}/Clients/BookMe4LandingPages/CoursesLandingPage?widgetId=15f6af07-39c5-473e-b053-96653f77a406&courseId=${courseId}`;
}

describe('season cap counts only a completed signup or a payment handoff', () => {
  let db: TestDb;
  let phoneSeq = 0;

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.close();
  });
  beforeEach(() => {
    vi.stubEnv('AUTHORIZED_SIGNUP_ENABLED', 'on');
    vi.stubEnv('REGISTRATION_PLAN_RUN_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
    vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
    vi.stubEnv('SIGNUP_HELP_SLOT_RELEASE_ENABLED', '');
    vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps Free and Plus at two sign-ups a season, and Max unlimited', () => {
    expect(PLUS_ENTITLEMENTS.signupHelpPerSeason).toBe(2);
    expect(entitlementsFor('free', true).signupHelpPerSeason).toBe(2);
    expect(entitlementsFor('plus', true).signupHelpPerSeason).toBe(2);
    expect(MAX_ENTITLEMENTS.signupHelpPerSeason).toBeNull();
    expect(entitlementsFor('family', true).signupHelpPerSeason).toBeNull();
  });

  async function household() {
    const seeded = await seedFamily(db.database);
    await db.database
      .update(schema.families)
      .set({ postalCode: 'L3R 1A1', planTier: 'free' })
      .where(eq(schema.families.id, seeded.familyId));
    await db.database
      .update(schema.users)
      .set({ timezone: 'America/Toronto' })
      .where(eq(schema.users.id, seeded.parentUserId));
    const childId = await seedChild(db.database, seeded.familyId, 'Ada', 62, undefined, NOW);
    phoneSeq += 1;
    const phone = `+1202555${String(6100 + phoneSeq).padStart(4, '0')}`;
    await db.database.insert(schema.parentChannels).values({
      userId: seeded.parentUserId,
      familyId: seeded.familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(phone),
      phoneE164Hash: phoneBlindIndex(phone),
      verifiedAt: new Date(NOW.getTime() - 30 * 24 * 60 * 60_000),
    });
    await saveLogin(seeded);
    return { ...seeded, childId };
  }

  async function saveLogin(f: { familyId: string; parentUserId: string }) {
    const stored = await storeProviderSession(db.database, {
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      providerHost: HOST,
      storageState: { cookies: [{ name: 'SID', value: 'c', domain: `.${HOST}` }] },
      capturedAt: new Date(NOW.getTime() - 60 * 60_000),
    });
    expect(stored.ok).toBe(true);
  }

  function writer() {
    const written: PlanReplyFacts[] = [];
    const planWriter: PlanReplyWriter = {
      write: vi.fn(async (facts: PlanReplyFacts) => {
        written.push(facts);
        return `model wrote ${facts.moment}`;
      }),
    };
    return { planWriter, written };
  }

  async function ask(
    f: Awaited<ReturnType<typeof household>>,
    courseId: string,
    planWriter: PlanReplyWriter,
  ) {
    const result = await offerSignupFromFacts(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        childId: f.childId,
        now: NOW,
        planOpensAt: null,
        activityLabel: `Get Ready ${courseId.slice(-3)}`,
        facts: {
          source: 'chat',
          evidence: 'sign Ada up',
          registrationUrl: courseUrl(courseId),
          sessions: SESSIONS,
          approvedPriceCents: null,
          language: null,
        },
      },
      {
        planWriter,
        terms: {
          fetchBody: async () => ({ outcome: 'fetched', body: Buffer.from(PAGE) }),
          preflightReader: { read: vi.fn(async () => READ) } satisfies PreflightReader,
        },
      },
    );
    if (!result.ok) throw new Error(result.reason);
    const keep = await termsAskStamp(db.database, {
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      offerIds: [result.offerId],
    })();
    const sent = await sentSignupText(db.database, f);
    await keep(sent);
    return result;
  }

  async function yes(f: Awaited<ReturnType<typeof household>>, planWriter: PlanReplyWriter) {
    const [row] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        status: 'delivered',
        body: 'yes',
        inGroup: false,
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    if (!row) throw new Error('no inbound row');
    return runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body: 'yes',
        inboundChannelMessageId: row.id,
        existingThread: true,
        now: NOW,
      },
      {
        planReader: { read: vi.fn(async () => YES) },
        planWriter,
        browserUseSignup: { run: vi.fn() } as never,
      },
    );
  }

  async function finish(result: BrowserUsePlanResult) {
    const deps: PlanRunDeps = {
      runner: {
        run: vi.fn(async (input: BrowserUsePlanInput) => {
          if (result.outcome === 'completed' && result.confirmationNumber) {
            await input.onConfirmed?.({
              browserId: null,
              confirmationNumber: result.confirmationNumber,
              amountChargedCents: 8488,
              choiceIndex: 0,
              waitUntil: input.waitUntil,
              getCdpUrl: async () => null,
            });
          }
          return result;
        }),
        release: vi.fn(async () => null),
        settlePayment: vi.fn(),
      },
      notifyParent: vi.fn(async () => 'sent' as const),
    };
    await runDueSignupPlans(db.database, { now: NOW }, deps);
  }

  async function attempt(
    f: Awaited<ReturnType<typeof household>>,
    courseId: string,
    ending: BrowserUsePlanResult,
  ) {
    await saveLogin(f);
    const asked = writer();
    const offered = await ask(f, courseId, asked.planWriter);
    const turnWriter = writer();
    const turn = await yes(f, turnWriter.planWriter);
    expect(turn.outcome).toBe('plan_approved');
    await finish(ending);
    if (ending.outcome === 'completed') {
      const [row] = await db.database
        .select({ status: schema.authorizedSignupOffers.status })
        .from(schema.authorizedSignupOffers)
        .where(eq(schema.authorizedSignupOffers.id, offered.offerId));
      expect(row?.status).toBe('completed');
    }
    return turnWriter;
  }

  async function attempted(familyId: string) {
    const [row] = await db.database
      .select({ attempted: schema.familySignupHelpSeasons.attempted })
      .from(schema.familySignupHelpSeasons)
      .where(eq(schema.familySignupHelpSeasons.familyId, familyId));
    return row?.attempted ?? 0;
  }

  it('lets the next yes proceed after two failed attempts, with no season-cap refusal', async () => {
    const f = await household();
    await attempt(f, '4241ad2f-9b67-464f-9f19-ad5f46d4a901', NEEDS_LOGIN);
    await attempt(f, '4241ad2f-9b67-464f-9f19-ad5f46d4a902', PAYEE_MISMATCH);
    expect(await attempted(f.familyId)).toBe(0);

    const asked = writer();
    const offer = await ask(f, '4241ad2f-9b67-464f-9f19-ad5f46d4a903', asked.planWriter);
    expect(offer.ok).toBe(true);

    const turnWriter = writer();
    const turn = await yes(f, turnWriter.planWriter);
    expect(turn.outcome).toBe('plan_approved');
    expect(turnWriter.planWriter.write).toHaveBeenCalled();
    expect(turnWriter.written.at(-1)?.refusal).not.toBe('season_cap');
    expect(turnWriter.written.some((facts) => facts.refusal === 'season_cap')).toBe(false);
    expect(asked.written.some((facts) => facts.refusal === 'season_cap')).toBe(false);
    expect(JSON.stringify([...asked.written, ...turnWriter.written])).not.toContain(
      "I've used this season's sign-ups",
    );
    await finish(NEEDS_LOGIN);
  });

  it('refuses the yes after two payment handoffs, and the model still writes the text', async () => {
    const f = await household();
    await attempt(f, '4241ad2f-9b67-464f-9f19-ad5f46d4a921', PAYMENT_OFF);
    await attempt(f, '4241ad2f-9b67-464f-9f19-ad5f46d4a922', PAYMENT_OFF);
    expect(await attempted(f.familyId)).toBe(2);

    const asked = writer();
    await ask(f, '4241ad2f-9b67-464f-9f19-ad5f46d4a923', asked.planWriter);
    const turnWriter = writer();
    const turn = await yes(f, turnWriter.planWriter);
    expect(turn.outcome).toBe('plan_refused');
    expect(turnWriter.written.at(-1)).toMatchObject({
      moment: 'refused',
      refusal: 'season_cap',
    });
    expect(turnWriter.planWriter.write).toHaveBeenCalled();
    expect(turn.reply).toContain('model wrote refused');
  });

  it('refuses the yes after two completed signups, and the model still writes the text', async () => {
    const f = await household();
    await attempt(f, '4241ad2f-9b67-464f-9f19-ad5f46d4a911', COMPLETED);
    await attempt(f, '4241ad2f-9b67-464f-9f19-ad5f46d4a912', COMPLETED);
    expect(await attempted(f.familyId)).toBe(2);

    const asked = writer();
    await ask(f, '4241ad2f-9b67-464f-9f19-ad5f46d4a913', asked.planWriter);
    const turnWriter = writer();
    const turn = await yes(f, turnWriter.planWriter);
    expect(turn.outcome).toBe('plan_refused');
    expect(turnWriter.written.at(-1)).toMatchObject({
      moment: 'refused',
      refusal: 'season_cap',
    });
    expect(turnWriter.planWriter.write).toHaveBeenCalled();
    expect(turn.reply).toContain('model wrote refused');
    expect(turn.reply).not.toMatch(/I've used this season's sign-ups/);
  });
});
