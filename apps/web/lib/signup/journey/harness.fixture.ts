import { type Database, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { seedChild, seedFamily } from '~/lib/testing/pglite';
import { type BrowserUseEngineDeps, PAYMENT_SKILL } from '../browser-use/engine';
import {
  CHECKOUT_REVIEW_SKILL,
  SAVED_CARD_PAYMENT_SKILL,
  releasePlanRun,
  runBrowserUsePlanSignup,
  settleBrowserUsePlanPayment,
} from '../browser-use/plan-engine';
import { storeProviderSession } from '../browser-use/vault';
import { offerSignupFromFacts } from '../offer-from-facts';
import {
  PLAN_NOTICE_TEMPLATE,
  PLAN_PREP_TEMPLATE,
  createPlanNotifier,
  createPlanPrepDeliver,
} from '../plan/notice';
import type { PlanPrepWriter } from '../plan/prep';
import { type PlanRunDeps, type PlanSweepResult, runDueSignupPlans } from '../plan/run';
import type { PlanReplyWriter } from '../plan/writer';
import { runAuthorizedSignup } from '../run';
import { sentSignupText } from '../sent-text.fixture';
import { finishTakeover } from '../takeover/store';
import type { SignupPreflightRead } from '../terms/read-page';
import { termsAskStamp } from '../terms/store';
import { JOURNEY_LIVE_VIEW_URL, JourneyBrowserUse, outputFor } from './browser-use-stub';
import {
  CHILD_FIRST,
  FakePortal,
  PORTAL_HOST,
  type PortalWall,
  SESSION_END,
  SESSION_ID,
  SESSION_LABEL,
  SESSION_START,
  coursePageHtml,
  registrationUrl,
} from './fake-portal';

/**
 * VIL-877 · one family, one fake portal, the real plan lane.
 *
 * A fixture, not production: it enrolls a test phone and loads the pglite helpers.
 * `recipient-door.test.ts` scans every other file under apps/web for those.
 *
 *
 * The parent's turns are ledger rows. What those turns mean is a structured reading handed
 * to the plan lane the way every other signup pglite test does — the harness never matches
 * parent text. The offer and the yes are queued through the real stamp. Later texts go
 * through the real plan notifier and the real takeover deliver, with writers that return an
 * opaque token. Assertions read template keys, audit steps and offer state, never the token.
 */
const PREFLIGHT: SignupPreflightRead = {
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

const OPAQUE = 'noted';

/**
 * A loopback site the journey can drive instead of the original fake portal.
 * Production signup does not import this. A site names its own host and path.
 */
export interface JourneySite {
  start(): Promise<void>;
  close(): Promise<void>;
  completeCurrent(): Promise<unknown>;
  output(): Promise<Record<string, unknown>>;
  courseHtml(): string;
  host: string;
  registrationUrl: string;
  childFirst: string;
  childMonths: number;
  postal: string;
  timeZone: string;
  activityLabel: string;
  sessionId: string;
  sessionStart: string;
  sessionEnd: string;
  waiverAccepted: boolean;
  /** NANP area of the fixture phone. Existing journeys stay on 202. */
  phoneArea?: '202' | '437';
}

export interface JourneyClock {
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

export class Journey {
  readonly offerMessageId: string;
  readonly yesMessageId: string;
  readonly inboundYesId: string;

  private constructor(
    readonly database: Database,
    readonly portal: JourneySite,
    readonly browser: JourneyBrowserUse,
    readonly clock: JourneyClock,
    readonly transport: FakeTransport,
    readonly familyId: string,
    readonly parentUserId: string,
    readonly offerId: string,
    messages: { offerMessageId: string; yesMessageId: string; inboundYesId: string },
    private readonly deps: PlanRunDeps,
  ) {
    this.offerMessageId = messages.offerMessageId;
    this.yesMessageId = messages.yesMessageId;
    this.inboundYesId = messages.inboundYesId;
  }

  static async open(
    database: Database,
    input: {
      walls: readonly PortalWall[];
      now: Date;
      site?: JourneySite;
      writer?: PlanReplyWriter;
    },
  ): Promise<Journey> {
    const site = input.site ?? defaultSite(input.walls);
    await site.start();
    try {
      return await Journey.seed(database, site, input.now, input.writer);
    } catch (err) {
      await site.close();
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

  /** The parent finishes the portal step, then taps done on the takeover link. */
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

  liveViewQueued(): boolean {
    return this.transport.bodies().some((body) => body.includes(JOURNEY_LIVE_VIEW_URL));
  }

  async takeoverExpiresAt(): Promise<Date> {
    const [row] = await this.database
      .select({ resume: schema.authorizedSignupOffers.planResume })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, this.offerId))
      .limit(1);
    if (!row?.resume || row.resume.phase !== 'takeover') {
      throw new Error(`plan is not parked on a takeover: ${JSON.stringify(row ?? null)}`);
    }
    return new Date(row.resume.expiresAt);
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

  async templateKeys(): Promise<(string | null)[]> {
    return (await this.messages())
      .filter((row) => row.direction === 'out' && row.status === 'queued')
      .map((row) => row.templateKey);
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

  /** A registration that already spent enough that this plan's hold cannot reserve. */
  async seedPriorSpend(): Promise<void> {
    await this.database.insert(schema.authorizedSignupOffers).values({
      familyId: this.familyId,
      childId: await this.childId(),
      parentUserId: this.parentUserId,
      activityKey: `reg-prior-${this.offerId}`,
      activityLabel: 'Prior class',
      registrationUrl: `https://other.example-rec.test/Clients/BookMe4LandingPages/CoursesLandingPage?courseId=${this.offerId}`,
      sessions: [
        {
          id: SESSION_ID,
          label: SESSION_LABEL,
          startsAt: SESSION_START,
          endsAt: SESSION_END,
          full: false,
          priceCents: null,
        },
      ],
      status: 'handed_back',
      providerHost: 'other.example-rec.test',
      browserUseCostUsd: '20.000000',
    });
  }

  private async childId(): Promise<string> {
    const [row] = await this.database
      .select({ childId: schema.authorizedSignupOffers.childId })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, this.offerId))
      .limit(1);
    if (!row) throw new Error('offer disappeared');
    return row.childId;
  }

  private static async seed(
    database: Database,
    portal: JourneySite,
    now: Date,
    writer?: PlanReplyWriter,
  ): Promise<Journey> {
    const clock = newClock(now);
    const family = await seedFamily(database);
    // A Canadian postal is what gives the approval a currency. The course model states none.
    await database
      .update(schema.families)
      .set({ postalCode: portal.postal })
      .where(eq(schema.families.id, family.familyId));
    await database
      .update(schema.users)
      .set({ timezone: portal.timeZone })
      .where(eq(schema.users.id, family.parentUserId));
    const childId = await seedChild(
      database,
      family.familyId,
      portal.childFirst,
      portal.childMonths,
      undefined,
      now,
    );
    await enrolParent(
      database,
      family.familyId,
      family.parentUserId,
      now,
      portal.phoneArea ?? '202',
    );
    const stored = await storeProviderSession(database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      providerHost: portal.host,
      storageState: {
        cookies: [{ name: 'sid', value: 'journey', domain: portal.host }],
        origins: [],
      },
      capturedAt: now,
    });
    if (!stored.ok) throw new Error(`provider session: ${stored.reason}`);

    const url = portal.registrationUrl;
    await inbound(database, family, url, now);
    const browser = new JourneyBrowserUse(() => portal.output());
    const transport = new FakeTransport();
    const planWriter: PlanReplyWriter = writer ?? { write: async () => OPAQUE };
    const prepWriter: PlanPrepWriter = {
      write: async () => ({ bubbles: [OPAQUE], card: { title: portal.host, description: null } }),
    };
    const offered = await offerSignupFromFacts(
      database,
      {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        childId,
        now,
        planOpensAt: now,
        activityLabel: portal.activityLabel,
        facts: {
          source: 'chat',
          evidence: url,
          registrationUrl: url,
          sessions: [
            {
              id: portal.sessionId,
              label: portal.activityLabel,
              startsAt: portal.sessionStart,
              endsAt: portal.sessionEnd,
              full: false,
              priceCents: null,
            },
          ],
          approvedPriceCents: null,
          childFirstName: portal.childFirst,
          language: null,
        },
      },
      {
        planWriter,
        terms: {
          fetchBody: async (target) => {
            if (!target.startsWith(`https://${portal.host}/`)) {
              return { outcome: 'refused', reason: 'non_public_host' };
            }
            return { outcome: 'fetched', body: Buffer.from(portal.courseHtml()) };
          },
          preflightReader: { read: async () => PREFLIGHT },
        },
      },
    );
    if (!offered.ok) throw new Error(`offer: ${offered.reason}`);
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
            choiceIds: [portal.sessionId],
            maxPriceCents: 0,
            waiverAccepted: portal.waiverAccepted,
            named: null,
          }),
        },
        planWriter,
        consentReader: {
          read: async () => {
            throw new Error('journey: a terms plan does not use the consent reader');
          },
        },
        outcomeWriter: {
          write: async () => {
            throw new Error('journey: a terms plan does not use the outcome writer');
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
    return new Journey(
      database,
      portal,
      browser,
      clock,
      transport,
      family.familyId,
      family.parentUserId,
      offered.offerId,
      { offerMessageId, yesMessageId, inboundYesId },
      deps,
    );
  }
}

function newClock(start: Date): JourneyClock {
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

function engineDeps(browser: JourneyBrowserUse, clock: JourneyClock): BrowserUseEngineDeps {
  return {
    api: browser.api(),
    seeder: { seed: async () => {} },
    loadTask: async (skill) => skill,
    sleep: (ms) => clock.sleep(ms),
    now: () => clock.date(),
  };
}

function defaultSite(walls: readonly PortalWall[]): JourneySite {
  const portal = new FakePortal(walls);
  return {
    start: () => portal.start(),
    close: () => portal.close(),
    completeCurrent: () => portal.completeCurrent(),
    output: async () => outputFor(await portal.read()),
    courseHtml: () => coursePageHtml(),
    host: PORTAL_HOST,
    registrationUrl: registrationUrl(),
    childFirst: CHILD_FIRST,
    childMonths: 36,
    postal: 'M5V 2T6',
    timeZone: 'America/Toronto',
    activityLabel: SESSION_LABEL,
    sessionId: SESSION_ID,
    sessionStart: SESSION_START,
    sessionEnd: SESSION_END,
    waiverAccepted: false,
    phoneArea: '202',
  };
}

async function enrolParent(
  database: Database,
  familyId: string,
  userId: string,
  now: Date,
  area: '202' | '437',
): Promise<void> {
  const phone = `+1${area}555${String(1000 + phoneSeq).padStart(4, '0')}`;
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

export const PLAN_NOTICE = PLAN_NOTICE_TEMPLATE;
export const TAKEOVER_NOTICE = `${PLAN_PREP_TEMPLATE}:takeover`;
export const TAKEOVER_UNFINISHED = `${PLAN_PREP_TEMPLATE}:takeover_unfinished`;

let phoneSeq = 0;
