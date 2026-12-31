import { type Database, type SignupPlanPendingNotice, schema } from '@hale/db';
import { and, eq, ne } from 'drizzle-orm';
import { noteRegistrationRunFailed, noteTaskCompleted } from '~/lib/analytics/product-hooks';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { pageOps } from '~/lib/monitoring/failure-page';
import type { RegistrationPageFetch } from '~/lib/registration/page';
import { prepareAutoFill } from '../auto-registration/fill';
import { autoRegistrationEngineInput } from '../auto-registration/flag';
import { freshAutoRun } from '../auto-registration/flow';
import {
  probeFamilyActivationLink,
  readFamilyGmailVerification,
} from '../auto-registration/gmail-inbox';
import { defaultAskClient, writeAccountLink, writeFieldAsk } from '../auto-registration/parent-ask';
import {
  holdApprovedSignIn,
  parkPendingApproval,
  signInResumeEngineFlags,
} from '../auto-registration/pending-approval';
import { loadPersistedAuto, savePersistedAuto } from '../auto-registration/persist';
import { resumeParkedKnownFields } from '../auto-registration/resume-known';
import { planAutoRegistration } from '../auto-registration/turn';
import type { WalkthroughWriter } from '../auto-registration/walkthrough';
import {
  BrowserUseEngineThrew,
  PAYMENT_RUN_MAX_COST_USD,
  SIGNUP_RUN_MAX_COST_USD,
  parentTakesOverLiveView,
} from '../browser-use/engine';
import {
  browserUseSignupHardeningEnabled,
  browserUseSignupPaymentEnabled,
} from '../browser-use/flag';
import {
  type BrowserUsePlanCheckpoint,
  type BrowserUsePlanInput,
  type BrowserUsePlanResult,
  CHECKOUT_REVIEW_RUN_MAX_COST_USD,
  type PlanBinding,
  type PlanCharged,
  type PlanConfirmedFacts,
  type PlanEngineDetail,
  type PlanEngineOutcome,
  PlanEngineThrew,
  type PlanPaymentInput,
  type PlanResumeToken,
  TAKEOVER_RESUME_RUN_MAX_COST_USD,
} from '../browser-use/plan-engine';
import { browserUseProxyFor } from '../browser-use/proxy';
import { type ReceiptResult, captureMaskedReceipt } from '../browser-use/receipt';
import { remoteProfileDeleterFromEnv } from '../browser-use/runner';
import {
  deleteProviderSession,
  loadProviderSession,
  portalLoginStillNeeded,
  providerSessionStill,
  recordBrowserUseProfile,
} from '../browser-use/vault';
import { fieldsWithinGrant, signupProviderHost, typedOutsideGrant } from '../consent';
import { providerAccountCreateEnabled, providerCredentialsEnabled } from '../credentials/flag';
import { markCredentialsStale, readCredentialsForRun } from '../credentials/store';
import { deliverSignupBubbles } from '../deliver-bubbles';
import { authorizedSignupEnabled, signupVerifiedConfirmationEnabled } from '../flag';
import { loginLinkExpiresAt } from '../login-link/code';
import { mintFreshLoginLink } from '../login-link/store';
import { paymentHandoffEnabled } from '../payment-handoff/flag';
import { BROWSER_USE_REGISTRATION_RESERVE_USD, signupSpendingCap } from '../run';
import { releaseSignupHelpAttempt, signupHelpSlotReleaseEnabled } from '../signup-help-season';
import {
  type BrowserUseSessionCostRead,
  browserUseSessionCostReader,
  loadSignupIdentity,
  recordBrowserUseCost,
  reserveBrowserUseAllowance,
} from '../store';
import { takeoverLinkEnabled } from '../takeover/flag';
import { TAKEOVER_MAX_ROUNDS, type TakeoverPurpose, takeoverPurpose } from '../takeover/purpose';
import { lapseTakeover, letGoOfTakeover, markTakeoverQueued } from '../takeover/store';
import { termsTimeZone } from '../terms/ask';
import { registrationFreeCheckoutEnabled, registrationPreflightEnabled } from '../terms/flag';
import { priorChargeMayExist } from '../terms/prior-charge';
import { refreshSignupAgeFit } from '../terms/refresh-age-fit';
import { type SignupTermsRow, loadSignupTerms, someOfferHasTerms } from '../terms/store';
import type { CartDifference } from '../terms/types';
import { pageUnheardPlan } from '../unheard';
import { registrationUrlAllowed } from '../url';
import { recordVerifiedRegistration } from '../verified-confirmation';
import { childFirstName, parentTimeZone } from './conversation';
import { finishStaleFieldDecisions } from './fill-ask';
import {
  registrationPlanAtOpenEnabled,
  registrationPlanRunEnabled,
  registrationTakeBackUnverifiedEnabled,
} from './flag';
import { PLAN_RECEIPT_TEMPLATE, signupPlanPrepDepsFromEnv } from './notice';
import { noticeOpensAt } from './open-clock';
import {
  claimUnnoticedPlan,
  clearPlanPendingNotice,
  commitPlanEnding,
  finishStoredNotice,
  replacePlanPendingNotice,
} from './pending';
import {
  type PlanNoticeKind,
  type PlanPrepDeps,
  deliverRecordedPrepNotice,
  firstChoiceLabel,
  hasPlanNotice,
  sendSignupPlanNotice,
} from './prep';
import {
  type ClaimedPlan,
  claimDuePlan,
  claimResumablePlan,
  freeLapsedParkedPlans,
  loadPlanConsent,
  parkUnlessOpsStopped,
  planFieldsToType,
  planLapse,
  planOpsStopped,
  planTakenBack,
  releaseUnstartedPlansBeforeOpen,
  savePlanResume,
  writePlanAudit,
} from './store';
import {
  type TakeoverDeps,
  type TakeoverStop,
  isTakeoverStop,
  offerTakeover,
  takeoverDepsFromEnv,
  tellTakeoverUnfinished,
} from './takeover';
import { planModeFor } from './towns';

/**
 * How long before the open a sweep may claim a plan while
 * REGISTRATION_PLAN_AT_OPEN_ENABLED is off. While that flag is exactly `true`,
 * {@link planJoinLeadMs} is 0 and a plan is claimed only once the open has arrived.
 */
export const PLAN_JOIN_LEAD_MS = 3 * 60_000;

/** Lead passed to {@link claimDuePlan}. Zero once the at-open flag is exactly `true`. */
export function planJoinLeadMs(env: Record<string, string | undefined> = process.env): number {
  return registrationPlanAtOpenEnabled(env) ? 0 : PLAN_JOIN_LEAD_MS;
}
/**
 * The opening window. Past this, the open is long gone: a plan that has not started goes
 * back to the parent instead of running late, and a queue still waiting is let go.
 */
export const PLAN_MAX_LATE_MS = 6 * 60 * 60_000;
/**
 * How long one sweep waits on a run before it checkpoints it. The route may run 800 s;
 * the rest is for the claim before and the notice after.
 */
export const PLAN_SWEEP_BUDGET_MS = 10 * 60_000;
/** A sweep holds a claimed plan this long: longer than the route can run, so a killed sweep lets go. */
export const PLAN_LEASE_MS = 15 * 60_000;
/** Plans one sweep starts at most. Each family still gets one session at a time. */
export const PLAN_SWEEP_MAX = 10;
/**
 * The signup, checkout review and saved-card payment agent caps, plus $1 for browser time
 * and seeding.
 */
export const PLAN_RUN_ALLOWANCE_USD =
  SIGNUP_RUN_MAX_COST_USD + CHECKOUT_REVIEW_RUN_MAX_COST_USD + PAYMENT_RUN_MAX_COST_USD + 1;

/**
 * VIL-718 · with the takeover link on, a plan may run one more turn after each step the parent
 * takes, so its hold covers the cap of every turn it can ask for. Off, the hold is what it was.
 */
export function planRunAllowanceUsd(takeover: boolean): number {
  return (
    PLAN_RUN_ALLOWANCE_USD + (takeover ? TAKEOVER_MAX_ROUNDS * TAKEOVER_RESUME_RUN_MAX_COST_USD : 0)
  );
}

export interface PlanSignupRunner {
  run(input: BrowserUsePlanInput): Promise<BrowserUsePlanResult | BrowserUsePlanCheckpoint>;
  /** Cancels a checkpointed run and stops its browser. The session's cost so far, when read. */
  release(resume: PlanResumeToken): Promise<string | null>;
  /** Reads what a payment an earlier sweep started did. Never cancels it, never pays again. */
  settlePayment(input: PlanPaymentInput): Promise<BrowserUsePlanResult | BrowserUsePlanCheckpoint>;
}

/** What the parent is told afterwards. `liveViewUrl` is credential-grade: parent only. */
export interface PlanOutcomeNotice {
  offerId: string;
  familyId: string;
  parentUserId: string;
  outcome: PlanRunOutcome;
  detail: PlanRunDetail;
  choiceIndex: number | null;
  cartTotalCents: number | null;
  amountChargedCents: number | null;
  /** What the run charged, from the engine; `unknown` once a payment may exist and none was read. */
  charged: PlanCharged;
  confirmationNumber: string | null;
  liveViewUrl: string | null;
  holdExpiresAt: Date | null;
  /** The browser left open on a payment stop. Absent when none was. */
  browserId?: string | null;
  sessionId?: string | null;
  runId?: string | null;
  /** VIL-715 · what differed from the approval, on a `cart_mismatch`. */
  cartDifferences?: CartDifference[];
  /** VIL-715 · the bound terms, so the notice can say them. Absent on an unbound plan. */
  terms?: Pick<SignupTermsRow, 'shown' | 'approved'>;
  /** VIL-715 · the masked confirmation, or why there is none. Absent when none was tried. */
  receipt?: ReceiptResult;
}

export type PlanRunOutcome = PlanEngineOutcome;
export type PlanRunDetail =
  | PlanEngineDetail
  | 'missed_open'
  /** A town with no plan mode: the parent registers. */
  | 'parent_town'
  | 'url_refused'
  | 'missing_detail'
  | 'choices_gone'
  | 'consent_missing'
  | 'consent_wider'
  | 'no_provider_session'
  | 'spend_reserve_reached'
  | 'engine_threw'
  /** A run was still waiting in the town's queue when the opening window closed. */
  | 'open_window_passed'
  /** Registration is still ahead. The plan was not started and the parent is not texted. */
  | 'before_open'
  /**
   * VIL-718 · a takeover ended without the step done: its link ran out, the site still asked
   * for the step after the parent's done, or it asked for one more than the plan may ask.
   */
  | 'takeover_unfinished'
  /** VIL-718 · the model wrote no takeover text: nothing was sent and #ops was paged. */
  | 'takeover_unwritten'
  /** VIL-715 · no approval Hale can read stands behind this plan. Nothing was charged. */
  | 'terms_unreadable'
  /** The platform is not on, or the page does not fit the parent's address. The exact link was handed back. Nothing was submitted. */
  | 'platform_walkthrough'
  /** The generated password cannot be stored, so no account is created. */
  | 'credentials_flag_off';

/** Told nothing: a parent whose yes no longer stands (an opt-out, a departure) is not texted. */
export type PlanNotice = 'sent' | 'failed' | 'withheld';

export interface PlanRunDeps {
  /** The Browser Use plan engine. Null names it absent: no plan is claimed. */
  runner: PlanSignupRunner | null;
  /**
   * Tells the parent what happened. Required: every plan ends with a notice or a named
   * failure. `withheld` when the parent's yes no longer stood by the time of the notice.
   */
  notifyParent: (notice: PlanOutcomeNotice) => Promise<PlanNotice>;
  /** Rule #7. Undefined uses `signupSpendingCap`: the plan's maximum, never above $500. */
  checkSpendingCap?: (
    familyId: string,
    cost: { amountUsd: number; category: string },
  ) => Promise<{ ok: boolean; reason: string }>;
  /** Undefined uses `PLAN_AUTO_HOSTS`. */
  autoHosts?: readonly string[];
  /** Event notices (rejected password, mismatched options). Undefined uses env wiring. */
  prep?: PlanPrepDeps;
  /** VIL-718 · the takeover texts, their 1:1 door and clock. Undefined uses env wiring. */
  takeover?: TakeoverDeps;
  /**
   * Reads a session's real cost when a terminal run did not report one.
   * Undefined uses the configured Browser Use API. Null never asks.
   */
  readSessionCost?: BrowserUseSessionCostRead | null;
  /** Registration page read for the auto-registration lane. Undefined uses the public https fetch. */
  fetchRegistrationPage?: (url: string) => Promise<RegistrationPageFetch>;
  /** Walkthrough writer. Undefined uses the signup-walkthrough skill. */
  walkthroughWrite?: WalkthroughWriter;
  /** One question for a field Hale has never seen. Undefined uses the signup-field-ask skill. */
  fieldAskWrite?: typeof writeFieldAsk;
  /** The bubble before a create-account link. Undefined uses the signup-account-link skill. */
  accountLinkWrite?: typeof writeAccountLink;
  /**
   * The plan notice door. The walkthrough sends through this, and does not
   * open another. Undefined names the door absent and the text is not sent.
   */
  transport?: ChannelTransport | null;
}

export type PlanRunSummary =
  | { offerId: string; outcome: PlanRunOutcome; detail: PlanRunDetail; notice: PlanNotice }
  /** The run is still going (a queue, a payment); a later sweep picks it up. */
  | { offerId: string; outcome: 'checkpointed'; phase: PlanResumeToken['phase'] }
  /** Waiting on the parent for one field, a create-account step, or an SMS code. */
  | {
      offerId: string;
      outcome: 'awaiting_parent';
      phase: 'awaiting_field' | 'awaiting_parent_account' | 'awaiting_parent_code';
      notice: PlanNotice;
    }
  /** The city's staff still have to approve the account. The browser is stopped. */
  | {
      offerId: string;
      outcome: 'pending_approval';
      detail: 'pending_approval';
      notice: PlanNotice;
    };

export type PlanSweepResult =
  | { skipped: 'flag_off' | 'not_configured'; plans: [] }
  | { skipped: null; plans: PlanRunSummary[] };

const UNNOTICED_PLAN_CAP = 8;

/**
 * VIL-874. A sweep that died after storing an ending and before `plan_finished` still owes
 * the parent that text. This never starts the engine. One pass, then the row is finished.
 */
async function deliverUnnoticedPlanEndings(
  database: Database,
  notifyParent: PlanRunDeps['notifyParent'],
): Promise<PlanRunSummary[]> {
  const summaries: PlanRunSummary[] = [];
  for (let n = 0; n < UNNOTICED_PLAN_CAP; n += 1) {
    const offer = await claimUnnoticedPlan(database);
    if (!offer) break;
    const pending = offer.pending ?? {
      outcome: 'error',
      detail: 'unreadable_output',
      charged: 'unknown' as const,
      confirmed: false,
      choiceIndex: null,
      cartTotalCents: null,
      amountChargedCents: null,
      holdExpiresAt: null,
      receiptOwed: false,
      alreadyTold: null,
    };
    if (!offer.pending) {
      await pageUnheardPlan(database, offer.offerId, 'unknown');
    }
    const [row] = await database
      .select({ registrationUrl: schema.authorizedSignupOffers.registrationUrl })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, offer.offerId))
      .limit(1);
    let host: string | null = null;
    try {
      host = row ? signupProviderHost(new URL(row.registrationUrl).hostname) : null;
    } catch {
      host = null;
    }
    let notice: PlanNotice = pending.alreadyTold ?? 'withheld';
    if (pending.alreadyTold === null && offer.pending) {
      const facts: PlanOutcomeNotice = {
        offerId: offer.offerId,
        familyId: offer.familyId,
        parentUserId: offer.parentUserId,
        outcome: pending.outcome as PlanRunOutcome,
        detail: pending.detail as PlanRunDetail,
        charged:
          pending.charged === 'charged'
            ? pending.amountChargedCents === null
              ? 'unknown'
              : { cents: pending.amountChargedCents }
            : pending.charged,
        confirmationNumber: pending.confirmed ? 'verified' : null,
        choiceIndex: pending.choiceIndex,
        cartTotalCents: pending.cartTotalCents,
        amountChargedCents: pending.amountChargedCents,
        holdExpiresAt: pending.holdExpiresAt ? new Date(pending.holdExpiresAt) : null,
        liveViewUrl: null,
        runId: pending.runId ?? null,
      };
      try {
        notice = await notifyParent(facts);
      } catch (err) {
        console.error({ offerId: offer.offerId, err }, 'signup plans: resumed notice threw');
        notice = 'failed';
      }
      if (notice === 'failed') await pageUnheardPlan(database, offer.offerId, pending.charged);
    }
    if (pending.receiptOwed) {
      const [sent] = await database
        .select({ sentAt: schema.channelMessages.sentAt })
        .from(schema.channelMessages)
        .where(
          and(
            eq(schema.channelMessages.familyId, offer.familyId),
            eq(schema.channelMessages.dedupeKey, `${PLAN_RECEIPT_TEMPLATE}:${offer.offerId}`),
          ),
        )
        .limit(1);
      if (!sent?.sentAt) {
        await pageOps(database, {
          site: 'registration_receipt_unsent',
          facts: { reason: 'capture_failed' },
          ref: offer.offerId,
        });
      }
    }
    await finishStoredNotice(database, {
      offer: { ...offer, pending },
      notice,
      host,
    });
    summaries.push({
      offerId: offer.offerId,
      outcome: pending.outcome as PlanRunOutcome,
      detail: pending.detail as PlanRunDetail,
      notice,
    });
  }
  return summaries;
}

function storedPlanNotice(
  ending: {
    outcome: string;
    detail: string;
    charged: PlanCharged;
    confirmationNumber: string | null;
    choiceIndex: number | null;
    cartTotalCents: number | null;
    amountChargedCents: number | null;
    holdExpiresAt: Date | null;
    runId?: string | null;
  },
  alreadyTold: SignupPlanPendingNotice['alreadyTold'],
  receiptOwed: boolean,
): SignupPlanPendingNotice {
  return {
    outcome: ending.outcome,
    detail: ending.detail,
    charged: typeof ending.charged === 'string' ? ending.charged : 'charged',
    confirmed: ending.confirmationNumber !== null,
    choiceIndex: ending.choiceIndex,
    cartTotalCents: ending.cartTotalCents,
    amountChargedCents: ending.amountChargedCents,
    holdExpiresAt: ending.holdExpiresAt?.toISOString() ?? null,
    receiptOwed,
    alreadyTold,
    runId: ending.runId?.trim() ? ending.runId.trim() : null,
  };
}

/**
 * VIL-558 · carries out every day-before plan whose open is now. Dark behind its own
 * kill switch. Each plan writes one audit row per step: started, checkout, spending
 * cap, final total, spending cap, payment, finished (rule #6). A plan whose yes no longer
 * stands ({@link planLapse}, read at the claim and again before payment) ends `cancelled`
 * and texts no one. The saved card is used only while the env-only payment switch
 * (`BROWSER_USE_SIGNUP_PAYMENT_ENABLED`) is exactly `true`; otherwise the plan stops at
 * checkout and the parent pays on the live browser.
 *
 * A run still going when the sweep's budget runs out is checkpointed, not cancelled: the
 * offer stays `submitting` with its resume token, the browser keeps the family's place in
 * line, and the next sweep picks it up before it claims any new plan. A payment already
 * under way is read before any check: the card may be charged, so it is recorded and
 * reported, never cancelled unread. A plan the parent took back while it ran is let go.
 * On an assisted town (ActiveNet) the engine only fills the registration and the parent gets the
 * live browser to submit and pay: no cap is asked because Hale moves no money there.
 */
export async function runDueSignupPlans(
  database: Database,
  input: { now: Date },
  deps: PlanRunDeps,
): Promise<PlanSweepResult> {
  if (!registrationPlanRunEnabled(undefined)) return { skipped: 'flag_off', plans: [] };
  const finishedHolds = await finishStaleFieldDecisions(database, { now: input.now }, deps);
  if (finishedHolds > 0) {
    console.info({ finishedHolds }, 'signup plans: finished a field decision the yes left open');
  }
  const runner = deps.runner;
  if (!runner) {
    const unnoticed = await deliverUnnoticedPlanEndings(database, deps.notifyParent);
    if (unnoticed.length > 0) return { skipped: null, plans: unnoticed };
    console.warn({ skipped: 'not_configured' }, 'signup plans: browser use engine not configured');
    return { skipped: 'not_configured', plans: [] };
  }
  // Not gated on the takeover flag: a card already out when the flag goes off still closes.
  const freed = await freeLapsedParkedPlans(database);
  if (freed > 0) console.info({ freed }, 'signup plans: freed parked plans whose yes lapsed');
  const resumedFields = await resumeParkedKnownFields(database, { now: input.now });
  if (resumedFields > 0) {
    console.info(
      { resumedFields },
      'signup plans: continued a registration whose field is now known',
    );
  }
  if (registrationPlanAtOpenEnabled()) {
    const released = await releaseUnstartedPlansBeforeOpen(database, { now: input.now });
    for (const row of released) {
      await writePlanAudit(database, {
        familyId: row.familyId,
        actor: row.parentUserId,
        offerId: row.id,
        after: {
          step: 'plan_before_open',
          opensAt: row.opensAt?.toISOString() ?? null,
        },
      });
    }
    if (released.length > 0) {
      console.info(
        { released: released.length },
        'signup plans: returned to planned before the open',
      );
    }
  }
  const claimed: ClaimedPlan[] = [];
  for (
    let attempt = 0;
    attempt < 2 * PLAN_SWEEP_MAX && claimed.length < PLAN_SWEEP_MAX;
    attempt++
  ) {
    const plan =
      (await claimResumablePlan(database, { now: input.now, leaseMs: PLAN_LEASE_MS })) ??
      (await claimDuePlan(database, {
        now: input.now,
        leadMs: planJoinLeadMs(),
        leaseMs: PLAN_LEASE_MS,
      }));
    if (plan === 'contended') continue;
    if (!plan) break;
    claimed.push(plan);
  }
  const waitUntil = new Date(input.now.getTime() + PLAN_SWEEP_BUDGET_MS);
  const plans = await Promise.all(
    claimed.map((plan) => runOnePlan(database, plan, { now: input.now, waitUntil }, runner, deps)),
  );
  console.info(
    {
      claimed: plans.length,
      resumed: claimed.filter((p) => p.resume !== null).length,
      checkpointed: plans.filter((p) => p.outcome === 'checkpointed').length,
      completed: plans.filter((p) => p.outcome === 'completed').length,
    },
    'signup plans: sweep done',
  );
  // After the claims. A killed plan's finish is written here, and a claim in this same
  // sweep still sees that plan as unfinished, so a charge nobody audited still holds the next yes.
  const unnoticed = await deliverUnnoticedPlanEndings(database, deps.notifyParent);
  return { skipped: null, plans: [...unnoticed, ...plans] };
}

/**
 * What an ops-stopped run may end on without its parent hearing, and what a parent's take-back
 * may end on and still be called cancelled: no provider run yet, or a run
 * whose read answer stopped short of submitting, paying or joining a waitlist. A cart it
 * reached lapses with the browser this ending closes. The list names what is silenced, so a
 * detail added later is told.
 */
const LEFT_NOTHING_DETAILS: ReadonlySet<PlanRunDetail> = new Set<PlanRunDetail>([
  'authorization_lapsed',
  'url_refused',
  'missed_open',
  'parent_town',
  'choices_gone',
  'missing_detail',
  'consent_missing',
  'consent_wider',
  'no_provider_session',
  'spend_reserve_reached',
  'seed_unavailable',
  'seed_failed',
  'capture_replaced',
  'browser_unavailable',
  'no_saved_card',
  'security_code',
  'spending_cap',
  'price_change',
  'payment_off',
  'total_unread',
  'currency_unknown',
  'choice_unreadable',
  'no_live_view',
  'captcha',
  'verification_code',
  'login_wall',
  'passkey',
  'password_rejected',
  'waiting_room',
  'timed_open',
  'waiver',
  'medical',
  'unexpected_field',
  'session_not_found',
  'page_error',
  'platform_walkthrough',
]);
const STOPPED_SHORT_OUTCOMES: ReadonlySet<PlanRunOutcome> = new Set<PlanRunOutcome>([
  'cancelled',
  'not_open',
  'sold_out',
  'options_mismatch',
  'needs_login',
  'needs_human',
  'ready_for_parent',
]);

function leftNothingAtProvider(ending: {
  outcome: PlanRunOutcome;
  detail: PlanRunDetail;
}): boolean {
  if (ending.detail === 'none') return STOPPED_SHORT_OUTCOMES.has(ending.outcome);
  return (
    LEFT_NOTHING_DETAILS.has(ending.detail) &&
    (ending.outcome === 'error' || STOPPED_SHORT_OUTCOMES.has(ending.outcome))
  );
}

/**
 * A run exists remotely: the family holds a place in line, a payment may be under way, or a
 * browser is open for the parent's takeover.
 */
function holdsRun(resume: PlanResumeToken | null): resume is PlanResumeToken {
  return (
    resume !== null &&
    (resume.phase === 'paying' || resume.phase === 'takeover' || resume.runId !== null)
  );
}

/** The other children's names, read for the cart's kid check. Never sent to Browser Use. */
async function siblingFirstNames(
  database: Database,
  plan: { familyId: string; childId: string },
): Promise<string[]> {
  const rows = await database
    .select({ name: schema.children.name })
    .from(schema.children)
    .where(and(eq(schema.children.familyId, plan.familyId), ne(schema.children.id, plan.childId)));
  return rows.flatMap((row) => (row.name ? [row.name] : []));
}

async function runOnePlan(
  database: Database,
  plan: ClaimedPlan,
  sweep: { now: Date; waitUntil: Date },
  runner: PlanSignupRunner,
  deps: PlanRunDeps,
): Promise<PlanRunSummary> {
  const now = sweep.now;
  const held = holdsRun(plan.resume) ? plan.resume : null;
  // VIL-718 · a plan parked on a takeover link, and the last takeover this plan asked for.
  // With the flag off a parked plan still ends: a done already stamped resumes, and a card
  // still open (its page and routes now answer gone) closes honestly when it runs out.
  const takeoverOn = takeoverLinkEnabled();
  const parked = plan.resume?.phase === 'takeover' ? plan.resume : null;
  const lastTakeover: { purpose: TakeoverPurpose; round: number } | null = parked
    ? { purpose: parked.purpose, round: parked.round }
    : plan.resume?.phase === 'signup'
      ? (plan.resume.takeover ?? null)
      : null;
  if (
    registrationPlanAtOpenEnabled() &&
    !plan.alreadyOpen &&
    now.getTime() < plan.opensAt.getTime() &&
    !held &&
    !(plan.takenBack && (await planOpsStopped(database, plan)))
  ) {
    const released = await releaseUnstartedPlansBeforeOpen(database, {
      now,
      offerId: plan.offerId,
    });
    await writePlanAudit(database, {
      familyId: plan.familyId,
      actor: plan.parentUserId,
      offerId: plan.offerId,
      after: {
        step: 'plan_before_open',
        released: released.length > 0,
        opensAt: plan.opensAt.toISOString(),
      },
    });
    console.info({ offerId: plan.offerId }, 'signup plans: open is still ahead');
    return {
      offerId: plan.offerId,
      outcome: 'not_open',
      detail: 'before_open',
      notice: 'withheld',
    };
  }
  const audit = (after: Record<string, unknown>) =>
    writePlanAudit(database, {
      familyId: plan.familyId,
      actor: plan.parentUserId,
      offerId: plan.offerId,
      after,
    });
  const allowed = registrationUrlAllowed(plan.registrationUrl);
  const host = allowed.ok ? signupProviderHost(new URL(allowed.href).hostname) : null;
  const mode = host ? planModeFor(host, deps.autoHosts) : 'parent';
  await audit(
    plan.resume
      ? { step: 'plan_resumed', phase: plan.resume.phase, held: held !== null, host }
      : {
          step: 'plan_started',
          choices: plan.choiceIds.length,
          opensAt: plan.opensAt.toISOString(),
          mode,
          host,
        },
  );

  // A run an earlier sweep started already holds its allowance.
  let allowanceHeld = held !== null;
  // The Browser Use session the plan's run is in, for its cost when the run ends unread.
  let runSessionId = held?.sessionId ?? null;
  let engineRan = false;
  // Once a paying checkpoint stands, a payment run may exist: an engine that throws after it
  // cannot say nothing was charged.
  let paymentMayExist = held?.phase === 'paying';
  // From its checkpoint on, the checkout review's run may exist. Until then the only run that
  // can have charged is the first one.
  let reviewMayExist = held?.phase === 'signup' && held.reviewStarted === true;
  // VIL-825. The first run is never meant to pay either, and it works in an account that may
  // hold a saved card. Its own page: no review ran.
  const pageRunUnread = async (detail: PlanRunDetail) => {
    const page = await pageOps(database, {
      site: 'registration_run_unread',
      facts: {},
      ref: plan.offerId,
    });
    console.warn(
      { offerId: plan.offerId, detail, page },
      'signup plans: the first run may have charged',
    );
  };
  // The checkout review is never meant to pay. A charge Hale cannot rule out while no payment
  // run may exist came from it: it placed the order, its answer was never read, or the engine
  // threw once it had started. A human looks at that one.
  const pageIfReviewMayHavePlaced = async (charged: PlanCharged, detail: PlanRunDetail) => {
    if (charged !== 'unknown') return;
    // VIL-825. A payment run may exist and nobody can say what it charged.
    if (paymentMayExist) {
      if (!browserUseSignupHardeningEnabled()) return;
      const page = await pageOps(database, {
        site: 'registration_payment_unverified',
        facts: {},
        ref: plan.offerId,
      });
      console.warn(
        { offerId: plan.offerId, detail, page },
        'signup plans: a payment is unverified',
      );
      return;
    }
    if (!reviewMayExist && detail !== 'review_placed_order' && browserUseSignupHardeningEnabled()) {
      return pageRunUnread(detail);
    }
    const page = await pageOps(database, {
      site:
        detail === 'review_placed_order'
          ? 'registration_review_placed_order'
          : 'registration_review_unread',
      facts: {},
      ref: plan.offerId,
    });
    console.warn(
      { offerId: plan.offerId, detail, page },
      'signup plans: the checkout review may have placed the order',
    );
  };
  // VIL-715: set once the plan's terms row is read. A slot the yes took comes back when no
  // run reached the provider; the row is what the notice states the terms from.
  let bound: Pick<SignupTermsRow, 'shown' | 'approved'> | null = null;
  let receipt: ReceiptResult | null = null;
  const readCost = browserUseSessionCostReader(deps.readSessionCost);
  const end = async (
    requested: Omit<PlanOutcomeNotice, 'offerId' | 'familyId' | 'parentUserId'> & {
      costUsd?: string | null;
      sessionCostUsd?: string | null;
      started?: boolean;
      /** The browser this ending leaves open for the parent. */
      openBrowser?: PlanResumeToken | null;
      /** Set only while `BROWSER_USE_RECORD_ENABLED` is on. The recording URL is not kept. */
      recordingId?: string | null;
      recordingAvailable?: boolean | null;
      recordingReady?: boolean;
    },
    /** VIL-718 · the parent was already told (or deliberately not): no second notice. */
    told?: { notice: PlanNotice },
  ): Promise<PlanRunSummary> => {
    let ending = requested;
    // VIL-873. "Registered" needs the provider's page. No page, no completed ending.
    if (
      signupVerifiedConfirmationEnabled() &&
      ending.outcome === 'completed' &&
      receipt?.ok !== true
    ) {
      if (!receipt) {
        await pageOps(database, {
          site: 'registration_receipt_unsent',
          facts: { reason: 'no_browser' },
          ref: plan.offerId,
        });
      }
      ending = {
        ...ending,
        outcome: 'needs_human',
        detail: 'unconfirmed',
        confirmationNumber: null,
      };
    }
    // Ending before this sweep reached the engine: let go of the run an earlier one left going.
    const released = held && !engineRan ? await runner.release(held) : null;
    // The notice slot and a later resume must name the same attempt.
    const attemptRunId =
      (ending.openBrowser?.runId ?? ending.runId ?? held?.runId ?? null)?.trim() || null;
    ending = { ...ending, runId: attemptRunId };
    // The status and the owed notice commit together. A kill after this still has the notice.
    await commitPlanEnding(database, {
      offerId: plan.offerId,
      familyId: plan.familyId,
      from: 'submitting',
      status: ending.outcome === 'completed' ? 'completed' : 'handed_back',
      now,
      pending: storedPlanNotice(ending, told?.notice ?? null, receipt?.ok === true),
    });
    // Read after the mark, which puts the plan out of a stop's reach: a stop that committed
    // first is seen here and none can land later. Only where no charge can exist: a payment
    // that ran is always reported.
    const opsStopped =
      ending.charged === 'nothing' && !paymentMayExist && (await planOpsStopped(database, plan));
    // A run let go here was cancelled before anyone read what it did.
    const letGoUnread = held !== null && !engineRan;
    // VIL-718. A browser the parent has had can hold what they did in it, whatever the last
    // answer says, unless that answer is a real result the parent should hear as it is. Neither
    // a stop nor a take-back can vouch for it.
    const parentHadBrowser =
      lastTakeover !== null && ending.outcome !== 'completed' && ending.outcome !== 'waitlist';
    // VIL-756. A parent's take-back backs "that was cancelled" only where nothing can be left
    // at the provider. A plan an earlier sweep claimed may have a run whose id it never stored.
    const runUnread = plan.resume !== null && !engineRan;
    const takeBackUnverified =
      registrationTakeBackUnverifiedEnabled() &&
      !opsStopped &&
      ending.charged === 'nothing' &&
      !paymentMayExist &&
      (runUnread || parentHadBrowser || (engineRan && !leftNothingAtProvider(ending))) &&
      (await planTakenBack(database, plan));
    // VIL-825. Hardened, a run nobody read is never "nothing charged", whoever ended the plan:
    // one let go here, or one an earlier sweep may have created without storing its id. An ops
    // stop and a take-back say so on their own pages, so a stop is not silent on such a plan.
    const unreadMayHavePaid = runUnread && browserUseSignupHardeningEnabled();
    const unconfirmed =
      parentHadBrowser || (takeBackUnverified || unreadMayHavePaid ? runUnread : letGoUnread);
    const silenced =
      opsStopped &&
      !letGoUnread &&
      !parentHadBrowser &&
      !unreadMayHavePaid &&
      leftNothingAtProvider(ending);
    const runLetGoUnread =
      unreadMayHavePaid && !opsStopped && !takeBackUnverified && ending.charged === 'nothing';
    const result = silenced
      ? {
          ...ending,
          outcome: 'cancelled' as const,
          detail: 'authorization_lapsed' as const,
          liveViewUrl: null,
          holdExpiresAt: null,
          sessionCostUsd: ending.openBrowser
            ? await runner.release(ending.openBrowser)
            : ending.sessionCostUsd,
        }
      : opsStopped || takeBackUnverified
        ? // It cannot prove nothing was left, so it never reads as "nothing charged" later.
          {
            ...ending,
            outcome: unconfirmed ? ('needs_human' as const) : ending.outcome,
            detail: unconfirmed ? ('unconfirmed' as const) : ending.detail,
            charged: 'unknown' as const,
            ...(unconfirmed
              ? {
                  liveViewUrl: null,
                  holdExpiresAt: null,
                  sessionCostUsd: ending.openBrowser
                    ? await runner.release(ending.openBrowser)
                    : ending.sessionCostUsd,
                }
              : {}),
          }
        : runLetGoUnread
          ? {
              ...ending,
              // The words for that detail say that nothing was charged.
              detail:
                ending.detail === 'terms_unreadable' ? ('unconfirmed' as const) : ending.detail,
              charged: 'unknown' as const,
            }
          : ending;
    if (opsStopped && !silenced) {
      await pageOps(database, {
        site: 'registration_stop_unverified',
        facts: {},
        ref: plan.offerId,
      });
    }
    if (runLetGoUnread) await pageRunUnread(ending.detail);
    // An allowance whose run never started is released. A started one settles to
    // the session's real cost; a cost that cannot be read keeps the hold.
    const started = result.started ?? (held !== null || unreadMayHavePaid);
    const settled = result.sessionCostUsd ?? released ?? (allowanceHeld && !started ? '0' : null);
    await recordBrowserUseCost(database, {
      offerId: plan.offerId,
      familyId: plan.familyId,
      sessionCostUsd: settled,
      sessionId: runSessionId,
      now,
      readCost,
    });
    // VIL-825. Hardened, a sign-up that may have charged is not given back as one never used.
    const mayHaveCharged = result.charged === 'unknown' && browserUseSignupHardeningEnabled();
    const seasonKey = bound?.approved?.seasonKey ?? null;
    if (
      seasonKey !== null &&
      (!started || (result.outcome === 'not_open' && !mayHaveCharged)) &&
      signupHelpSlotReleaseEnabled()
    ) {
      await releaseSignupHelpAttempt(database, { familyId: plan.familyId, seasonKey, now });
    }
    const {
      costUsd,
      sessionCostUsd,
      started: _started,
      openBrowser,
      recordingId: _recordingId,
      recordingAvailable: _recordingAvailable,
      recordingReady: _recordingReady,
      ...facts
    } = result;
    const noticeFacts: PlanOutcomeNotice = {
      ...facts,
      offerId: plan.offerId,
      familyId: plan.familyId,
      parentUserId: plan.parentUserId,
      runId: facts.runId ?? openBrowser?.runId ?? held?.runId ?? null,
      ...(openBrowser
        ? {
            browserId: openBrowser.browserId,
            sessionId: openBrowser.sessionId,
            runId: openBrowser.runId,
          }
        : {}),
      ...(bound ? { terms: bound } : {}),
      ...(receipt ? { receipt } : {}),
    };
    // A close withheld because a stop or a take-back landed first leaves the parent unheard,
    // and neither can vouch for the plan: they are told.
    const toldStands =
      told && !(((opsStopped && !silenced) || takeBackUnverified) && told.notice === 'withheld');
    if (
      signupVerifiedConfirmationEnabled() &&
      receipt?.ok === true &&
      result.outcome === 'completed'
    ) {
      await recordVerifiedRegistration(
        database,
        {
          offerId: plan.offerId,
          familyId: plan.familyId,
          parentUserId: plan.parentUserId,
          childId: plan.childId,
          registrationUrl: plan.registrationUrl,
          sessions: plan.sessions,
          choiceIds: plan.choiceIds,
          choiceIndex: result.choiceIndex,
          now,
        },
        remoteProfileDeleterFromEnv(),
      );
    } else if (
      result.outcome === 'completed' &&
      result.confirmationNumber &&
      !(await portalLoginStillNeeded(database, {
        familyId: plan.familyId,
        providerHost: host ? signupProviderHost(host) : '',
      }))
    ) {
      const released = await deleteProviderSession(
        database,
        {
          familyId: plan.familyId,
          providerHost: host ? signupProviderHost(host) : '',
        },
        remoteProfileDeleterFromEnv(),
      );
      if (released === 'remote_pending' || released === 'remote_failed') {
        console.error(
          { offerId: plan.offerId, portalLogin: released },
          'signup plans: portal login still held',
        );
      }
    }
    await replacePlanPendingNotice(database, {
      offerId: plan.offerId,
      familyId: plan.familyId,
      pending: storedPlanNotice(
        result,
        toldStands && told ? told.notice : null,
        receipt?.ok === true,
      ),
    });
    const notice: PlanNotice = toldStands
      ? told.notice
      : result.detail === 'authorization_lapsed'
        ? 'withheld'
        : await deps.notifyParent(noticeFacts).catch(() => 'failed' as const);
    if (notice === 'failed') {
      console.error(
        { offerId: plan.offerId, outcome: result.outcome, notice },
        'signup plans: parent notice failed',
      );
    }
    if (takeBackUnverified) {
      const page = await pageOps(database, {
        site: 'registration_takeback_unverified',
        facts: { notice },
        ref: plan.offerId,
      });
      console.warn(
        { offerId: plan.offerId, notice, page },
        'signup plans: a taken-back run may have left something at the provider',
      );
    }
    // After the parent's text, so paging never holds it. Named whatever the text did.
    if (receipt && !receipt.ok) {
      const page = await pageOps(database, {
        site: 'registration_receipt_unsent',
        facts: { reason: receipt.reason },
        ref: plan.offerId,
      });
      console.warn(
        { offerId: plan.offerId, reason: receipt.reason, page },
        'signup plans: no receipt image',
      );
    }
    await audit({
      step: 'plan_finished',
      outcome: result.outcome,
      detail: result.detail,
      choiceIndex: result.choiceIndex,
      cartTotalCents: result.cartTotalCents,
      amountChargedCents: result.amountChargedCents,
      charged: result.charged,
      confirmed: result.confirmationNumber !== null,
      holdExpiresAt: result.holdExpiresAt?.toISOString() ?? null,
      costUsd: costUsd ?? null,
      sessionCostUsd: sessionCostUsd ?? released,
      ...(result.recordingId
        ? {
            recordingId: result.recordingId,
            recordingAvailable: result.recordingAvailable ?? null,
            recordingReady: result.recordingReady === true,
          }
        : {}),
      notice,
      host,
      ...(result.cartDifferences ? { cartDifferences: result.cartDifferences } : {}),
      ...(opsStopped ? { stoppedFrom: { outcome: ending.outcome, detail: ending.detail } } : {}),
    });
    await clearPlanPendingNotice(database, {
      offerId: plan.offerId,
      familyId: plan.familyId,
    });
    if (result.detail === 'captcha_solver') {
      await pageOps(database, {
        site: 'registration_captcha_solver',
        facts: {},
        ref: plan.offerId,
      });
    }
    // VIL-874. Nobody told the parent how the run ended. After the last row, so paging never
    // holds it. Hardening no longer decides whether #ops hears it. A take-back already paged
    // this same failure on its own site, and one plan is paged once.
    if (notice === 'failed' && !takeBackUnverified) {
      const page = await pageUnheardPlan(
        database,
        plan.offerId,
        typeof result.charged === 'string' ? result.charged : 'charged',
      );
      console.warn({ offerId: plan.offerId, page }, 'signup plans: the parent was told nothing');
    }
    if (result.outcome === 'error') {
      noteRegistrationRunFailed({
        familyId: plan.familyId,
        providerDomain: host,
        stage: result.detail,
        source: mode === 'assisted' ? 'assisted' : 'plan',
      });
    } else if (result.outcome === 'completed') {
      noteTaskCompleted({
        familyId: plan.familyId,
        type: 'registration',
        source: mode === 'assisted' ? 'assisted' : 'plan',
      });
    }
    return { offerId: plan.offerId, outcome: result.outcome, detail: result.detail, notice };
  };
  const handBack = (detail: PlanRunDetail, outcome: PlanRunOutcome = 'needs_human') =>
    end({
      outcome,
      detail,
      choiceIndex: null,
      cartTotalCents: null,
      amountChargedCents: null,
      charged: 'nothing',
      confirmationNumber: null,
      liveViewUrl: null,
      holdExpiresAt: null,
    });

  // VIL-718 · the takeover's facts, its door, and the honest close.
  // Read only by a takeover, which follows a run on an allowed URL; never throws here, so a
  // malformed URL still ends as `url_refused` below.
  const factsHost = host ?? hostnameOr(plan.registrationUrl);
  const takeoverMode: 'auto' | 'assisted' = mode === 'assisted' ? 'assisted' : 'auto';
  const takeoverDeps = () => deps.takeover ?? takeoverDepsFromEnv(database);
  /** Stops a browser the engine kept for the parent. Its session's cost, when read. */
  const letBrowserGo = (stop: BrowserUsePlanResult) =>
    runner
      .release({
        phase: 'signup',
        runId: stop.runId,
        sessionId: stop.sessionId,
        browserId: stop.browserId,
      })
      .catch(() => null);
  const endUnfinished = async (
    purpose: TakeoverPurpose,
    ended: 'ran_out' | 'still_there' | 'again',
    run: { sessionCostUsd: string | null; charged: PlanCharged; costUsd?: string | null },
  ): Promise<PlanRunSummary> => {
    const notice = await tellTakeoverUnfinished(
      database,
      {
        plan,
        purpose,
        ended,
        mode: takeoverMode,
        host: factsHost,
        registrationUrl: allowed.ok ? allowed.href : null,
        now,
      },
      takeoverDeps(),
    );
    return end(
      {
        outcome: 'needs_human',
        detail: 'takeover_unfinished',
        choiceIndex: null,
        cartTotalCents: null,
        amountChargedCents: null,
        charged: run.charged,
        confirmationNumber: null,
        liveViewUrl: null,
        holdExpiresAt: null,
        costUsd: run.costUsd ?? null,
        sessionCostUsd: run.sessionCostUsd,
      },
      { notice },
    );
  };
  /**
   * A run stopped at a step only the parent can do, with its browser kept. The plan asks the
   * parent at most once per step it just finished, and never more than TAKEOVER_MAX_ROUNDS.
   * Null: no takeover was offered, and the run ends the way it always has.
   */
  const handTakeover = async (
    stop: TakeoverStop,
    purpose: TakeoverPurpose,
  ): Promise<PlanRunSummary | null> => {
    if (
      lastTakeover &&
      (lastTakeover.purpose === purpose || lastTakeover.round >= TAKEOVER_MAX_ROUNDS)
    ) {
      const ended = lastTakeover.purpose === purpose ? 'still_there' : 'again';
      await audit({
        step: 'plan_takeover_not_asked',
        purpose,
        ended,
        round: lastTakeover.round,
        host,
      });
      return endUnfinished(purpose, ended, {
        sessionCostUsd: await letBrowserGo(stop),
        charged: stop.charged,
        costUsd: stop.costUsd,
      });
    }
    const offered = await offerTakeover(
      database,
      {
        plan,
        stop,
        purpose,
        round: (lastTakeover?.round ?? 0) + 1,
        mode: takeoverMode,
        host: factsHost,
      },
      takeoverDeps(),
    );
    if (offered.status === 'parked') {
      return { offerId: plan.offerId, outcome: 'checkpointed', phase: 'takeover' };
    }
    if (offered.status === 'not_offered') return null;
    const stopped = {
      outcome: stop.outcome,
      detail: stop.detail,
      choiceIndex: stop.choiceIndex,
      cartTotalCents: stop.cartTotalCents,
      amountChargedCents: stop.amountChargedCents,
      charged: stop.charged,
      confirmationNumber: stop.confirmationNumber,
      liveViewUrl: null,
      holdExpiresAt: null,
      runId: stop.runId,
      costUsd: stop.costUsd,
      sessionCostUsd: await letBrowserGo(stop),
      started: true,
      ...(stop.recordingId
        ? {
            recordingId: stop.recordingId,
            recordingAvailable: stop.recordingAvailable ?? null,
            recordingReady: stop.recordingReady === true,
          }
        : {}),
    };
    if (offered.status === 'withdrawn') {
      // An ops stop's ending reads where the run really stopped. Otherwise nobody is texted.
      return (await planOpsStopped(database, plan))
        ? end(stopped)
        : end({ ...stopped, outcome: 'cancelled', detail: 'authorization_lapsed' });
    }
    if (offered.status === 'unwritten') {
      // Nothing the model wrote, so nothing goes: #ops was paged.
      return end({ ...stopped, detail: 'takeover_unwritten' }, { notice: 'failed' });
    }
    return end(stopped, offered.delivery === 'withheld' ? { notice: 'withheld' } : undefined);
  };

  let onAutoPath = false;
  let autoCreatingAccount = false;
  let signInResume = false;
  let autoHtml = '';
  let autoStreetRequired = false;

  const carry = async (
    handOver: boolean,
    go: (emailCode?: string) => Promise<BrowserUsePlanResult | BrowserUsePlanCheckpoint>,
  ): Promise<PlanRunSummary> => {
    let result: BrowserUsePlanResult | BrowserUsePlanCheckpoint;
    engineRan = true;
    try {
      result = await go();
      if (
        onAutoPath &&
        result.outcome !== 'checkpointed' &&
        result.detail === 'verification_code'
      ) {
        const read = await readFamilyGmailVerification(database, {
          familyId: plan.familyId,
          parentUserId: plan.parentUserId,
          providerHost,
          now,
        });
        if (read.secret) {
          result = await go(read.secret);
        } else {
          const prior = await loadPersistedAuto(database, {
            offerId: plan.offerId,
            familyId: plan.familyId,
          });
          const base = prior?.state ?? freshAutoRun();
          await savePersistedAuto(database, {
            offerId: plan.offerId,
            familyId: plan.familyId,
            parentUserId: plan.parentUserId,
            state: {
              ...base,
              phase: 'awaiting_parent_code',
              parentSaidYes: true,
              actions: base.actions.includes('yes') ? base.actions : ['yes', ...base.actions],
              verifyChannel: 'email',
            },
            required: prior?.required ?? [],
            now,
            releaseClaim: true,
            holdingClaim: true,
          });
          const released = await letBrowserGo(result);
          await recordBrowserUseCost(database, {
            offerId: plan.offerId,
            familyId: plan.familyId,
            sessionCostUsd: released ?? result.sessionCostUsd ?? (result.sessionId ? null : '0'),
            sessionId: result.sessionId,
            now,
            readCost,
          });
          return {
            offerId: plan.offerId,
            outcome: 'awaiting_parent',
            phase: 'awaiting_parent_code',
            notice: 'withheld',
          };
        }
      }
      if (
        onAutoPath &&
        result.outcome !== 'checkpointed' &&
        (result.detail === 'pending_approval' || result.detail === 'account_approved')
      ) {
        const released = await letBrowserGo(result);
        await recordBrowserUseCost(database, {
          offerId: plan.offerId,
          familyId: plan.familyId,
          sessionCostUsd: released ?? result.sessionCostUsd ?? (result.sessionId ? null : '0'),
          sessionId: result.sessionId,
          now,
          readCost,
        });
        const pendingSince =
          typeof result.approvalAtMs === 'number' && result.approvalAtMs > 0
            ? new Date(result.approvalAtMs)
            : null;
        if (result.detail === 'account_approved') {
          await holdApprovedSignIn(database, {
            offerId: plan.offerId,
            familyId: plan.familyId,
            parentUserId: plan.parentUserId,
            now,
            pendingSince,
          });
          return {
            offerId: plan.offerId,
            outcome: 'pending_approval',
            detail: 'pending_approval',
            notice: 'withheld',
          };
        }
        const notice = await parkPendingApproval(
          database,
          {
            offerId: plan.offerId,
            familyId: plan.familyId,
            parentUserId: plan.parentUserId,
            childFirstName: identity?.childFirstName ?? null,
            activityLabel: choices[0]?.label ?? null,
            registrationUrl: allowed.ok ? allowed.href : plan.registrationUrl,
            now,
            pendingSince,
          },
          { transport: deps.transport ?? null },
        );
        return {
          offerId: plan.offerId,
          outcome: 'pending_approval',
          detail: 'pending_approval',
          notice: notice === 'sent' ? 'sent' : notice === 'failed' ? 'failed' : 'withheld',
        };
      }
      if (
        onAutoPath &&
        autoCreatingAccount &&
        result.outcome !== 'checkpointed' &&
        result.detail === 'captcha'
      ) {
        const language = await readParentLanguage(database, {
          familyId: plan.familyId,
          parentUserId: plan.parentUserId,
        });
        const bubble = await (deps.accountLinkWrite ?? writeAccountLink)(() => defaultAskClient(), {
          language,
          kind: 'create',
        });
        const prior = await loadPersistedAuto(database, {
          offerId: plan.offerId,
          familyId: plan.familyId,
        });
        const base = prior?.state ?? freshAutoRun();
        const actions: typeof base.actions = base.actions.includes('yes')
          ? [...base.actions]
          : ['yes', ...base.actions];
        if (bubble && !actions.includes('account_link')) actions.push('account_link');
        await savePersistedAuto(database, {
          offerId: plan.offerId,
          familyId: plan.familyId,
          parentUserId: plan.parentUserId,
          state: {
            ...base,
            phase: 'awaiting_parent_account',
            parentSaidYes: true,
            accountLinkSent: bubble !== null || base.accountLinkSent,
            actions,
            captcha: result.captcha ?? base.captcha,
          },
          required: prior?.required ?? [],
          now,
          releaseClaim: true,
          holdingClaim: true,
        });
        const released = await letBrowserGo(result);
        await recordBrowserUseCost(database, {
          offerId: plan.offerId,
          familyId: plan.familyId,
          sessionCostUsd: released ?? result.sessionCostUsd ?? (result.sessionId ? null : '0'),
          sessionId: result.sessionId,
          now,
          readCost,
        });
        const pageUrl = allowed.ok ? allowed.href : null;
        if (!bubble || !deps.transport || !pageUrl) {
          await pageOps(database, {
            site: 'registration_walkthrough_unwritten',
            facts: {
              reason: !bubble ? 'account_link_unwritten' : 'transport_absent',
            },
            ref: plan.offerId,
          });
          return {
            offerId: plan.offerId,
            outcome: 'awaiting_parent',
            phase: 'awaiting_parent_account',
            notice: 'failed',
          };
        }
        const notice = await deliverSignupBubbles(database, deps.transport, {
          familyId: plan.familyId,
          parentUserId: plan.parentUserId,
          bubbles: [bubble, pageUrl],
          dedupeKey: `signup-account-link:${plan.offerId}`,
          now,
        });
        return {
          offerId: plan.offerId,
          outcome: 'awaiting_parent',
          phase: 'awaiting_parent_account',
          notice,
        };
      }
    } catch (err) {
      console.warn(
        { offerId: plan.offerId, error: err instanceof Error ? err.name : 'unknown' },
        'signup plans: browser use engine threw',
      );
      const ids = err instanceof BrowserUseEngineThrew ? err : null;
      runSessionId = ids?.sessionId ?? runSessionId;
      const reviewStarted = err instanceof PlanEngineThrew && err.reviewStarted;
      if (reviewStarted) reviewMayExist = true;
      // VIL-825. Hardened, a throw once the first run exists, or once its create had left the
      // process, cannot say that run paid nothing. A throw that names no run may still have
      // started one, as for the allowance below.
      const runMayExist =
        ids === null || ids.runId !== null || (err instanceof PlanEngineThrew && err.runAttempted);
      const runMayHavePaid = runMayExist && browserUseSignupHardeningEnabled();
      const charged = paymentMayExist || reviewStarted || runMayHavePaid ? 'unknown' : 'nothing';
      // The engine writes the payment row for an ending it returns. It cannot for a throw.
      if (runMayHavePaid) {
        await audit({
          step: 'plan_payment',
          outcome: 'error',
          detail: 'engine_threw',
          amountChargedCents: null,
          confirmed: false,
          host,
        });
      }
      await pageIfReviewMayHavePlaced(charged, 'engine_threw');
      return end({
        outcome: 'error',
        detail: 'engine_threw',
        choiceIndex: null,
        cartTotalCents: null,
        amountChargedCents: null,
        charged,
        confirmationNumber: null,
        liveViewUrl: null,
        holdExpiresAt: null,
        runId: ids?.runId ?? held?.runId ?? null,
        sessionCostUsd: ids?.sessionCostUsd ?? null,
        // A throw that names no session may still have started one: keep its hold. Hardened
        // (VIL-825), so does a run that may exist: what is recorded as a possible charge
        // gives back neither its allowance nor the season sign-up.
        started: ids ? ids.sessionId !== null || ids.runId !== null || runMayHavePaid : true,
      });
    }
    if (result.outcome === 'checkpointed') {
      await savePlanResume(database, {
        offerId: plan.offerId,
        familyId: plan.familyId,
        resume: markTakeoverAllowed(result.resume, handOver),
        letGo: true,
      });
      await audit({ step: 'plan_checkpointed', phase: result.resume.phase, host });
      return { offerId: plan.offerId, outcome: 'checkpointed', phase: result.resume.phase };
    }
    runSessionId = result.sessionId ?? runSessionId;
    const step = takeoverOn ? takeoverPurpose(result.outcome, result.detail) : null;
    // A stop where a charge may exist is reported as it is. A card would replace the `paying`
    // checkpoint that keeps a later sweep from creating a second payment run.
    const mayHandOver = handOver && !paymentMayExist && result.charged === 'nothing';
    if (step && mayHandOver && isTakeoverStop(result)) {
      const handed = await handTakeover(result, step);
      if (handed) return handed;
    }
    if (result.outcome === 'options_mismatch' || result.detail === 'password_rejected') {
      const parked = await parkAndTell(database, plan, result, now, host, deps);
      if (parked) return parked;
    }
    // A run that never started because there is no city login. The same ask as the
    // day-before sweep, when those gates are on. A started run, or one with a live view, ends as it did.
    if (
      result.outcome === 'needs_login' &&
      result.detail === 'no_provider_session' &&
      result.charged === 'nothing' &&
      result.liveViewUrl === null &&
      result.runId === null &&
      result.sessionId === null
    ) {
      const asked = await askParentForSavedLogin(
        database,
        plan,
        now,
        providerHost,
        deps,
        allowanceHeld,
      );
      if (asked) return asked;
    }
    await pageIfReviewMayHavePlaced(result.charged, result.detail);
    // The engine kept this browser only for a link that did not go, and a captcha's live view
    // never goes in a text whatever the outcome reads. Scoped to takeover steps: a checkout
    // hand-off such as `payment_off` also reads false here and keeps its live view.
    const keptOnlyForLink =
      step !== null &&
      result.liveViewUrl !== null &&
      (step === 'captcha' || !parentTakesOverLiveView(result.outcome, result.detail));
    const ending = keptOnlyForLink
      ? {
          ...result,
          liveViewUrl: null,
          holdExpiresAt: null,
          sessionCostUsd: (await letBrowserGo(result)) ?? result.sessionCostUsd,
        }
      : result;
    const completed = result.outcome === 'completed' && result.confirmationNumber !== null;
    return end({
      outcome: result.outcome === 'completed' && !completed ? 'needs_human' : result.outcome,
      detail: result.outcome === 'completed' && !completed ? 'unconfirmed' : result.detail,
      choiceIndex: result.choiceIndex,
      cartTotalCents: result.cartTotalCents,
      amountChargedCents: result.amountChargedCents,
      charged: result.charged,
      confirmationNumber: result.confirmationNumber,
      liveViewUrl: ending.liveViewUrl,
      holdExpiresAt: ending.holdExpiresAt,
      runId: result.runId,
      ...(result.cartDifferences ? { cartDifferences: result.cartDifferences } : {}),
      costUsd: result.costUsd,
      sessionCostUsd: ending.sessionCostUsd,
      ...(result.recordingId
        ? {
            recordingId: result.recordingId,
            recordingAvailable: result.recordingAvailable ?? null,
            recordingReady: result.recordingReady === true,
          }
        : {}),
      started:
        result.sessionId !== null ||
        result.runId !== null ||
        (result.charged === 'unknown' && browserUseSignupHardeningEnabled()),
      openBrowser:
        ending.liveViewUrl === null
          ? null
          : {
              phase: 'signup',
              runId: result.runId,
              sessionId: result.sessionId,
              browserId: result.browserId,
            },
    });
  };
  const onStep: BrowserUsePlanInput['onStep'] = (step) =>
    audit({ ...step, step: `plan_${step.step}`, host });

  // VIL-715. Read before anything may end the plan, so a payment a later sweep picks up
  // still gets its receipt. Whether the row lets the plan go on is decided below.
  const termsRead = await loadSignupTerms(database, {
    offerId: plan.offerId,
    familyId: plan.familyId,
  });
  let approved = termsRead.status === 'read' ? termsRead.row.approved : null;
  // Only a stored approval changes what this run does or says. Without one, flag off, the
  // plan and its notice are today's.
  if (termsRead.status === 'read' && approved) {
    const refreshed = await refreshSignupAgeFit(database, {
      offerId: plan.offerId,
      familyId: plan.familyId,
      childId: plan.childId,
      parentUserId: plan.parentUserId,
      registrationUrl: plan.registrationUrl,
      now,
    });
    bound = refreshed ?? termsRead.row;
    approved = bound.approved;
  }
  // The receipt follows the flag: an approval outliving the flag keeps its checks only.
  // VIL-873. Verified confirmation reads the page even when preflight is off.
  const onConfirmed =
    (approved && registrationPreflightEnabled(plan.familyId)) || signupVerifiedConfirmationEnabled()
      ? async (facts: PlanConfirmedFacts) => {
          receipt = await captureMaskedReceipt(
            { getCdpUrl: facts.getCdpUrl },
            {
              browserId: facts.browserId,
              registrationUrl: plan.registrationUrl,
              waitUntil: facts.waitUntil,
              keep: {
                confirmationNumber: facts.confirmationNumber,
                // A page wrote the class name, and the image goes out as Hale's own.
                className: null,
                amount:
                  facts.amountChargedCents === null
                    ? null
                    : `$${(facts.amountChargedCents / 100).toFixed(2)}`,
              },
            },
          );
          await audit(
            receipt.ok
              ? {
                  step: 'plan_receipt',
                  ok: true,
                  sha256: receipt.receipt.sha256,
                  bytes: receipt.receipt.bytes,
                  kept: receipt.receipt.kept.length,
                  host,
                }
              : { step: 'plan_receipt', ok: false, reason: receipt.reason, host },
          );
        }
      : undefined;

  // VIL-718 · the takeover's link ran out before the parent tapped done, or the parent took the
  // plan back: let the browser go. Nothing retries it. A done that landed while this sweep
  // claimed the plan wins. A lapse already stamped is a sweep that died before its close.
  if (parked && !parked.doneAt) {
    const lapsed =
      parked.lapsedAt !== null ||
      (await lapseTakeover(database, {
        offerId: plan.offerId,
        familyId: plan.familyId,
        loginLinkId: parked.loginLinkId,
        actor: plan.parentUserId,
        after: {
          step: 'plan_takeover_lapsed',
          purpose: parked.purpose,
          round: parked.round,
          host,
        },
        now,
      }));
    if (!lapsed) {
      await letGoOfTakeover(database, { offerId: plan.offerId, familyId: plan.familyId });
      return { offerId: plan.offerId, outcome: 'checkpointed', phase: 'takeover' };
    }
    if (plan.takenBack) return handBack('authorization_lapsed', 'cancelled');
    return endUnfinished(parked.purpose, 'ran_out', { sessionCostUsd: null, charged: 'nothing' });
  }
  // The card may already be charged: read the payment before any check may end the plan.
  if (held?.phase === 'paying') {
    // A payment under way is read and reported; it is never handed to the parent mid-charge.
    return carry(false, () =>
      runner.settlePayment({ resume: held, waitUntil: sweep.waitUntil, onStep, onConfirmed }),
    );
  }
  // An earlier sweep died during the checkout review. What the review did was never read and
  // it may have placed the order, so a charge may exist, whatever the plan's state now.
  if (held?.phase === 'signup' && held.reviewStarted) {
    await pageIfReviewMayHavePlaced('unknown', 'total_unread');
    return end({
      outcome: 'needs_human',
      detail: 'total_unread',
      choiceIndex: null,
      cartTotalCents: null,
      amountChargedCents: null,
      charged: 'unknown',
      confirmationNumber: null,
      liveViewUrl: null,
      holdExpiresAt: null,
    });
  }
  const lapse = plan.takenBack ? 'taken_back' : await planLapse(database, plan);
  if (lapse) {
    console.info({ offerId: plan.offerId, lapse }, 'signup plans: the yes no longer stands');
    return handBack('authorization_lapsed', 'cancelled');
  }
  // VIL-715. A stored approval is enforced whatever the flag says now, so turning the flag
  // off in an incident cannot leave a bound plan payable on its maximum alone. A row code
  // cannot trust, or a plan with none while the flag is on, is handed back unpaid.
  if (
    termsRead.status === 'unreadable' ||
    (approved === null && registrationPreflightEnabled(plan.familyId))
  ) {
    const page = await pageOps(database, {
      site: 'registration_terms_unreadable',
      facts: {},
      ref: plan.offerId,
    });
    console.warn({ offerId: plan.offerId, page }, 'signup plans: no readable approval');
    return handBack('terms_unreadable');
  }
  if (!allowed.ok || !host) return handBack('url_refused');
  if (!plan.alreadyOpen && now.getTime() - plan.opensAt.getTime() > PLAN_MAX_LATE_MS) {
    return held ? handBack('open_window_passed', 'not_open') : handBack('missed_open');
  }
  if (mode === 'parent') return handBack('parent_town');
  const choices = plan.choiceIds.flatMap((id) => plan.sessions.filter((s) => s.id === id));
  if (choices.length !== plan.choiceIds.length) return handBack('choices_gone');
  let identity = await loadSignupIdentity(database, {
    familyId: plan.familyId,
    childId: plan.childId,
    parentUserId: plan.parentUserId,
    now,
  });
  if (!identity) return handBack('missing_detail');
  const providerHost = signupProviderHost(host);
  let granted = await loadPlanConsent(database, {
    familyId: plan.familyId,
    parentUserId: plan.parentUserId,
    messageId: plan.messageId,
    activityKey: plan.activityKey,
    providerHost,
  });
  if (!granted) return handBack('consent_missing');
  // A stored postal code or allergy note the parent did not authorize is not
  // a field this run is prepared to type, and it does not widen the grant.
  const preparedToType = fieldsWithinGrant(planFieldsToType(identity, choices), granted);
  if (typedOutsideGrant(preparedToType, granted)) {
    return handBack('consent_wider');
  }
  if (held === null) {
    const decided = await planAutoRegistration({
      env: process.env,
      database,
      familyId: plan.familyId,
      parentUserId: plan.parentUserId,
      offerId: plan.offerId,
      url: allowed.href,
      now,
      childFirstName: identity.childFirstName,
      sessionLabel: choices[0]?.label ?? null,
      ...(deps.fetchRegistrationPage ? { fetchPage: deps.fetchRegistrationPage } : {}),
      ...(deps.walkthroughWrite ? { write: deps.walkthroughWrite } : {}),
      transport: deps.transport ?? null,
      audit: (after) => audit(after),
    });
    if (decided.action === 'told') {
      return end(
        {
          outcome: 'needs_human',
          detail: 'platform_walkthrough',
          choiceIndex: null,
          cartTotalCents: null,
          amountChargedCents: null,
          charged: 'nothing',
          confirmationNumber: null,
          liveViewUrl: null,
          holdExpiresAt: null,
          started: false,
        },
        { notice: decided.notice },
      );
    }
    onAutoPath = decided.action === 'fill';
    if (decided.action === 'fill') {
      autoHtml = decided.html;
      autoStreetRequired = decided.streetRequired;
    }
  }
  if (onAutoPath && held === null && autoHtml) {
    const autoPersisted = await loadPersistedAuto(database, {
      offerId: plan.offerId,
      familyId: plan.familyId,
    });
    signInResume = autoPersisted?.state.signInResume === true;
    const prepared = await prepareAutoFill(database, {
      familyId: plan.familyId,
      childId: plan.childId,
      parentUserId: plan.parentUserId,
      html: autoHtml,
      streetRequired: autoStreetRequired,
      alreadyApproved: true,
      state: signInResume ? (autoPersisted?.state ?? null) : null,
      messageId: plan.messageId,
      activityKey: plan.activityKey,
      providerHost,
      now,
      offerId: plan.offerId,
    });
    if (prepared.action === 'ask') {
      const language = await readParentLanguage(database, {
        familyId: plan.familyId,
        parentUserId: plan.parentUserId,
      });
      const bubble = await (deps.fieldAskWrite ?? writeFieldAsk)(() => defaultAskClient(), {
        field: prepared.field,
        language,
        ...(prepared.label ? { label: prepared.label } : {}),
      });
      await savePersistedAuto(database, {
        offerId: plan.offerId,
        familyId: plan.familyId,
        parentUserId: plan.parentUserId,
        state: prepared.state,
        required: prepared.required,
        now,
        releaseClaim: true,
        holdingClaim: true,
      });
      if (!bubble || !deps.transport) {
        if (!deps.transport) {
          console.warn({ absent: 'transport' }, 'signup field ask: not sent');
        }
        await pageOps(database, {
          site: 'registration_walkthrough_unwritten',
          facts: { reason: bubble ? 'transport_absent' : 'field_unwritten' },
          ref: plan.offerId,
        });
        return {
          offerId: plan.offerId,
          outcome: 'awaiting_parent',
          phase: 'awaiting_field',
          notice: 'failed',
        };
      }
      const notice = await deliverSignupBubbles(database, deps.transport, {
        familyId: plan.familyId,
        parentUserId: plan.parentUserId,
        bubbles: [bubble],
        dedupeKey: `signup-field:${plan.offerId}:${prepared.field}`,
        now,
      });
      return { offerId: plan.offerId, outcome: 'awaiting_parent', phase: 'awaiting_field', notice };
    }
    if (prepared.action === 'wait') {
      await savePersistedAuto(database, {
        offerId: plan.offerId,
        familyId: plan.familyId,
        parentUserId: plan.parentUserId,
        state: prepared.state,
        required: prepared.required,
        now,
        releaseClaim: true,
        holdingClaim: true,
      });
      return {
        offerId: plan.offerId,
        outcome: 'awaiting_parent',
        phase: 'awaiting_field',
        notice: 'withheld',
      };
    }
    if (prepared.action === 'flag_off') {
      await pageOps(database, {
        site: 'registration_walkthrough_unwritten',
        facts: { reason: 'credentials_flag_off' },
        ref: plan.offerId,
      });
      return end(
        {
          outcome: 'needs_human',
          detail: 'credentials_flag_off',
          choiceIndex: null,
          cartTotalCents: null,
          amountChargedCents: null,
          charged: 'nothing',
          confirmationNumber: null,
          liveViewUrl: null,
          holdExpiresAt: null,
          started: false,
        },
        { notice: 'withheld' },
      );
    }
    if (prepared.action !== 'go') {
      return end(
        {
          outcome: 'needs_human',
          detail: 'platform_walkthrough',
          choiceIndex: null,
          cartTotalCents: null,
          amountChargedCents: null,
          charged: 'nothing',
          confirmationNumber: null,
          liveViewUrl: null,
          holdExpiresAt: null,
          started: false,
        },
        { notice: 'withheld' },
      );
    }
    autoCreatingAccount = prepared.creatingAccount;
    const refreshed = await loadSignupIdentity(database, {
      familyId: plan.familyId,
      childId: plan.childId,
      parentUserId: plan.parentUserId,
      now,
    });
    if (refreshed) identity = refreshed;
    const widened = await loadPlanConsent(database, {
      familyId: plan.familyId,
      parentUserId: plan.parentUserId,
      messageId: plan.messageId,
      activityKey: plan.activityKey,
      providerHost,
    });
    if (widened) granted = widened;
  }
  const sessionRead = await loadProviderSession(database, {
    familyId: plan.familyId,
    parentUserId: plan.parentUserId,
    providerHost,
    now,
  });
  const stored = sessionRead.status === 'ready' ? sessionRead.session : null;
  const sessionForeign = sessionRead.status === 'other_parent';
  const credentialRead = providerCredentialsEnabled()
    ? await readCredentialsForRun(database, {
        familyId: plan.familyId,
        providerHost,
        parentUserId: plan.parentUserId,
        now,
      })
    : { status: 'absent' as const };
  const credentials = credentialRead.status === 'ready' ? credentialRead.credentials : null;
  const credentialsForeign = credentialRead.status === 'other_parent';
  if (sessionForeign || credentialsForeign) {
    const refused =
      sessionForeign && credentialsForeign ? 'both' : sessionForeign ? 'session' : 'credentials';
    await audit({
      step: 'plan_city_login_refused',
      reason: 'other_parent',
      refused,
      host: providerHost,
    });
    console.info(
      { offerId: plan.offerId, refused },
      'signup plans: city login belongs to the other parent',
    );
  }
  // After a takeover the parent is signed in on the browser itself: no saved login is needed,
  // on the sweep that picks the session up or on any sweep that waits on that turn after it.
  // A class already open never reached the day-before login ask. With the credential gates
  // on, this is that same ask, and the plan waits to run again once the parent saves it.
  const askForSavedLogin = () =>
    askParentForSavedLogin(database, plan, now, providerHost, deps, allowanceHeld);
  if (!stored && !credentials && !lastTakeover && !onAutoPath) {
    const asked = await askForSavedLogin();
    if (asked) return asked;
    return handBack('no_provider_session', 'needs_login');
  }
  if (signInResume && !credentials) {
    const asked = await askForSavedLogin();
    if (asked) return asked;
    return handBack('no_provider_session', 'needs_login');
  }
  // VIL-825. An earlier sweep claimed this plan and stored no run's id: a run that nobody can
  // read or cancel may exist. Hardened, no other is created beside it. So too for the turn after
  // a takeover that an earlier sweep set out to start and never stored (VIL-718, VIL-897).
  if (
    plan.resume !== null &&
    (held === null || parked?.queuedAt !== undefined) &&
    browserUseSignupHardeningEnabled()
  ) {
    return handBack('unconfirmed');
  }
  // A saved password is bound into the browser when its run is created, and only a skill
  // sentence clears it from the page, so that browser is never handed over by link. A later
  // sweep cannot see what the run was given, so the first sweep's answer travels on the resume
  // token: a run whose token does not say so, one begun with the link off included, gets none.
  const mayOfferTakeover =
    takeoverOn &&
    (lastTakeover !== null ||
      (held?.phase === 'signup' ? held.takeoverAllowed === true : credentials === null));
  if (takeoverOn && !mayOfferTakeover) {
    console.info(
      { offerId: plan.offerId },
      'signup plans: no takeover link, this run may hold a saved password or began without one',
    );
  }
  if (!held) {
    const reserved = await reserveBrowserUseAllowance(database, {
      offerId: plan.offerId,
      familyId: plan.familyId,
      allowanceUsd: planRunAllowanceUsd(mayOfferTakeover),
      reserveUsd: BROWSER_USE_REGISTRATION_RESERVE_USD,
      now,
    });
    if (!reserved.ok) return handBack('spend_reserve_reached', 'error');
    allowanceHeld = true;
  }

  const cap = deps.checkSpendingCap ?? signupSpendingCap(plan.maxPriceCents);
  const pick = typeof plan.availability?.kind === 'string' ? plan.availability.kind : null;
  const priorCharge = () =>
    priorChargeMayExist(database, {
      familyId: plan.familyId,
      childId: plan.childId,
      activityKey: plan.activityKey,
    });
  // A plan bound to a child with no name on file cannot pass the kid check: an empty name
  // never matches a cart's, so the run stops at the cart as `unread`/`kid`, unpaid.
  const binding: PlanBinding | null = approved
    ? {
        approved,
        childFirstName: identity.childFirstName ?? '',
        siblingFirstNames: await siblingFirstNames(database, plan),
        timeZone: termsTimeZone(host, await parentTimeZone(database, plan.parentUserId)),
        // VIL-871. A plan carried off REGISTRATION_PLAN_RUN_FAMILIES finishes only what was
        // under way: it starts no review and no checkout, free or paid.
        freeCheckoutEnabled:
          registrationFreeCheckoutEnabled(plan.familyId) &&
          registrationPlanRunEnabled(plan.familyId),
        priorChargeNow: priorCharge,
      }
    : null;
  // VIL-825. A waitlist join finishes inside the first run, before the cart check that reads
  // `priorChargeNow`. Hardened, an earlier run that may have charged holds it here too, whenever
  // that became known: the approval's own hold is from the day of the yes.
  const waitlistHeld =
    pick === 'join_waitlist' && browserUseSignupHardeningEnabled() && (await priorCharge());
  // VIL-718. Written before the follow-up run after the parent's done: a sweep that dies before
  // it stores that turn's run leaves this for the next one (above).
  if (parked?.doneAt) {
    await markTakeoverQueued(database, {
      offerId: plan.offerId,
      familyId: plan.familyId,
      loginLinkId: parked.loginLinkId,
      now,
    });
  }
  const engine = autoRegistrationEngineInput(onAutoPath, {
    credentials,
    paymentEnabled:
      binding !== null &&
      browserUseSignupPaymentEnabled(plan.familyId) &&
      registrationPlanRunEnabled(plan.familyId),
    accountCreate: providerAccountCreateEnabled(),
    creatingAccount: autoCreatingAccount,
  });
  const resumeFlags = signInResumeEngineFlags({
    signInResume,
    creatingAccount: autoCreatingAccount,
    hasCredentials: engine.credentials !== null,
    accountCreate: engine.accountCreate,
  });
  const runBinding = onAutoPath && binding ? { ...binding, freeCheckoutEnabled: false } : binding;
  return carry(mayOfferTakeover, (emailCode) =>
    runner.run({
      mode,
      familyId: plan.familyId,
      correlationId: plan.offerId,
      registrationUrl: allowed.href,
      identity,
      fieldsAllowed: granted,
      choices,
      maxPriceCents: plan.maxPriceCents,
      waiverAccepted: onAutoPath
        ? identity.waiverAccepted === true || plan.waiverAccepted
        : plan.waiverAccepted,
      // A card only on an approval bound to the terms read from the page; without one the
      // run stops at checkout as with the switch off, and the parent pays in the live view.
      paymentEnabled: engine.paymentEnabled,
      binding: runBinding,
      credentials: engine.credentials,
      accountCreate: resumeFlags.accountCreate,
      generatedAccount: resumeFlags.generatedAccount,
      generatedAccountSignIn: resumeFlags.generatedAccountSignIn,
      ...(emailCode ? { emailCode } : {}),
      readActivationLink: () =>
        probeFamilyActivationLink(database, {
          familyId: plan.familyId,
          parentUserId: plan.parentUserId,
          providerHost,
          now,
          accountEmail: identity.parentEmail,
        }),
      // A hold stops at checkout for the parent; a waitlist would finish it without them.
      // The auto path does not submit a waitlist either.
      joinWaitlist: onAutoPath
        ? false
        : pick === 'join_waitlist' && !approved?.hold && !waitlistHeld,
      askedStart: askedStartFromAvailability(plan.availability),
      providerSession: stored
        ? {
            storageState: stored.storageState,
            browserUseProfileId: stored.browserUseProfileId,
          }
        : { storageState: { cookies: [], origins: [] }, browserUseProfileId: null },
      confirmCapture: () =>
        stored
          ? providerSessionStill(database, {
              sessionRowId: stored.id,
              parentUserId: stored.parentUserId,
              capturedAt: stored.capturedAt,
            })
          : Promise.resolve(true),
      onProfileCreated: (profileId) =>
        stored
          ? recordBrowserUseProfile(database, {
              sessionRowId: stored.id,
              profileId,
              parentUserId: stored.parentUserId,
              capturedAt: stored.capturedAt,
            })
          : Promise.resolve(true),
      proxyCountryCode: browserUseProxyFor(providerHost),
      checkSpendingCap: (amountCents) =>
        cap(plan.familyId, { amountUsd: amountCents / 100, category: 'registration' }),
      stillAuthorized: async () => {
        const late = (await planTakenBack(database, plan))
          ? 'taken_back'
          : await planLapse(database, plan);
        if (late)
          console.info(
            { offerId: plan.offerId, lapse: late },
            'signup plans: yes lapsed before payment',
          );
        return late === null;
      },
      onStep,
      onConfirmed,
      // A takeover token's run is over: the parent's done picks up its session instead.
      resume: parked ? null : held,
      takeover: mayOfferTakeover,
      takeoverResume: parked?.doneAt
        ? {
            sessionId: parked.sessionId,
            browserId: parked.browserId,
            purpose: parked.purpose,
            round: parked.round,
          }
        : null,
      waitUntil: sweep.waitUntil,
      onCheckpoint: async (resume) => {
        const saved = await savePlanResume(database, {
          offerId: plan.offerId,
          familyId: plan.familyId,
          resume: markTakeoverAllowed(resume, mayOfferTakeover),
          letGo: false,
        });
        if (saved && resume.phase === 'paying') paymentMayExist = true;
        // The engine starts the review whatever this write answers.
        if (resume.phase === 'signup' && resume.reviewStarted) reviewMayExist = true;
        return saved;
      },
    }),
  );
}

/** The first sweep's answer, kept for every later one: this run may be handed over by link. */
function markTakeoverAllowed(resume: PlanResumeToken, allowed: boolean): PlanResumeToken {
  return allowed && resume.phase === 'signup' ? { ...resume, takeoverAllowed: true } : resume;
}

/** The URL's host, or the text itself when it does not parse. Never throws. */
function hostnameOr(url: string): string {
  try {
    return signupProviderHost(new URL(url).hostname);
  } catch {
    return url;
  }
}

function askedStartFromAvailability(availability: Record<string, unknown> | null): string | null {
  if (!availability) return null;
  if (
    availability.kind === 'take_option' &&
    availability.choice &&
    typeof availability.choice === 'object'
  ) {
    const starts = (availability.choice as { starts_at?: unknown }).starts_at;
    if (typeof starts === 'string' && starts.trim()) return starts;
  }
  return typeof availability.askedStart === 'string' ? availability.askedStart : null;
}

/** The credential gates the login ask already lives behind. Any one off leaves the hand-back as it was. */
function savedLoginAskEnabled(familyId: string): boolean {
  return (
    providerCredentialsEnabled() &&
    authorizedSignupEnabled(familyId) &&
    registrationPlanRunEnabled(familyId) &&
    paymentHandoffEnabled(familyId)
  );
}

/**
 * The day-before login ask, for a plan that stopped because it has no city login.
 * Null when a gate is off, an ops stop is on, or the ask did not go: the caller keeps
 * today's hand-back. One `login_ask` row per offer, so a later sweep does not send another.
 * A sent ask parks the plan; saving the login clears that wait and the next sweep runs it.
 */
async function askParentForSavedLogin(
  database: Database,
  plan: ClaimedPlan,
  now: Date,
  providerHost: string,
  deps: PlanRunDeps,
  allowanceHeld: boolean,
): Promise<PlanRunSummary | null> {
  if (!savedLoginAskEnabled(plan.familyId)) return null;
  if (await planOpsStopped(database, plan)) return null;
  if (!(await hasPlanNotice(database, plan.offerId, 'login_ask'))) {
    const opensAt = noticeOpensAt(
      plan.opensAt,
      await parentTimeZone(database, plan.parentUserId),
      plan.registrationUrl,
      providerHost,
    );
    const cardOpen = plan.opensAt.getTime() > loginLinkExpiresAt(now).getTime() ? opensAt : null;
    const sessionLabel = firstChoiceLabel(plan.sessions, plan.choiceIds);
    const sent = await deliverRecordedPrepNotice(
      database,
      {
        familyId: plan.familyId,
        parentUserId: plan.parentUserId,
        offerId: plan.offerId,
        providerHost,
        kind: 'login_ask',
        carriesCard: true,
        now,
        facts: {
          kind: 'login_ask',
          childFirstName: await childFirstName(database, {
            familyId: plan.familyId,
            childId: plan.childId,
          }),
          opensAt,
          host: providerHost,
          language: await readParentLanguage(database, {
            familyId: plan.familyId,
            parentUserId: plan.parentUserId,
          }),
          sessionLabel,
          loginCard: { sessionLabel, opensAt: cardOpen },
          ...((await someOfferHasTerms(database, {
            familyId: plan.familyId,
            offerIds: [plan.offerId],
          }))
            ? { labelsFromPage: true }
            : {}),
        },
      },
      deps.prep ?? signupPlanPrepDepsFromEnv(database),
    );
    if (sent !== 'sent') return null;
  }
  const parked = await parkUnlessOpsStopped(database, {
    offerId: plan.offerId,
    familyId: plan.familyId,
    availability: { kind: 'needs_login' },
    now,
  });
  if (parked === 'ops_stopped') return null;
  if (allowanceHeld) {
    await recordBrowserUseCost(database, {
      offerId: plan.offerId,
      familyId: plan.familyId,
      sessionCostUsd: '0',
      sessionId: null,
      now,
      readCost: browserUseSessionCostReader(deps.readSessionCost),
    });
  }
  await writePlanAudit(database, {
    familyId: plan.familyId,
    actor: plan.parentUserId,
    offerId: plan.offerId,
    after: { step: 'plan_parked', kind: 'needs_login', host: providerHost },
  });
  return {
    offerId: plan.offerId,
    outcome: 'needs_login',
    detail: 'no_provider_session',
    notice: 'sent',
  };
}

/** Null when an ops stop is on the plan: nothing was parked and the parent was asked nothing. */
async function parkAndTell(
  database: Database,
  plan: ClaimedPlan,
  result: BrowserUsePlanResult,
  now: Date,
  host: string | null,
  deps: PlanRunDeps,
): Promise<PlanRunSummary | null> {
  const passwordRejected = result.detail === 'password_rejected';
  if (passwordRejected) {
    await markCredentialsStale(database, {
      familyId: plan.familyId,
      providerHost: host ?? signupProviderHost(new URL(plan.registrationUrl).hostname),
      now,
    });
  }
  // The card names the open only while it is still ahead for the card's whole life; the
  // run has usually reached the open by now, so the card is for finishing the session.
  const storedZone = await parentTimeZone(database, plan.parentUserId);
  const hostName = host ?? signupProviderHost(new URL(plan.registrationUrl).hostname);
  const opensLocal = noticeOpensAt(plan.opensAt, storedZone, plan.registrationUrl, hostName);
  const loginCard = passwordRejected
    ? {
        sessionLabel: firstChoiceLabel(plan.sessions, plan.choiceIds),
        opensAt: plan.opensAt.getTime() > loginLinkExpiresAt(now).getTime() ? opensLocal : null,
      }
    : null;
  const parked = await parkUnlessOpsStopped(database, {
    offerId: plan.offerId,
    familyId: plan.familyId,
    availability: passwordRejected
      ? { kind: 'password_rejected' }
      : {
          kind: 'options_mismatch',
          choices: result.siteChoices ?? [],
          askedStart: plan.sessions[0]?.label ?? null,
        },
    now,
  });
  if (parked === 'ops_stopped') return null;
  await recordBrowserUseCost(database, {
    offerId: plan.offerId,
    familyId: plan.familyId,
    sessionCostUsd: result.sessionCostUsd,
    sessionId: result.sessionId,
    now,
    readCost: browserUseSessionCostReader(deps.readSessionCost),
  });
  const kind: PlanNoticeKind = passwordRejected ? 'password_rejected' : 'options_mismatch';
  const facts = {
    kind,
    childFirstName: await childFirstName(database, {
      familyId: plan.familyId,
      childId: plan.childId,
    }),
    opensAt: opensLocal,
    host: hostName,
    language: await readParentLanguage(database, {
      familyId: plan.familyId,
      parentUserId: plan.parentUserId,
    }),
    passwordRejectionMessage: result.passwordRejectionMessage ?? null,
    passwordRule: result.passwordRule ?? null,
    siteChoices: result.siteChoices ?? [],
    askedStart: plan.sessions[0]?.label ?? null,
    loginCard,
    ...((await someOfferHasTerms(database, { familyId: plan.familyId, offerIds: [plan.offerId] }))
      ? { labelsFromPage: true }
      : {}),
  };
  const sent = await sendSignupPlanNotice(
    database,
    {
      familyId: plan.familyId,
      parentUserId: plan.parentUserId,
      offerId: plan.offerId,
      providerHost: host ?? signupProviderHost(new URL(plan.registrationUrl).hostname),
      kind,
      facts,
      mintLink: loginCard
        ? (card) =>
            mintFreshLoginLink(database, {
              familyId: plan.familyId,
              parentUserId: plan.parentUserId,
              offerId: plan.offerId,
              providerHost: host ?? signupProviderHost(new URL(plan.registrationUrl).hostname),
              purpose: { kind: 'password_rejected', ...loginCard, card },
              now,
            })
        : undefined,
      linkAfter: 0,
      now,
    },
    deps.prep ?? signupPlanPrepDepsFromEnv(database),
  );
  await writePlanAudit(database, {
    familyId: plan.familyId,
    actor: plan.parentUserId,
    offerId: plan.offerId,
    after: { step: 'plan_parked', kind, host },
  });
  return {
    offerId: plan.offerId,
    outcome: result.outcome,
    detail: result.detail,
    notice: sent ? 'sent' : 'failed',
  };
}
