import { type Database, type SignupTermsShown, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { seedChild, seedFamily } from '~/lib/testing/pglite';
import type { ActiveNetFetch } from '../../activenet-detail';
import type { BrowserUseEngineDeps } from '../../browser-use/engine';
import { PAYMENT_SKILL } from '../../browser-use/engine';
import {
  CHECKOUT_REVIEW_SKILL,
  SAVED_CARD_PAYMENT_SKILL,
  releasePlanRun,
  runBrowserUsePlanSignup,
  settleBrowserUsePlanPayment,
} from '../../browser-use/plan-engine';
import { storeProviderSession } from '../../browser-use/vault';
import { offerSignupFromFacts } from '../../offer-from-facts';
import {
  PLAN_NOTICE_TEMPLATE,
  PLAN_PREP_TEMPLATE,
  createPlanNotifier,
  createPlanPrepDeliver,
} from '../../plan/notice';
import type { PlanPrepWriter } from '../../plan/prep';
import { type PlanRunDeps, type PlanSweepResult, runDueSignupPlans } from '../../plan/run';
import type { PlanReplyFacts, PlanReplyWriter } from '../../plan/writer';
import { runAuthorizedSignup } from '../../run';
import { sentSignupText } from '../../sent-text.fixture';
import { finishTakeover } from '../../takeover/store';
import type { SignupPreflightRead } from '../../terms/read-page';
import { termsAskStamp } from '../../terms/store';
import { ActiveNetBrowser } from './browser';
import {
  AGE_QUOTE,
  type ActiveNetFixture,
  TAX_QUOTE,
  priceQuote,
  registrationUrl,
} from './fixtures';
import {
  ActiveNetPortal,
  type ActiveNetPortalOptions,
  CHILD_FIRST,
  activityPageHtml,
} from './portal';

/**
 * VIL-877a · one family, one ActiveNet fixture, the real plan lane.
 * Writers return an opaque token. The run's facts are kept so a test can see
 * the ending the model was asked to write, never the token's words.
 * The page reader does not mark a child in band or a prerequisite as absent,
 * so the fixture records those on the shown terms before the yes. The price,
 * tax and currency quotes are on the activity page and come back from the reader.
 */
const OPAQUE = 'noted';

export const PLAN_NOTICE = PLAN_NOTICE_TEMPLATE;
export const TAKEOVER_NOTICE = `${PLAN_PREP_TEMPLATE}:takeover`;

export interface ActiveNetClock {
  date(): Date;
  set(now: Date): void;
  sleep(ms: number): Promise<void>;
}

export interface QueuedMessage {
  id: string;
  direction: string;
  status: string;
  templateKey: string | null;
  dedupeKey: string | null;
}

export interface ActiveNetOpen extends ActiveNetPortalOptions {
  now: Date;
  /** The run-finished writer returns nothing, so the sweep pages #ops. */
  unwritten?: boolean;
}

export class ActiveNetJourney {
  readonly offerMessageId: string;
  readonly yesMessageId: string;

  private constructor(
    readonly database: Database,
    readonly portal: ActiveNetPortal,
    readonly browser: ActiveNetBrowser,
    readonly clock: ActiveNetClock,
    readonly transport: FakeTransport,
    readonly familyId: string,
    readonly parentUserId: string,
    readonly offerId: string,
    readonly notices: PlanReplyFacts[],
    messages: { offerMessageId: string; yesMessageId: string },
    private readonly deps: PlanRunDeps,
  ) {
    this.offerMessageId = messages.offerMessageId;
    this.yesMessageId = messages.yesMessageId;
  }

  static async open(database: Database, input: ActiveNetOpen): Promise<ActiveNetJourney> {
    const portal = new ActiveNetPortal(input);
    await portal.start();
    try {
      return await ActiveNetJourney.seed(database, portal, input);
    } catch (err) {
      await portal.close();
      throw err;
    }
  }

  async close(): Promise<void> {
    await this.portal.close();
  }

  async sweep(at?: Date): Promise<PlanSweepResult> {
    const now = at ?? this.clock.date();
    this.clock.set(now);
    return runDueSignupPlans(this.database, { now }, this.deps);
  }

  async finishStep(): Promise<void> {
    await this.portal.completeCurrent();
    const finished = await finishTakeover(this.database, {
      code: this.takeoverCode(),
      now: this.clock.date(),
    });
    if (!finished.ok) throw new Error(`takeover finish: ${finished.reason}`);
  }

  takeoverCode(): string {
    for (const body of [...this.transport.bodies()].reverse()) {
      let url: URL;
      try {
        url = new URL(body.trim());
      } catch {
        continue;
      }
      const parts = url.pathname.split('/').filter((part) => part.length > 0);
      const code = parts.at(-1);
      if (parts[0] === 'l' && code) return decodeURIComponent(code);
    }
    throw new Error('no takeover link was queued');
  }

  async templateKeys(): Promise<(string | null)[]> {
    return (await this.messages())
      .filter((row) => row.direction === 'out' && row.status === 'queued')
      .map((row) => row.templateKey);
  }

  async messages(): Promise<QueuedMessage[]> {
    return this.database
      .select({
        id: schema.channelMessages.id,
        direction: schema.channelMessages.direction,
        status: schema.channelMessages.status,
        templateKey: schema.channelMessages.templateKey,
        dedupeKey: schema.channelMessages.dedupeKey,
      })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, this.familyId));
  }

  async audits(): Promise<Record<string, unknown>[]> {
    const rows = await this.database
      .select({
        actionTaken: schema.auditLog.actionTaken,
        after: schema.auditLog.after,
      })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, this.familyId));
    return rows
      .filter((row) => row.actionTaken === 'authorized_signup_step')
      .map((row) => (row.after ?? {}) as Record<string, unknown>);
  }

  async offerState(): Promise<{ status: string; charged: unknown; confirmed: unknown }> {
    const [offer] = await this.database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, this.offerId))
      .limit(1);
    const finished = (await this.audits()).find((row) => row.step === 'plan_finished');
    return {
      status: offer?.status ?? 'missing',
      charged: finished?.charged ?? null,
      confirmed: finished?.confirmed ?? null,
    };
  }

  paidSkills(): string[] {
    return this.browser.tasks.filter(
      (task) =>
        task.includes(SAVED_CARD_PAYMENT_SKILL) ||
        task.includes(CHECKOUT_REVIEW_SKILL) ||
        task.includes(PAYMENT_SKILL),
    );
  }

  runNotices(): PlanReplyFacts[] {
    return this.notices.filter((facts) => facts.moment === 'run_finished');
  }

  private static async seed(
    database: Database,
    portal: ActiveNetPortal,
    input: ActiveNetOpen,
  ): Promise<ActiveNetJourney> {
    const now = input.now;
    const clock = newClock(now);
    const fixture = input.fixture;
    const family = await seedFamily(database);
    await database
      .update(schema.families)
      .set({ postalCode: fixture.postalCode })
      .where(eq(schema.families.id, family.familyId));
    await database
      .update(schema.users)
      .set({ timezone: fixture.timeZone })
      .where(eq(schema.users.id, family.parentUserId));
    const childId = await seedChild(database, family.familyId, CHILD_FIRST, 36, undefined, now);
    await enrolParent(database, family.familyId, family.parentUserId, now);
    const stored = await storeProviderSession(database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      providerHost: fixture.host,
      storageState: {
        cookies: [{ name: 'sid', value: 'activenet', domain: fixture.host }],
        origins: [],
      },
      capturedAt: now,
    });
    if (!stored.ok) throw new Error(`provider session: ${stored.reason}`);

    const url = registrationUrl(fixture);
    const activity = fixture.activity;
    const sessionId = `act-${activity.number}`;
    await inbound(database, family, url, now);
    const browser = new ActiveNetBrowser(portal);
    const transport = new FakeTransport();
    const notices: PlanReplyFacts[] = [];
    const planWriter: PlanReplyWriter = {
      write: async (facts) => {
        notices.push(facts);
        if (input.unwritten && facts.moment === 'run_finished') return null;
        return OPAQUE;
      },
    };
    const prepWriter: PlanPrepWriter = {
      write: async () => ({ bubbles: [OPAQUE], card: { title: fixture.host, description: null } }),
    };
    const page = activityPageHtml(fixture);
    const offered = await offerSignupFromFacts(
      database,
      {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        childId,
        now,
        planOpensAt: now,
        activityLabel: activity.name,
        facts: {
          source: 'chat',
          evidence: url,
          registrationUrl: url,
          sessions: [
            {
              id: sessionId,
              label: activity.name,
              startsAt: activity.startsAt,
              endsAt: activity.endsAt,
              full: false,
              priceCents: null,
            },
          ],
          approvedPriceCents: null,
          childFirstName: CHILD_FIRST,
          language: null,
        },
      },
      {
        planWriter,
        terms: {
          fetchBody: async (target) => {
            if (!sameActivity(target, fixture)) {
              return { outcome: 'refused', reason: 'non_public_host' };
            }
            return { outcome: 'fetched', body: Buffer.from(page) };
          },
          activeNetFetch: fixtureRest(fixture),
          preflightReader: { read: async () => preflight(fixture) },
        },
      },
    );
    if (!offered.ok) throw new Error(`offer: ${offered.reason}`);
    await showBoundTerms(database, offered.offerId, fixture);
    const offerMessageId = await sentSignupText(database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      sentAt: now,
    });
    const keepOffer = await termsAskStamp(database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      offerIds: [offered.offerId],
    })();
    await keepOffer(offerMessageId);

    const inboundYesId = await inbound(database, family, url, now);
    const yes = await runAuthorizedSignup(
      database,
      {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        body: url,
        inboundChannelMessageId: inboundYesId,
        existingThread: true,
        now,
        openQuestions: [],
      },
      {
        planReader: {
          read: async () => ({
            verdict: 'approve',
            choiceIds: [sessionId],
            maxPriceCents: 0,
            waiverAccepted: false,
            named: null,
          }),
        },
        planWriter,
        consentReader: {
          read: async () => {
            throw new Error('activenet: a terms plan does not use the consent reader');
          },
        },
        outcomeWriter: {
          write: async () => {
            throw new Error('activenet: a terms plan does not use the outcome writer');
          },
        },
      },
    );
    if (!yes.stamp) throw new Error(`yes was not a plan reply: ${yes.outcome}`);
    const yesMessageId = await sentSignupText(database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      sentAt: now,
    });
    await (await yes.stamp())(yesMessageId);
    const [planned] = await database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, offered.offerId))
      .limit(1);
    if (planned?.status !== 'planned') {
      throw new Error(`yes left the offer ${planned?.status ?? 'missing'} (${yes.outcome})`);
    }

    const deliver = createPlanPrepDeliver(database, { transport });
    const engine = engineDeps(browser, clock);
    const deps: PlanRunDeps = {
      runner: {
        run: (runInput) => runBrowserUsePlanSignup(runInput, engine),
        release: (resume) => releasePlanRun(resume, engine),
        settlePayment: (payment) => settleBrowserUsePlanPayment(payment, engine),
      },
      notifyParent: createPlanNotifier(database, {
        writer: planWriter,
        transport,
        now: () => clock.date(),
      }),
      prep: { writer: prepWriter, deliver },
      takeover: { writer: prepWriter, deliver, now: () => clock.date() },
    };
    return new ActiveNetJourney(
      database,
      portal,
      browser,
      clock,
      transport,
      family.familyId,
      family.parentUserId,
      offered.offerId,
      notices,
      { offerMessageId, yesMessageId },
      deps,
    );
  }
}

/** The journey stays on the fixture documents. ActiveNet REST does not use `fetch`. */
function fixtureRest(fixture: ActiveNetFixture): ActiveNetFetch {
  const activity = fixture.activity;
  return async (url) => {
    if (url.includes('/estimateprice/')) {
      return json({
        body: {
          estimateprice: {
            estimate_price: `$${(activity.priceCents / 100).toFixed(2)}`,
            free: false,
          },
        },
      });
    }
    if (url.includes('/meetingandregistrationdates/')) {
      return json({ body: { meeting_and_registration_dates: {} } });
    }
    if (url.includes('/rest/activity/detail/')) {
      return json({
        body: {
          detail: {
            activity_id: Number(activity.number),
            activity_name: activity.name,
            activity_number: activity.number,
            first_date: activity.date,
            last_date: activity.date,
            space_status: '7 openings remaining',
            age_min_year: 1,
            age_min_month: 0,
            age_max_year: 5,
            age_max_month: 0,
            age_description: AGE_QUOTE,
            prerequisite: 'not required',
          },
        },
      });
    }
    return json('missing', 404);
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function preflight(fixture: ActiveNetFixture): SignupPreflightRead {
  return {
    refund_quote: null,
    prerequisite_quote: null,
    prerequisite: 'none_stated',
    age_band_quote: AGE_QUOTE,
    prices: [{ quote: priceQuote(fixture), rate: 'flat', cents: fixture.activity.priceCents }],
    tax_quote: TAX_QUOTE,
    tax: 'included',
    currency_quote: fixture.currency.toUpperCase(),
    currency: fixture.currency,
  };
}

function sameActivity(target: string, fixture: ActiveNetFixture): boolean {
  try {
    const url = new URL(target);
    const segment = url.pathname.split('/').find((part) => part.length > 0);
    return (
      url.protocol === 'https:' &&
      url.hostname === fixture.host &&
      segment === fixture.segment &&
      url.pathname.endsWith(`/${fixture.activity.number}`)
    );
  } catch {
    return false;
  }
}

/**
 * The generic page read leaves age fit and "no prerequisite" unknown, which
 * holds the run before the payment page. The fixture writes what the parent
 * was shown: the child is in the band, the page stated no prerequisite, and
 * the fee is the one printed on the activity page.
 */
async function showBoundTerms(
  database: Database,
  offerId: string,
  fixture: ActiveNetFixture,
): Promise<void> {
  const [row] = await database
    .select({ shown: schema.authorizedSignupTerms.shown })
    .from(schema.authorizedSignupTerms)
    .where(eq(schema.authorizedSignupTerms.offerId, offerId))
    .limit(1);
  if (!row) throw new Error('activenet offer stored no terms');
  if (row.shown.sessions.length === 0) throw new Error('activenet terms have no session');
  const shown: SignupTermsShown = {
    ...row.shown,
    program: { courseIds: [fixture.activity.number], name: fixture.activity.name },
    currency: fixture.currency,
    age: {
      ...row.shown.age,
      fit: 'in_band',
      band: AGE_QUOTE,
      // The yes re-checks the stored band, and ignores `fit` when no rule was stored.
      rule: {
        MinAge: 1,
        MinAgeMonths: 0,
        MaxAge: 5,
        MaxAgeMonths: 11,
        StartDateValue: fixture.activity.startsAt,
      },
    },
    prerequisite: { required: 'no', quote: null },
    sessions: row.shown.sessions.map((session) => ({
      ...session,
      rates:
        session.rates.length > 0
          ? session.rates
          : [{ rate: 'flat', cents: fixture.activity.priceCents }],
      tax: session.tax === 'unknown' ? 'included' : session.tax,
    })),
  };
  await database
    .update(schema.authorizedSignupTerms)
    .set({ shown })
    .where(eq(schema.authorizedSignupTerms.offerId, offerId));
}

function newClock(start: Date): ActiveNetClock {
  let ms = start.getTime();
  return {
    date: () => new Date(ms),
    set: (now) => {
      ms = now.getTime();
    },
    sleep: async (wait) => {
      ms += wait;
    },
  };
}

function engineDeps(browser: ActiveNetBrowser, clock: ActiveNetClock): BrowserUseEngineDeps {
  return {
    api: browser.api(),
    seeder: { seed: async () => {} },
    loadTask: async (skill) => skill,
    sleep: (ms) => clock.sleep(ms),
    now: () => clock.date(),
  };
}

let phoneSeq = 0;

async function enrolParent(
  database: Database,
  familyId: string,
  userId: string,
  now: Date,
): Promise<void> {
  const phone = `+1437555${String(1000 + phoneSeq).padStart(4, '0')}`;
  phoneSeq += 1;
  await database.insert(schema.parentChannels).values({
    userId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(now.getTime() - 30 * 24 * 60 * 60_000),
  });
}

async function inbound(
  database: Database,
  family: { familyId: string; parentUserId: string },
  body: string,
  now: Date,
): Promise<string> {
  const [row] = await database
    .insert(schema.channelMessages)
    .values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      channel: 'sms',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      body,
      inGroup: false,
      sentAt: now,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('inbound: no row');
  return row.id;
}
