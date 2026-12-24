import { presentUntrusted } from '@hale/agent';
import type { AuthorizedSignupPlanResume } from '@hale/db';
import { isEnabled } from '@hale/flags';
import { withoutActivationLink } from '../auto-registration/activation-link';
import { openResolvedActivationLink } from '../auto-registration/activation-open';
import { activationFollowBindings } from '../auto-registration/generated-sign-in';
import { withPaymentHandoffBrowser } from '../payment-handoff/flag';
import { takeoverLinkEnabled } from '../takeover/flag';
import { type TakeoverPurpose, takeoverPurpose } from '../takeover/purpose';
import { chargesNothing, compareCart, hasUnstatedPrice } from '../terms/cart';
import type { CartDifference, CartRead, SignupTermsApproved } from '../terms/types';
import { type CartWitness, witnessCart } from './cart-witness';
import { BrowserUseApiError } from './client';
import {
  type BrowserTracker,
  type BrowserUseEngineDeps,
  type BrowserUseEngineDetail,
  type BrowserUseEngineOutcome,
  BrowserUseEngineThrew,
  type BrowserUseSignupInput,
  type BrowserUseSignupResult,
  CHECKOUT_KEEP_ALIVE_SECONDS,
  DEFAULT_CART_HOLD_MINUTES,
  PAYMENT_RUN_MAX_COST_USD,
  SIGNUP_RUN_MAX_COST_USD,
  apiErrorDetail,
  ensureProfile,
  failure,
  parentTakesOverLiveView,
  readBrowserUseConfirmation,
  secretBindingsFor,
  settleBrowser,
  signupFacts,
  signupRunModel,
  startGeneratedAccountSignIn,
  stopAndReadCost,
  structuredOutput,
  sumCost,
  taskWithFacts,
  waitForRunUntil,
  withAnswerFormat,
  withControl,
} from './engine';
import { browserUseSignupHardeningEnabled } from './flag';
import {
  BOUND_PLAN_OUTPUT_SCHEMA,
  BOUND_REVIEW_OUTPUT_SCHEMA,
  BROWSER_USE_PAYMENT_OUTPUT_SCHEMA,
  BROWSER_USE_PLAN_OUTPUT_SCHEMA,
  BROWSER_USE_REVIEW_OUTPUT_SCHEMA,
  type BrowserUsePlanDetail,
  type BrowserUseReviewOutput,
  detailForLane,
  parsePaymentOutput,
  parsePlanOutput,
  parseReviewOutput,
  sameProviderHttpsUrl,
  withPasskey,
} from './outcome';
import { type PageWitnessPorts, witnessPage } from './page-witness';
import { type ResumeTurnTracker, resumeSessionRun } from './session-resume';

/**
 * VIL-558 · carries out a parent's day-before plan at the open. One run joins the open
 * the way a punctual parent would (waiting room and queue included), takes the first
 * ranked choice still open, and stops at checkout. Hale's code then checks the cart
 * total against the plan's maximum and the spending cap (rule #7). A read-only review
 * in the same browser then chooses the saved card and stops on the last page before
 * "place order", and Hale's code checks the final total there, tax and fees included,
 * against the maximum and the cap again. Only then does a run pay that exact total, with
 * the card already saved on the parent's own city account. Hale never types a card on
 * this path. A missing saved card, a security code prompt, a final total it cannot read,
 * or a failed check leaves the cart on the live browser for the parent.
 */
export const PLAN_SIGNUP_SKILL = 'browser-use-plan-signup';
export const CHECKOUT_REVIEW_SKILL = 'browser-use-checkout-review';
export const SAVED_CARD_PAYMENT_SKILL = 'browser-use-saved-card-payment';
/** VIL-715 · the addendum a bound run carries: copy the cart's line off the page. */
export const CART_READ_SKILL = 'browser-use-cart-read';
/** VIL-715 · a $0 order: reach its last page and read it, without placing it. */
export const FREE_REVIEW_SKILL = 'browser-use-free-review';
/** VIL-715 · a $0 order: place it, only when the page asks for no payment. */
export const FREE_CHECKOUT_SKILL = 'browser-use-free-checkout';
/** VIL-715 · a class with no stated price: no limit to compare, and the run stops for the parent. */
export const PRICE_UNSTATED_SKILL = 'browser-use-price-unstated';
/** The review chooses and reads; it never places the order. */
export const CHECKOUT_REVIEW_RUN_MAX_COST_USD = 1;
/**
 * The review's own window when checkout is reached at the sweep's end. The 10-minute sweep
 * budget plus this stays inside the route's 800 s.
 */
export const CHECKOUT_REVIEW_MIN_MS = 120_000;
/** VIL-718 · the addendum of a run the parent may take over: the passkey stop, the page left for them. */
export const TAKEOVER_SKILL = 'browser-use-takeover';
/**
 * VIL-718 · the skill for the turn after a takeover: the same plan, from the page the parent
 * left, in the same browser.
 */
export const TAKEOVER_RESUME_SKILL = 'browser-use-takeover-resume';
/** The resumed turn's cap. It may do most of the registration when the wall came early. */
export const TAKEOVER_RESUME_RUN_MAX_COST_USD = 2;

/** VIL-718 · the parent finished a takeover in this session's browser. */
export interface PlanTakeoverResume {
  sessionId: string;
  browserId: string | null;
  purpose: TakeoverPurpose;
  /** Takeovers this plan has asked for so far, the finished one included. */
  round: number;
}

export type PlanEngineOutcome =
  | BrowserUseEngineOutcome
  | 'not_open'
  | 'cancelled'
  /** Assisted mode: the registration is filled on the live browser for the parent to submit. */
  | 'ready_for_parent';

/**
 * Where a plan's run stands when a sweep ends before the run does. A town's queue can
 * outlast one sweep; the run is left going, so the family keeps its place in line, and a
 * later sweep picks it up from here.
 */
export type PlanResumeToken = AuthorizedSignupPlanResume;
export type PlanPayingToken = Extract<PlanResumeToken, { phase: 'paying' }>;

export interface BrowserUsePlanCheckpoint {
  outcome: 'checkpointed';
  resume: PlanResumeToken;
}

export type PlanEngineDetail =
  | BrowserUseEngineDetail
  | BrowserUsePlanDetail
  | 'choice_unreadable'
  | 'no_saved_card'
  | 'security_code'
  | 'spending_cap'
  /** The parent's yes no longer stood at the moment of payment (rule #4). */
  | 'authorization_lapsed'
  /** Assisted mode: the agent said it added to the cart or submitted, which it must never do. */
  | 'submit_boundary'
  /** No final total was read before "place order", or it read below the cart total. */
  | 'total_unread'
  /** The env-only payment kill switch is not exactly `true`: nothing is paid. */
  | 'payment_off'
  /**
   * The checkout review said it placed the order, which it must never do: the card may be
   * charged, for an amount Hale never read. Never `payment_boundary`, which means nothing
   * was paid.
   */
  | 'review_placed_order'
  /** VIL-715 · the cart differs from what the parent approved. Nothing was charged. */
  | 'cart_mismatch'
  /**
   * VIL-825 · hardened, code could not see the browser on one https tab of the registration
   * link's own host before the review or the card. No browser is handed out.
   */
  | 'payee_mismatch'
  /** VIL-715 · the cart matched and the approval says stop here: the parent finishes. */
  | NonNullable<SignupTermsApproved['hold']>;

export type PlanEngineStep =
  | { step: 'checkout'; choiceIndex: number; cartTotalCents: number | null }
  | { step: 'ready'; choiceIndex: number; feeCents: number | null }
  | { step: 'spending_cap'; amountCents: number; ok: boolean }
  | { step: 'cart_check'; stage: 'cart' | 'final'; differences: CartDifference[]; ok: boolean }
  | {
      step: 'final_total';
      checkoutTotalCents: number;
      finalTotalCents: number | null;
      taxCents: number | null;
      feesCents: number | null;
      currency: string | null;
      /** `none` when the final total may be paid; otherwise why the cart went back. */
      detail: PlanEngineDetail;
      ok: boolean;
    }
  | {
      step: 'payment';
      outcome: PlanEngineOutcome;
      detail: PlanEngineDetail;
      amountChargedCents: number | null;
      confirmed: boolean;
    };

/**
 * VIL-715 · the parent's approval, for a run that must stop on any difference from it.
 * Null: a plan from before binding, which runs on its maximum alone and is never paid: its
 * caller turns `paymentEnabled` off (plan/run.ts).
 */
export interface PlanBinding {
  approved: SignupTermsApproved;
  /** The child the cart must name. Never sent to Browser Use from here. */
  childFirstName: string;
  /** The family's other children: a cart name that could be theirs is not this child's. */
  siblingFirstNames: readonly string[];
  /** The portal's zone, else the parent's, for reading the cart's date and time. */
  timeZone: string;
  /** The env-only switch for a $0 order, on for this family. Never arms a paid checkout. */
  freeCheckoutEnabled: boolean;
  /**
   * Whether an earlier run on this class for this child may have charged, read at the moment
   * of asking: one can end with an unknown charge after the yes, and the card must not pay twice.
   */
  priorChargeNow: () => Promise<boolean>;
}

export interface BrowserUsePlanInput
  extends Pick<
    BrowserUseSignupInput,
    | 'correlationId'
    | 'registrationUrl'
    | 'identity'
    | 'fieldsAllowed'
    | 'providerSession'
    | 'confirmCapture'
    | 'onProfileCreated'
    | 'proxyCountryCode'
    | 'credentials'
    | 'accountCreate'
    | 'emailCode'
    | 'readActivationLink'
    | 'activationOpened'
    | 'generatedAccount'
    | 'generatedAccountSignIn'
    | 'joinWaitlist'
    | 'askedStart'
  > {
  /**
   * `auto`: Hale pays with the saved card at the open. `assisted`: Hale only fills, and the
   * parent submits and pays on the live browser (`runBrowserUseAssistedSignup`).
   */
  mode: 'auto' | 'assisted';
  /**
   * The family this run is for. A set PAYMENT_HANDOFF_FAMILIES reads off when this is absent.
   */
  familyId?: string;
  /** The parent's ranked choices, best first. Never empty. */
  choices: BrowserUseSignupInput['session'][];
  maxPriceCents: number;
  /** The parent said Hale may tick the provider's activity waiver. */
  waiverAccepted: boolean;
  /**
   * The env-only payment kill switch (`browserUseSignupPaymentEnabled`). False stops the plan
   * at checkout, before the review and the saved card: the parent pays on the live browser.
   */
  paymentEnabled: boolean;
  /** VIL-715. Undefined or null: no approval is bound to this run. */
  binding?: PlanBinding | null;
  /** Rule #7, on the cart total and again on the final total, before the saved card is used. */
  checkSpendingCap: (amountCents: number) => Promise<{ ok: boolean; reason: string }>;
  /**
   * Rule #4, re-read before the review and again just before the saved card is used: false
   * stops the browser unpaid.
   */
  stillAuthorized: () => Promise<boolean>;
  /** Called once per step so the caller writes one audit row each (rule #6). */
  onStep: (step: PlanEngineStep) => Promise<void>;
  /** Null on the first sweep; the stored token when a later sweep picks the run back up. */
  resume: PlanResumeToken | null;
  /** This sweep's end. A run still going then is checkpointed, never cancelled. */
  waitUntil: Date;
  /**
   * Stores where the run stands: as soon as a run exists, and before a payment run is
   * created, so a sweep the platform kills mid-run is resumed rather than run again.
   * False when the `paying` checkpoint was refused because the plan was taken back first:
   * nothing is paid.
   */
  onCheckpoint: (resume: PlanResumeToken) => Promise<boolean>;
  /**
   * VIL-718 · whether the parent may be handed this run's browser by link. Then a stop for a
   * step only they can do keeps the browser, a captcha included, and the run is told so. Not,
   * and every stop and everything sent is what it was. The sweep says which for each run; a
   * caller that does not has the flag's answer ({@link mayBeTakenOver}).
   */
  takeover?: boolean;
  /**
   * VIL-718 · set only on the sweep after the parent tapped done on a takeover: the run is
   * the next turn of that session, in the browser the parent just used, not a new run.
   */
  takeoverResume?: PlanTakeoverResume | null;
  /**
   * VIL-715 · called once on a confirmed registration, before the browser stops, to capture
   * the masked receipt, with no browser id when the run never reported one. Absent: no
   * receipt. A failure here never changes the outcome.
   */
  onConfirmed?: (facts: PlanConfirmedFacts) => Promise<void>;
}

/** What reading a payment already under way needs: no identity, consent or saved session. */
export interface PlanPaymentInput
  extends Pick<BrowserUsePlanInput, 'onStep' | 'waitUntil' | 'onConfirmed'> {
  resume: PlanPayingToken;
}

/** VIL-715 · what the provider confirmed, while its confirmation page is still open. */
export interface PlanConfirmedFacts {
  browserId: string | null;
  confirmationNumber: string;
  amountChargedCents: number | null;
  choiceIndex: number | null;
  /** This sweep's end: the capture must be over by then. */
  waitUntil: Date;
  /** The browser's CDP address. A credential: never logged, never stored. */
  getCdpUrl: (browserId: string) => Promise<string | null>;
}

/**
 * What this run charged, as the engine knows it. `nothing`: the run stopped before any
 * payment run, or the card was declined. `unknown`: a payment run started, or the review
 * placed the order, and no charged amount was read; never read as zero. Hardened (VIL-825),
 * also a first run nobody read, or one that says it entered payment details. `cents`: the
 * amount the payment run read.
 */
export type PlanCharged = 'nothing' | 'unknown' | { cents: number };

export interface BrowserUsePlanResult extends Omit<BrowserUseSignupResult, 'outcome' | 'detail'> {
  outcome: PlanEngineOutcome;
  detail: PlanEngineDetail;
  /** Index into `choices` of the session in the cart, or null when none was. */
  choiceIndex: number | null;
  /** Set to `nothing` on every result, and only {@link reportPayment} may say otherwise. */
  charged: PlanCharged;
  /** VIL-715 · what differed from the approval, on a `cart_mismatch`. */
  cartDifferences?: CartDifference[];
}

interface PlanTracker extends ResumeTurnTracker {
  /** Set before the checkout review run is created: from then on it may have placed the order. */
  reviewStarted: boolean;
}

/**
 * The plan engine threw. `reviewStarted`: the checkout review may have placed the order.
 * `runAttempted`: the first run's create had left the process, so a run may exist with no id.
 */
export class PlanEngineThrew extends BrowserUseEngineThrew {
  readonly reviewStarted: boolean;
  readonly runAttempted: boolean;
  constructor(
    cause: unknown,
    ids: ConstructorParameters<typeof BrowserUseEngineThrew>[1] & {
      reviewStarted: boolean;
      runAttempted?: boolean;
    },
  ) {
    super(cause, ids);
    this.reviewStarted = ids.reviewStarted;
    this.runAttempted = ids.runAttempted === true;
  }
}

/** Only the slots on the consent grant. Every choice label is a `session` slot. */
export function planFacts(input: BrowserUsePlanInput): Record<string, unknown> {
  const first = input.choices[0];
  if (!first) throw new Error('a plan has at least one choice');
  const {
    session: _first,
    approved_price_cents: _price,
    ...base
  } = signupFacts({
    ...input,
    session: first,
    approvedPriceCents: input.maxPriceCents,
  });
  const labels = input.fieldsAllowed.includes('session');
  const marked = isEnabled('untrusted-field-marking');
  return {
    ...base,
    max_price_cents: priceUnstated(input) ? null : input.maxPriceCents,
    waiver_accepted_by_parent: input.waiverAccepted,
    choices: input.choices.map((choice, rank) => ({
      rank: rank + 1,
      label:
        labels && choice.label.trim()
          ? presentUntrusted(marked, 'web', 'label', choice.label.trim())
          : undefined,
      starts_at: choice.startsAt,
      // On a bound run, a session whose end is its start has no known end. Unbound: as today.
      ends_at: input.binding && choice.endsAt === choice.startsAt ? null : choice.endsAt,
    })),
  };
}

/** VIL-718 · the parent may be handed this run's browser by link. */
export function mayBeTakenOver(input: Pick<BrowserUsePlanInput, 'takeover'>): boolean {
  return input.takeover ?? takeoverLinkEnabled();
}

/** The task of a run the parent may take over carries the takeover addendum. Otherwise today's. */
export async function withTakeover(
  input: Pick<BrowserUsePlanInput, 'takeover'>,
  deps: Pick<BrowserUseEngineDeps, 'loadTask'>,
  task: string,
): Promise<string> {
  return mayBeTakenOver(input) ? `${task}\n\n${await deps.loadTask(TAKEOVER_SKILL)}` : task;
}

/** A run the parent may take over may answer `passkey`. Otherwise today's schema. */
export function takeoverSchema(
  input: Pick<BrowserUsePlanInput, 'takeover'>,
  schema: Record<string, unknown>,
): Record<string, unknown> {
  return mayBeTakenOver(input) ? withPasskey(schema) : schema;
}

/**
 * VIL-718 · the text of the turn after a takeover: the resume skill, then the run's own skill
 * and facts as before, then the answer format. The follow-up run takes the same schema.
 * The parent signed in themselves, so the facts name no credential alias: this turn has no
 * secret bindings to fill one.
 */
export function takeoverResumeText(input: {
  resumeSkill: string;
  runSkill: string;
  facts: Record<string, unknown>;
  purpose: TakeoverPurpose;
  outputSchema: Record<string, unknown>;
}): string {
  const facts = { ...input.facts, credentials: null, takeover_done: input.purpose };
  return withAnswerFormat(
    `${input.resumeSkill.trim()}\n\n${taskWithFacts(input.runSkill, facts)}`,
    input.outputSchema,
  );
}

/**
 * VIL-718 · starts the turn after a takeover on the session the parent used and records it
 * at once, so a sweep that dies after this resumes that run instead of starting another.
 */
export async function queueTakeoverTurn(
  input: Pick<BrowserUsePlanInput, 'onCheckpoint'> & { takeoverResume: PlanTakeoverResume },
  deps: BrowserUseEngineDeps,
  tracker: ResumeTurnTracker,
  text: string,
  outputSchema: Record<string, unknown>,
): Promise<{ ok: true; runId: string } | { ok: false; detail: 'run_cancelled' | 'timeout' }> {
  const resume = input.takeoverResume;
  const queued = await resumeSessionRun(deps, tracker, {
    sessionId: resume.sessionId,
    text,
    maxCostUsd: TAKEOVER_RESUME_RUN_MAX_COST_USD,
    outputSchema,
  });
  if (!queued.ok) return queued;
  await input.onCheckpoint({
    phase: 'signup',
    runId: queued.runId,
    sessionId: resume.sessionId,
    browserId: resume.browserId,
    takeover: { purpose: resume.purpose, round: resume.round },
  });
  return queued;
}

/** The approval holds a session with no stated price, so this run has no limit to compare. */
export function priceUnstated(input: Pick<BrowserUsePlanInput, 'binding'>): boolean {
  return input.binding ? hasUnstatedPrice(input.binding.approved.sessions) : false;
}

/** A task with the no-price addendum when the approval needs it. Otherwise today's task. */
export async function withPriceUnstated(
  input: Pick<BrowserUsePlanInput, 'binding'>,
  deps: Pick<BrowserUseEngineDeps, 'loadTask'>,
  task: string,
): Promise<string> {
  return priceUnstated(input) ? `${task}\n\n${await deps.loadTask(PRICE_UNSTATED_SKILL)}` : task;
}

/** A bound run's task carries the cart-read addendum. An unbound one does not. */
async function boundSkill(
  input: BrowserUsePlanInput,
  deps: BrowserUseEngineDeps,
  skill: string,
): Promise<string> {
  const task = await deps.loadTask(skill);
  if (!input.binding) return withControl(deps, task);
  return withControl(
    deps,
    await withPriceUnstated(input, deps, `${task}\n\n${await deps.loadTask(CART_READ_SKILL)}`),
  );
}

const NOTHING_READ: CartRead = {
  provider_course_id: null,
  session_label: null,
  session_date: null,
  session_time: null,
  participant_first_name: null,
  line_count: null,
  quantity: null,
};

function cartForCompare(
  read: CartRead | null,
  totalCents: number | null,
  taxCents: number | null,
  feesCents: number | null,
  currency: string | null,
) {
  return { ...(read ?? NOTHING_READ), totalCents, taxCents, feesCents, currency };
}

function planResult(
  base: BrowserUseSignupResult,
  outcome: PlanEngineOutcome,
  detail: PlanEngineDetail,
  choiceIndex: number | null,
): BrowserUsePlanResult {
  return { ...base, outcome, detail, choiceIndex, charged: 'nothing' };
}

/**
 * What a dropped signup left at the provider. `succeeded` is a confirmation Hale read.
 * `not_submitted` is a page that is not a confirmation. Anything Hale could not read is
 * `unknown`: a retry then would submit or pay twice.
 */
type DroppedOrder =
  | { kind: 'succeeded'; confirmationNumber: string }
  | { kind: 'not_submitted' }
  | { kind: 'unknown' };

async function readDroppedOrder(
  deps: BrowserUseEngineDeps,
  resume: { runId: string | null; sessionId: string | null; browserId: string | null },
): Promise<DroppedOrder> {
  if (resume.runId) {
    try {
      const summary = await deps.api.getRun(resume.runId);
      const paid = parsePaymentOutput(summary.output);
      if (paid?.outcome === 'paid' && paid.confirmation_number) {
        return { kind: 'succeeded', confirmationNumber: paid.confirmation_number };
      }
    } catch {
      // The run may be gone with the browser. The session page is the next read.
    }
  }
  if (!resume.sessionId) return { kind: 'unknown' };
  try {
    const read = await readBrowserUseConfirmation(
      { sessionId: resume.sessionId, browserId: resume.browserId },
      deps,
    );
    if (read.outcome === 'confirmed' && read.confirmationNumber) {
      return { kind: 'succeeded', confirmationNumber: read.confirmationNumber };
    }
    if (read.outcome === 'not_confirmed') return { kind: 'not_submitted' };
    return { kind: 'unknown' };
  } catch {
    return { kind: 'unknown' };
  }
}

async function reportDroppedOrder(
  input: Pick<BrowserUsePlanInput, 'onStep'>,
  resume: { runId: string | null; sessionId: string | null },
  order: Exclude<DroppedOrder, { kind: 'not_submitted' }>,
): Promise<BrowserUsePlanResult> {
  const ids = { runId: resume.runId, sessionId: resume.sessionId };
  if (order.kind === 'succeeded') {
    return reportPayment(input, {
      ...planResult(failure('needs_human', 'none', ids), 'completed', 'none', null),
      confirmationNumber: order.confirmationNumber,
      liveViewUrl: null,
    });
  }
  return reportPayment(input, {
    ...planResult(failure('needs_human', 'none', ids), 'needs_human', 'unconfirmed', null),
    confirmationNumber: null,
  });
}

export function runBrowserUsePlanSignup(
  input: BrowserUsePlanInput,
  deps: BrowserUseEngineDeps,
): Promise<BrowserUsePlanResult | BrowserUsePlanCheckpoint> {
  return tracked(input, deps, (tracker) => drivePlan(input, deps, tracker));
}

/**
 * A later sweep reads a payment an earlier one started, before any of the plan's checks:
 * the card may already be charged, so its outcome is read and reported, never cancelled
 * unread. Without a stored run id it never pays again.
 */
export function settleBrowserUsePlanPayment(
  input: PlanPaymentInput,
  deps: BrowserUseEngineDeps,
): Promise<BrowserUsePlanResult | BrowserUsePlanCheckpoint> {
  return tracked(input, deps, (tracker) => resumePayment(input, deps, tracker, input.resume));
}

async function tracked(
  input: Pick<BrowserUsePlanInput, 'onConfirmed' | 'waitUntil'> & {
    resume: PlanResumeToken | null;
    registrationUrl?: string;
    correlationId?: string;
  },
  deps: BrowserUseEngineDeps,
  drive: (tracker: PlanTracker) => Promise<BrowserUsePlanResult | BrowserUsePlanCheckpoint>,
): Promise<BrowserUsePlanResult | BrowserUsePlanCheckpoint> {
  const { resume } = input;
  const tracker: PlanTracker = {
    browserId: resume?.browserId ?? null,
    runId: resume?.runId ?? null,
    sessionId: resume?.sessionId ?? null,
    openedAt: deps.now(),
    reviewStarted: false,
    runAttempted: false,
    turnTaken: false,
  };
  let result: BrowserUsePlanResult | BrowserUsePlanCheckpoint;
  try {
    result = await drive(tracker);
  } catch (error) {
    const sessionId = tracker.sessionId ?? null;
    const sessionCostUsd = await stopAndReadCost(
      deps,
      { browserId: tracker.browserId, sessionId, runId: tracker.runId },
      tracker,
    ).catch(() => null);
    throw new PlanEngineThrew(error, {
      runId: tracker.runId ?? null,
      sessionId,
      browserId: tracker.browserId,
      sessionCostUsd,
      reviewStarted: tracker.reviewStarted,
      runAttempted: tracker.runAttempted,
    });
  }
  // The browser holds the family's place in line until a later sweep picks it up.
  if (result.outcome === 'checkpointed') return result;
  if (input.onConfirmed && result.outcome === 'completed' && result.confirmationNumber) {
    await input
      .onConfirmed({
        browserId: tracker.browserId,
        confirmationNumber: result.confirmationNumber,
        amountChargedCents: result.amountChargedCents,
        choiceIndex: result.choiceIndex,
        waitUntil: input.waitUntil,
        getCdpUrl: async (id) => (await deps.api.getBrowser(id)).cdpUrl,
      })
      .catch((err: unknown) => {
        console.warn(
          { error: err instanceof Error ? err.name : 'unknown' },
          'signup plans: receipt capture threw',
        );
      });
  }
  // A handoff keeps the browser. Hardened, that browser is read again here, so a stop
  // that returned before the review (no saved card, payment off, a cart that did not
  // match) still cannot hand the parent a foreign tab. A witness that could not attach
  // leaves the stop as the run decided it: there is no page here to call foreign.
  if (result.liveViewUrl && input.registrationUrl && browserUseSignupHardeningEnabled()) {
    const seen = await witnessPage(witnessPorts(deps), {
      browserId: tracker.browserId,
      registrationUrl: input.registrationUrl,
      reported: null,
    });
    if (
      seen === 'other_host' ||
      seen === 'many_pages' ||
      seen === 'not_https' ||
      seen === 'reported_elsewhere' ||
      seen === 'no_page'
    ) {
      warnUnseen(input.correlationId ?? 'unset', seen);
      result = offPayee(result);
    }
  }
  return settleBrowser(deps, result, tracker);
}

/** Lets go of a checkpointed run: cancels it and stops its browser. Its cost so far, when read. */
export async function releasePlanRun(
  resume: PlanResumeToken,
  deps: BrowserUseEngineDeps,
): Promise<string | null> {
  if (resume.runId) await deps.api.cancelRun(resume.runId).catch(() => undefined);
  return stopAndReadCost(deps, { browserId: resume.browserId, sessionId: resume.sessionId });
}

async function drivePlan(
  input: BrowserUsePlanInput,
  deps: BrowserUseEngineDeps,
  tracker: PlanTracker,
): Promise<BrowserUsePlanResult | BrowserUsePlanCheckpoint> {
  if (input.resume?.phase === 'paying') return resumePayment(input, deps, tracker, input.resume);
  if (input.resume?.phase === 'takeover') {
    // Its run is over: waiting on it again would read the same stop back.
    throw new Error('a takeover is picked back up through takeoverResume');
  }
  // A review that started may already have placed the order. Read it before anything else,
  // and never start another run: a page that is not a confirmation is still unread.
  if (input.resume?.phase === 'signup' && input.resume.reviewStarted && !input.takeoverResume) {
    const order = await readDroppedOrder(deps, input.resume);
    if (order.kind === 'succeeded') {
      return reportDroppedOrder(input, input.resume, order);
    }
    return reportDroppedOrder(input, input.resume, { kind: 'unknown' });
  }
  // VIL-718 · the last takeover this plan asked for, kept on every checkpoint after it.
  const lastTakeover = input.takeoverResume
    ? { purpose: input.takeoverResume.purpose, round: input.takeoverResume.round }
    : input.resume?.takeover;
  const takeoverMark = lastTakeover ? { takeover: lastTakeover } : {};
  const takeover = mayBeTakenOver(input);
  // The same task and answer on a first turn and on one after a takeover: a bound plan's cart
  // is read either way.
  const runSkill = async () =>
    withTakeover(input, deps, await boundSkill(input, deps, PLAN_SIGNUP_SKILL));
  const outputSchema = takeoverSchema(
    input,
    input.binding ? BOUND_PLAN_OUTPUT_SCHEMA : BROWSER_USE_PLAN_OUTPUT_SCHEMA,
  );
  let runId: string | null = input.resume?.runId ?? null;
  // A later sweep picking up a signup whose browser dropped checks the order before any retry.
  const droppedSignup =
    input.resume?.phase === 'signup' && !input.takeoverResume ? input.resume : null;
  let dropRetryLeft = droppedSignup !== null;
  try {
    if (droppedSignup && !runId) {
      const order = await readDroppedOrder(deps, droppedSignup);
      if (order.kind !== 'not_submitted') {
        return reportDroppedOrder(input, droppedSignup, order);
      }
      dropRetryLeft = false;
      runId = null;
      tracker.runId = null;
    }
    if (!runId && input.takeoverResume) {
      const resume = input.takeoverResume;
      // Tracked before anything can throw, so a throw still stops the parent's browser.
      tracker.sessionId = resume.sessionId;
      tracker.browserId = resume.browserId;
      const text = takeoverResumeText({
        resumeSkill: await deps.loadTask(TAKEOVER_RESUME_SKILL),
        runSkill: await runSkill(),
        facts: planFacts(input),
        purpose: resume.purpose,
        outputSchema,
      });
      const queued = await queueTakeoverTurn(
        { ...input, takeoverResume: resume },
        deps,
        tracker,
        text,
        outputSchema,
      );
      if (!queued.ok) {
        const unseen = planResult(
          failure('error', queued.detail, { sessionId: resume.sessionId }),
          'error',
          queued.detail,
          null,
        );
        // VIL-825. Browser Use took the turn and showed no run of it: hardened, one may exist.
        return browserUseSignupHardeningEnabled() ? reportPayment(input, unseen) : unseen;
      }
      runId = queued.runId;
    }
    if (!runId) {
      const profile = await ensureProfile(input, deps);
      if (!profile.ok)
        return planResult(
          failure(profile.outcome, profile.detail),
          profile.outcome,
          profile.detail,
          null,
        );

      const task = taskWithFacts(await runSkill(), planFacts(input));
      tracker.runAttempted = true;
      const run = await deps.api.createRun({
        task,
        outputSchema,
        ...signupRunModel(),
        browserSettings: withPaymentHandoffBrowser(
          {
            profileId: profile.profileId,
            record: false,
            proxyCountryCode: input.proxyCountryCode ?? null,
          },
          input.familyId,
        ),
        keepAlive: CHECKOUT_KEEP_ALIVE_SECONDS,
        agentmail: false,
        maxCostUsd: SIGNUP_RUN_MAX_COST_USD,
        ...(secretBindingsFor(input) ? { secretBindings: secretBindingsFor(input) } : {}),
      });
      runId = run.id;
      tracker.runId = run.id;
      tracker.sessionId = run.sessionId || null;
      await input.onCheckpoint({
        phase: 'signup',
        runId,
        sessionId: tracker.sessionId,
        browserId: null,
      });
    }

    let waited = await waitForRunUntil(deps, runId, input.waitUntil.getTime(), tracker);
    if (waited.kind === 'timeout') {
      return {
        outcome: 'checkpointed',
        resume: {
          phase: 'signup',
          runId,
          sessionId: tracker.sessionId ?? null,
          browserId: tracker.browserId,
          ...takeoverMark,
        },
      };
    }
    if (waited.status === 'failed' || waited.status === 'cancelled') {
      if (dropRetryLeft && droppedSignup) {
        dropRetryLeft = false;
        const order = await readDroppedOrder(deps, {
          runId,
          sessionId: tracker.sessionId ?? droppedSignup.sessionId,
          browserId: tracker.browserId ?? droppedSignup.browserId,
        });
        if (order.kind !== 'not_submitted') {
          return reportDroppedOrder(
            input,
            { runId, sessionId: tracker.sessionId ?? droppedSignup.sessionId },
            order,
          );
        }
        // The order did not go through: one new run, then this sweep does not retry again.
        runId = null;
        tracker.runId = null;
      } else {
        const summary = await deps.api.getRun(runId);
        const ids = {
          runId,
          sessionId: summary.sessionId || tracker.sessionId || null,
          costUsd: summary.totalCostUsd,
        };
        const stop = (
          outcome: PlanEngineOutcome,
          detail: PlanEngineDetail,
          choice: number | null = null,
        ) => planResult(failure('error', 'none', ids), outcome, detail, choice);
        const detail = waited.status === 'failed' ? 'run_failed' : 'run_cancelled';
        return browserUseSignupHardeningEnabled()
          ? reportPayment(input, stop('error', detail))
          : stop('error', detail);
      }
    }
    if (!runId) {
      const profile = await ensureProfile(input, deps);
      if (!profile.ok)
        return planResult(
          failure(profile.outcome, profile.detail),
          profile.outcome,
          profile.detail,
          null,
        );
      const task = taskWithFacts(await runSkill(), planFacts(input));
      tracker.runAttempted = true;
      const run = await deps.api.createRun({
        task,
        outputSchema,
        ...signupRunModel(),
        browserSettings: withPaymentHandoffBrowser(
          {
            profileId: profile.profileId,
            record: false,
            proxyCountryCode: input.proxyCountryCode ?? null,
          },
          input.familyId,
        ),
        keepAlive: CHECKOUT_KEEP_ALIVE_SECONDS,
        agentmail: false,
        maxCostUsd: SIGNUP_RUN_MAX_COST_USD,
        ...(secretBindingsFor(input) ? { secretBindings: secretBindingsFor(input) } : {}),
      });
      runId = run.id;
      tracker.runId = run.id;
      tracker.sessionId = run.sessionId || null;
      await input.onCheckpoint({
        phase: 'signup',
        runId,
        sessionId: tracker.sessionId,
        browserId: null,
      });
      waited = await waitForRunUntil(deps, runId, input.waitUntil.getTime(), tracker);
      if (waited.kind === 'timeout') {
        return {
          outcome: 'checkpointed',
          resume: {
            phase: 'signup',
            runId,
            sessionId: tracker.sessionId ?? null,
            browserId: tracker.browserId,
            ...takeoverMark,
          },
        };
      }
    }
    const summary = await deps.api.getRun(runId);
    let ids = {
      runId,
      sessionId: summary.sessionId || tracker.sessionId || null,
      costUsd: summary.totalCostUsd,
    };
    if (ids.sessionId) tracker.sessionId = ids.sessionId;
    const stop = (
      outcome: PlanEngineOutcome,
      detail: PlanEngineDetail,
      choice: number | null = null,
    ) => planResult(failure('error', 'none', ids), outcome, detail, choice);
    // VIL-825. This run works in the parent's signed-in account, which may hold a saved card.
    // Hardened, an ending nobody read, or one that says it entered payment details, is never
    // `nothing`: it is reported as a charge of unknown amount.
    const mayHavePaid = async (detail: PlanEngineDetail) =>
      browserUseSignupHardeningEnabled()
        ? reportPayment(input, stop('error', detail))
        : stop('error', detail);
    if (waited.status === 'failed') return mayHavePaid('run_failed');
    if (waited.status === 'cancelled') return mayHavePaid('run_cancelled');

    // A follow-up after a takeover may still answer in JSON text.
    const parsed = parsePlanOutput(
      lastTakeover ? structuredOutput(summary.output) : summary.output,
    );
    if (!parsed) return mayHavePaid('unreadable_output');
    let output = { ...parsed, detail: detailForLane(parsed.detail, takeover) };
    if (output.payment_details_entered) return mayHavePaid('payment_boundary');
    let live = waited.liveViewUrl;
    let activationFollowed = false;
    let openedLink: string | null = null;
    if (output.outcome === 'needs_human' && output.detail === 'activation_link') {
      const providerHost = new URL(input.registrationUrl).hostname;
      const opened = await openResolvedActivationLink({
        ...(input.readActivationLink ? { read: input.readActivationLink } : {}),
        providerHost,
        browserId: tracker.browserId,
        sleep: deps.sleep,
        now: deps.now,
        ...(deps.openActivationLink ? { open: deps.openActivationLink } : {}),
        getCdpUrl: async (browserId) => (await deps.api.getBrowser(browserId)).cdpUrl ?? null,
      });
      if (!opened.ok && opened.detail === 'account_approved') {
        const held = {
          ...stop('pending_approval', 'account_approved'),
          ...(opened.atMs ? { approvalAtMs: opened.atMs } : {}),
        };
        if (!ids.sessionId) return held;
        const signInText = taskWithFacts(
          await runSkill(),
          planFacts({ ...input, generatedAccountSignIn: true }),
        );
        const started = await startGeneratedAccountSignIn({
          registrationUrl: input.registrationUrl,
          generatedAccount: input.generatedAccount,
          credentials: input.credentials,
          deps,
          tracker,
          sessionId: ids.sessionId,
          task: signInText,
          outputSchema,
          maxCostUsd: SIGNUP_RUN_MAX_COST_USD,
        });
        if (!started.started) return held;
        runId = started.runId;
        tracker.runId = runId;
        const signedWait = await waitForRunUntil(deps, runId, input.waitUntil.getTime(), tracker);
        if (signedWait.kind === 'timeout') {
          await deps.api.cancelRun(runId).catch(() => undefined);
          return held;
        }
        if (signedWait.status === 'failed' || signedWait.status === 'cancelled') return held;
        const signedSummary = await deps.api.getRun(runId);
        ids = {
          runId,
          sessionId: signedSummary.sessionId || ids.sessionId,
          costUsd: sumCost(ids.costUsd, signedSummary.totalCostUsd),
        };
        if (ids.sessionId) tracker.sessionId = ids.sessionId;
        const signedParsed = parsePlanOutput(
          lastTakeover ? structuredOutput(signedSummary.output) : signedSummary.output,
        );
        if (!signedParsed) return held;
        if (signedParsed.payment_details_entered) return mayHavePaid('payment_boundary');
        output = { ...signedParsed, detail: detailForLane(signedParsed.detail, takeover) };
        live = signedWait.liveViewUrl ?? live;
        activationFollowed = true;
      } else if (!opened.ok) {
        if (opened.detail === 'pending_approval') {
          return {
            ...stop('pending_approval', 'pending_approval'),
            ...(opened.atMs ? { approvalAtMs: opened.atMs } : {}),
          };
        }
        return mayHavePaid(opened.detail);
      } else {
        if (!ids.sessionId) return mayHavePaid('activation_link_unopened');
        const text = taskWithFacts(
          await runSkill(),
          planFacts({ ...input, activationOpened: true }),
        );
        const bindings = activationFollowBindings(secretBindingsFor(input));
        const resumed = await resumeSessionRun(deps, tracker, {
          sessionId: ids.sessionId,
          text,
          maxCostUsd: SIGNUP_RUN_MAX_COST_USD,
          outputSchema,
          ...(bindings ? { secretBindings: bindings } : {}),
        });
        if (!resumed.ok) return mayHavePaid(resumed.detail);
        runId = resumed.runId;
        tracker.runId = resumed.runId;
        await input.onCheckpoint({
          phase: 'signup',
          runId,
          sessionId: ids.sessionId,
          browserId: tracker.browserId,
          ...takeoverMark,
        });
        const nextWait = await waitForRunUntil(deps, runId, input.waitUntil.getTime(), tracker);
        if (nextWait.kind === 'timeout') {
          return {
            outcome: 'checkpointed',
            resume: {
              phase: 'signup',
              runId,
              sessionId: tracker.sessionId ?? ids.sessionId,
              browserId: tracker.browserId,
              ...takeoverMark,
            },
          };
        }
        const nextSummary = await deps.api.getRun(runId);
        ids = {
          runId,
          sessionId: nextSummary.sessionId || ids.sessionId,
          costUsd: sumCost(ids.costUsd, nextSummary.totalCostUsd),
        };
        if (ids.sessionId) tracker.sessionId = ids.sessionId;
        if (nextWait.status === 'failed') return mayHavePaid('run_failed');
        if (nextWait.status === 'cancelled') return mayHavePaid('run_cancelled');
        const nextParsed = parsePlanOutput(
          lastTakeover ? structuredOutput(nextSummary.output) : nextSummary.output,
        );
        if (!nextParsed) return mayHavePaid('unreadable_output');
        const next = { ...nextParsed, detail: detailForLane(nextParsed.detail, takeover) };
        if (next.payment_details_entered) return mayHavePaid('payment_boundary');
        if (next.outcome === 'needs_human' && next.detail === 'activation_link') {
          return mayHavePaid('activation_link_timeout');
        }
        output = next;
        live = nextWait.liveViewUrl ?? live;
        activationFollowed = true;
        openedLink = opened.url;
      }
    }
    if (
      activationFollowed &&
      output.outcome === 'needs_login' &&
      output.detail === 'login_wall' &&
      ids.sessionId
    ) {
      const text = taskWithFacts(
        await runSkill(),
        planFacts({ ...input, activationOpened: true, generatedAccountSignIn: true }),
      );
      const started = await startGeneratedAccountSignIn({
        registrationUrl: input.registrationUrl,
        generatedAccount: input.generatedAccount,
        credentials: input.credentials,
        deps,
        tracker,
        sessionId: ids.sessionId,
        task: text,
        outputSchema,
        maxCostUsd: SIGNUP_RUN_MAX_COST_USD,
      });
      if (started.started) {
        runId = started.runId;
        const signedWait = await waitForRunUntil(deps, runId, input.waitUntil.getTime(), tracker);
        if (signedWait.kind === 'timeout') {
          await deps.api.cancelRun(runId).catch(() => undefined);
          if (signedWait.liveViewUrl) live = signedWait.liveViewUrl;
        } else if (signedWait.status !== 'failed' && signedWait.status !== 'cancelled') {
          const signedSummary = await deps.api.getRun(runId);
          ids = {
            runId,
            sessionId: signedSummary.sessionId || ids.sessionId,
            costUsd: sumCost(ids.costUsd, signedSummary.totalCostUsd),
          };
          if (ids.sessionId) tracker.sessionId = ids.sessionId;
          const signedParsed = parsePlanOutput(
            lastTakeover ? structuredOutput(signedSummary.output) : signedSummary.output,
          );
          if (signedParsed?.payment_details_entered) return mayHavePaid('payment_boundary');
          const signed = signedParsed
            ? { ...signedParsed, detail: detailForLane(signedParsed.detail, takeover) }
            : null;
          if (signed?.outcome === 'reached_checkout') {
            output = signed;
            live = signedWait.liveViewUrl ?? live;
          } else if (signedWait.liveViewUrl) {
            live = signedWait.liveViewUrl;
          }
        } else if (signedWait.liveViewUrl) {
          live = signedWait.liveViewUrl;
        }
      }
    }

    if (output.outcome !== 'reached_checkout') {
      const kept = parentTakesOverLiveView(output.outcome, output.detail, takeover) ? live : null;
      return {
        ...stop(output.outcome, output.detail),
        liveViewUrl: kept,
        // VIL-718 · how long the browser stays open for a takeover: the run's keepAlive.
        holdExpiresAt:
          kept && takeover && takeoverPurpose(output.outcome, output.detail)
            ? new Date(deps.now().getTime() + CHECKOUT_KEEP_ALIVE_SECONDS * 1000)
            : null,
        cartTotalCents: output.cart_total_cents,
        passwordRejectionMessage: output.password_rejection_message,
        passwordRule: output.password_rule,
        siteChoices: output.site_choices,
        seatsOpen: output.seats_open,
        fees: output.fees,
      };
    }
    const choiceIndex = output.choice_index;
    if (choiceIndex === null || choiceIndex >= input.choices.length) {
      return { ...stop('needs_human', 'choice_unreadable'), liveViewUrl: null };
    }
    const total = output.cart_total_cents;
    await input.onStep({ step: 'checkout', choiceIndex, cartTotalCents: total });
    if (!live) return stop('error', 'no_live_view', choiceIndex);
    const holdMinutes = Math.min(
      output.hold_minutes ?? DEFAULT_CART_HOLD_MINUTES,
      CHECKOUT_KEEP_ALIVE_SECONDS / 60,
    );
    let sawPayee = false;
    let sawFinal = false;
    let pageCart: CartWitness | null = null;
    if (input.binding && browserUseSignupHardeningEnabled()) {
      pageCart = await witnessCart(witnessPorts(deps), {
        browserId: tracker.browserId,
        registrationUrl: input.registrationUrl,
        reported: withoutActivationLink(output.checkout_url, openedLink ?? ''),
      });
      if (pageCart.host !== 'payee_host') {
        warnUnseen(input.correlationId, pageCart.host);
        return offPayee({
          ...stop('needs_human', 'none', choiceIndex),
          liveViewUrl: live,
          checkoutUrl: withoutActivationLink(
            sameProviderHttpsUrl(output.checkout_url, input.registrationUrl),
            openedLink ?? '',
          ),
          holdExpiresAt: new Date(deps.now().getTime() + holdMinutes * 60_000),
          cartTotalCents: total,
        });
      }
      sawPayee = true;
    }
    const pageRead = pageCart?.treeRead === true ? pageCart : null;
    const shownTotal = pageRead ? pageRead.totalCents : total;
    const checkout: BrowserUsePlanResult = {
      ...stop('needs_human', 'none', choiceIndex),
      liveViewUrl: live,
      checkoutUrl: withoutActivationLink(
        sameProviderHttpsUrl(output.checkout_url, input.registrationUrl),
        openedLink ?? '',
      ),
      holdExpiresAt: new Date(deps.now().getTime() + holdMinutes * 60_000),
      cartTotalCents: shownTotal,
    };
    const bound = input.binding ? (input.binding.approved.sessions[choiceIndex] ?? null) : null;
    if (input.binding) {
      const readCart = pageRead
        ? cartForCompare(
            pageRead.cart,
            pageRead.totalCents,
            pageRead.taxCents,
            pageRead.feesCents,
            pageRead.currency,
          )
        : cartForCompare(output.cart_read, total, null, null, output.cart_currency);
      const differences = bound
        ? compareCart(bound, readCart, input.binding, pageRead ? 'final' : 'cart')
        : (['unread'] as CartDifference[]);
      await input.onStep({
        step: 'cart_check',
        stage: 'cart',
        differences,
        ok: differences.length === 0,
      });
      if (differences.length > 0) {
        return { ...checkout, detail: 'cart_mismatch', cartDifferences: differences };
      }
      // Read first: every hold hands the parent a browser to pay in, and they must hear this.
      const hold = (await input.binding.priorChargeNow())
        ? ('prior_charge_unknown' as const)
        : (input.binding.approved.hold ??
          (priceUnstated(input) ? ('price_unstated' as const) : null));
      if (hold) return { ...checkout, detail: hold };
    }
    const amountCents = shownTotal ?? total;
    if (
      amountCents === null ||
      (!input.binding && (amountCents <= 0 || amountCents > input.maxPriceCents))
    ) {
      return { ...checkout, detail: 'price_change' };
    }
    const free = bound !== null && chargesNothing(bound.amount, amountCents);
    if (!free && !output.saved_card_on_file) return { ...checkout, detail: 'no_saved_card' };
    if (!free && output.security_code_required) return { ...checkout, detail: 'security_code' };
    const cap = await input.checkSpendingCap(amountCents);
    await input.onStep({ step: 'spending_cap', amountCents, ok: cap.ok });
    if (!cap.ok) return { ...checkout, detail: 'spending_cap' };
    if (!(await input.stillAuthorized())) {
      return stop('cancelled', 'authorization_lapsed', choiceIndex);
    }
    // A free order is armed by its own family-scoped switch, and never by the payment one.
    // Hardened, a card needs an approval bound to this cart, whatever the caller armed.
    const paymentArmed =
      !activationFollowed &&
      input.paymentEnabled &&
      (Boolean(input.binding) || !browserUseSignupHardeningEnabled());
    // An activation follow stops on the payment page. It does not review or pay.
    if (
      activationFollowed ||
      !(free ? input.binding?.freeCheckoutEnabled === true : paymentArmed)
    ) {
      return { ...checkout, detail: 'payment_off' };
    }
    if (!ids.sessionId) return checkout;
    if (!sawPayee) {
      const stopped = await payeeStop(input, deps, tracker, checkout, output.checkout_url);
      if (stopped) return stopped;
    }

    await input.onCheckpoint({
      phase: 'signup',
      runId,
      sessionId: ids.sessionId,
      browserId: tracker.browserId,
      reviewStarted: true,
      ...takeoverMark,
    });
    tracker.reviewStarted = true;
    const review = await reviewCheckout(input, deps, tracker, ids.sessionId, free);
    const reviewed: BrowserUsePlanResult = {
      ...checkout,
      liveViewUrl: review.liveViewUrl ?? live,
      costUsd: sumCost(checkout.costUsd, review.costUsd),
    };
    const shownCurrency = pageRead ? pageRead.currency : output.cart_currency;
    const final = finalTotal(review, {
      checkoutTotalCents: amountCents,
      currency: shownCurrency,
      maxPriceCents: input.maxPriceCents,
      free,
    });
    const read = review.kind === 'read' ? review.output : null;
    await input.onStep({
      step: 'final_total',
      checkoutTotalCents: amountCents,
      finalTotalCents: read ? read.total_cents : null,
      taxCents: read ? read.tax_cents : null,
      feesCents: read ? read.fees_cents : null,
      currency: read ? read.currency : null,
      detail: final.ok ? 'none' : final.detail,
      ok: final.ok,
    });
    if (!final.ok) {
      // Only a review answer that was read can rule out a placed order. Placed, or never read,
      // a charge may exist: the browser stays on what the provider now shows, so it can be
      // checked, and the payment row records an amount not known.
      if (review.kind === 'unread' || final.detail === 'review_placed_order') {
        return reportPayment(input, { ...reviewed, detail: final.detail });
      }
      return {
        ...reviewed,
        detail: final.detail,
        cartTotalCents: final.detail === 'price_change' && read ? read.total_cents : total,
      };
    }
    if (input.binding && read) {
      const pageFinal = browserUseSignupHardeningEnabled()
        ? await witnessCart(witnessPorts(deps), {
            browserId: tracker.browserId,
            registrationUrl: input.registrationUrl,
            reported: null,
          })
        : null;
      if (pageFinal && pageFinal.host !== 'payee_host') {
        warnUnseen(input.correlationId, pageFinal.host);
        return offPayee(reviewed);
      }
      if (pageFinal) sawFinal = true;
      const finalRead = pageFinal?.treeRead === true ? pageFinal : null;
      if (
        finalRead &&
        (finalRead.totalCents === null || finalRead.totalCents !== read.total_cents)
      ) {
        return { ...reviewed, detail: 'total_unread', cartTotalCents: finalRead.totalCents };
      }
      const compared = finalRead
        ? cartForCompare(
            finalRead.cart,
            finalRead.totalCents,
            finalRead.taxCents,
            finalRead.feesCents,
            finalRead.currency,
          )
        : cartForCompare(
            read.cart_read,
            read.total_cents,
            read.tax_cents,
            read.fees_cents,
            read.currency,
          );
      const differences = bound
        ? compareCart(bound, compared, input.binding, 'final')
        : (['unread'] as CartDifference[]);
      await input.onStep({
        step: 'cart_check',
        stage: 'final',
        differences,
        ok: differences.length === 0,
      });
      if (differences.length > 0) {
        return {
          ...reviewed,
          detail: 'cart_mismatch',
          cartDifferences: differences,
          cartTotalCents: finalRead ? finalRead.totalCents : read.total_cents,
        };
      }
    }
    const finalCap = await input.checkSpendingCap(final.totalCents);
    await input.onStep({ step: 'spending_cap', amountCents: final.totalCents, ok: finalCap.ok });
    if (!finalCap.ok) {
      return { ...reviewed, detail: 'spending_cap', cartTotalCents: final.totalCents };
    }
    if (!(await input.stillAuthorized())) {
      return {
        ...stop('cancelled', 'authorization_lapsed', choiceIndex),
        costUsd: reviewed.costUsd,
      };
    }
    if (input.binding && (await input.binding.priorChargeNow())) {
      return { ...reviewed, detail: 'prior_charge_unknown', cartTotalCents: final.totalCents };
    }
    const ready: BrowserUsePlanResult = { ...reviewed, cartTotalCents: final.totalCents };
    if (!sawFinal) {
      const movedOff = await payeeStop(input, deps, tracker, ready, null);
      if (movedOff) return movedOff;
    }
    return await payWithSavedCard(input, deps, tracker, ready, {
      currency: output.cart_currency,
      free,
      paying: {
        phase: 'paying',
        runId: null,
        sessionId: ids.sessionId,
        browserId: tracker.browserId,
        choiceIndex,
        cartTotalCents: final.totalCents,
        holdExpiresAt: ready.holdExpiresAt?.toISOString() ?? null,
        costUsd: ready.costUsd,
      },
    });
  } catch (error) {
    // A turn queued after a takeover that failed before it was handed back is on the tracker.
    const going = runId ?? tracker.runId ?? null;
    if (going) await deps.api.cancelRun(going).catch(() => undefined);
    if (error instanceof BrowserUseApiError) {
      const detail = apiErrorDetail(error);
      const failed = planResult(
        failure('error', detail, { runId: going, sessionId: tracker.sessionId }),
        'error',
        detail,
        null,
      );
      // Once the review run exists it may have placed the order, as for a throw. Hardened
      // (VIL-825), so may the first run once it exists, or once its create left the process
      // and got no answer: only a 4xx says no run was made. Of a takeover resume (VIL-897) only a
      // 4xx to the follow-up itself, before Browser Use took it, says so.
      const refused = error.status >= 400 && error.status < 500 && !tracker.turnTaken;
      const firstRunMayExist = going !== null || (tracker.runAttempted && !refused);
      return tracker.reviewStarted || (firstRunMayExist && browserUseSignupHardeningEnabled())
        ? reportPayment(input, failed)
        : failed;
    }
    throw error;
  }
}

type CheckoutReview =
  | {
      kind: 'read';
      output: BrowserUseReviewOutput;
      costUsd: string | null;
      liveViewUrl: string | null;
    }
  | {
      kind: 'unread';
      detail: 'timeout' | 'run_failed' | 'unreadable_output' | 'api_error' | 'captcha_solver';
      costUsd: string | null;
      liveViewUrl: string | null;
    };

type FinalTotal = { ok: true; totalCents: number } | { ok: false; detail: PlanEngineDetail };

/**
 * One read-and-select run in the same browser: it chooses the saved card, ticks the waiver
 * only when the parent allowed it, and stops on the last page before "place order" without
 * pressing it. It is told no figure to expect. A run still going at its deadline is
 * cancelled; there is no resume phase for a review, so the cart goes back to the parent.
 */
async function reviewCheckout(
  input: BrowserUsePlanInput,
  deps: BrowserUseEngineDeps,
  tracker: BrowserTracker,
  sessionId: string,
  free: boolean,
): Promise<CheckoutReview> {
  let runId: string | null = null;
  try {
    const run = await deps.api.createRun({
      task: taskWithFacts(
        await boundSkill(input, deps, free ? FREE_REVIEW_SKILL : CHECKOUT_REVIEW_SKILL),
        {
          registration_url: input.registrationUrl,
          waiver_accepted_by_parent: input.waiverAccepted,
        },
      ),
      outputSchema: input.binding ? BOUND_REVIEW_OUTPUT_SCHEMA : BROWSER_USE_REVIEW_OUTPUT_SCHEMA,
      ...signupRunModel(),
      sessionId,
      keepAlive: CHECKOUT_KEEP_ALIVE_SECONDS,
      agentmail: false,
      maxCostUsd: CHECKOUT_REVIEW_RUN_MAX_COST_USD,
    });
    runId = run.id;
    const deadline = Math.max(
      input.waitUntil.getTime(),
      deps.now().getTime() + CHECKOUT_REVIEW_MIN_MS,
    );
    const waited = await waitForRunUntil(deps, run.id, deadline, tracker);
    if (waited.kind === 'timeout') {
      await deps.api.cancelRun(run.id).catch(() => undefined);
      return { kind: 'unread', detail: 'timeout', costUsd: null, liveViewUrl: waited.liveViewUrl };
    }
    const summary = await deps.api.getRun(run.id);
    const seen = { costUsd: summary.totalCostUsd, liveViewUrl: waited.liveViewUrl };
    if (waited.status !== 'completed') return { kind: 'unread', detail: 'run_failed', ...seen };
    const output = parseReviewOutput(summary.output);
    if (!output) return { kind: 'unread', detail: 'unreadable_output', ...seen };
    return { kind: 'read', output, ...seen };
  } catch (error) {
    if (runId) await deps.api.cancelRun(runId).catch(() => undefined);
    if (error instanceof BrowserUseApiError) {
      return { kind: 'unread', detail: apiErrorDetail(error), costUsd: null, liveViewUrl: null };
    }
    throw error;
  }
}

/**
 * Code, not the review agent, decides whether the final total may be paid, and every doubt
 * hands the cart back. Tax and fees only add, so a final below the cart total is a subtotal.
 */
function finalTotal(
  review: CheckoutReview,
  at: {
    checkoutTotalCents: number;
    currency: string | null;
    maxPriceCents: number;
    /** A $0 order: no saved card and no currency, and the total must read exactly 0. */
    free: boolean;
  },
): FinalTotal {
  if (review.kind === 'unread') return { ok: false, detail: review.detail };
  const read = review.output;
  if (read.order_placed) return { ok: false, detail: 'review_placed_order' };
  if (read.outcome !== 'ready_to_place') {
    return { ok: false, detail: read.detail === 'none' ? 'total_unread' : read.detail };
  }
  if (!at.free && !read.saved_card_selected) return { ok: false, detail: 'no_saved_card' };
  const total = read.total_cents;
  if (total === null || total < at.checkoutTotalCents) return { ok: false, detail: 'total_unread' };
  if (at.free) {
    return total === 0 ? { ok: true, totalCents: 0 } : { ok: false, detail: 'price_change' };
  }
  // Two pages that both name no currency are not a match.
  if (read.currency === null || read.currency !== at.currency) {
    return { ok: false, detail: 'currency_unknown' };
  }
  if (total > at.maxPriceCents) return { ok: false, detail: 'price_change' };
  return { ok: true, totalCents: total };
}

/**
 * VIL-825 · hardened, code reads which site the browser is on before the review and again
 * before the card. Off the payee, or not seen, the run stops with no browser handed out:
 * `settleBrowser` stops it, and the notice sends the stored registration link. A hardened run
 * with no bound approval never gets here: it ends `payment_off` first.
 */
async function payeeStop(
  input: BrowserUsePlanInput,
  deps: BrowserUseEngineDeps,
  tracker: BrowserTracker,
  at: BrowserUsePlanResult,
  reported: string | null,
): Promise<BrowserUsePlanResult | null> {
  if (!browserUseSignupHardeningEnabled()) return null;
  const seen = await witnessPage(
    { getCdpUrl: async (id) => (await deps.api.getBrowser(id)).cdpUrl, connect: deps.connect },
    { browserId: tracker.browserId, registrationUrl: input.registrationUrl, reported },
  );
  if (seen === 'payee_host') return null;
  warnUnseen(input.correlationId, seen);
  return offPayee(at);
}

function witnessPorts(deps: BrowserUseEngineDeps): PageWitnessPorts {
  return {
    getCdpUrl: async (id) => (await deps.api.getBrowser(id)).cdpUrl,
    connect: deps.connect,
  };
}

function offPayee(at: BrowserUsePlanResult): BrowserUsePlanResult {
  return {
    ...at,
    detail: 'payee_mismatch',
    liveViewUrl: null,
    checkoutUrl: null,
    holdExpiresAt: null,
  };
}

function warnUnseen(correlationId: string, seen: string): void {
  console.warn({ correlationId, seen }, 'signup plans: the payee was not seen');
}

/**
 * A follow-up run in the same browser places the order once with the card the
 * parent saved on their city account. No card value is sent: the run carries no
 * secret bindings, so it cannot type a card. The `paying` checkpoint is stored before
 * the run is created, so no later sweep ever creates a second one.
 */
async function payWithSavedCard(
  input: BrowserUsePlanInput,
  deps: BrowserUseEngineDeps,
  tracker: BrowserTracker,
  checkout: BrowserUsePlanResult,
  pay: { currency: string | null; free: boolean; paying: PlanPayingToken },
): Promise<BrowserUsePlanResult | BrowserUsePlanCheckpoint> {
  if (!(await input.onCheckpoint(pay.paying))) {
    return {
      ...checkout,
      outcome: 'cancelled',
      detail: 'authorization_lapsed',
      liveViewUrl: null,
      checkoutUrl: null,
      holdExpiresAt: null,
    };
  }
  let run: { id: string };
  try {
    run = await deps.api.createRun({
      task: pay.free
        ? taskWithFacts(await withControl(deps, await deps.loadTask(FREE_CHECKOUT_SKILL)), {
            registration_url: input.registrationUrl,
            waiver_accepted_by_parent: input.waiverAccepted,
          })
        : taskWithFacts(await withControl(deps, await deps.loadTask(SAVED_CARD_PAYMENT_SKILL)), {
            amount_cents: pay.paying.cartTotalCents,
            currency: pay.currency,
            registration_url: input.registrationUrl,
            waiver_accepted_by_parent: input.waiverAccepted,
          }),
      outputSchema: BROWSER_USE_PAYMENT_OUTPUT_SCHEMA,
      ...signupRunModel(),
      sessionId: pay.paying.sessionId,
      keepAlive: CHECKOUT_KEEP_ALIVE_SECONDS,
      agentmail: false,
      maxCostUsd: PAYMENT_RUN_MAX_COST_USD,
    });
  } catch (error) {
    if (error instanceof BrowserUseApiError) {
      return reportPayment(input, {
        ...checkout,
        outcome: 'needs_human',
        detail: apiErrorDetail(error),
        // VIL-825. A payment run nobody saw may be working in this browser: it is not handed on.
        ...(browserUseSignupHardeningEnabled() ? { liveViewUrl: null } : {}),
      });
    }
    throw error;
  }
  const paying = { ...pay.paying, runId: run.id };
  await input.onCheckpoint(paying);
  return awaitPayment(input, deps, tracker, checkout, paying);
}

/** A later sweep picks up a payment. Without a stored run id it never pays again. */
async function resumePayment(
  input: Pick<BrowserUsePlanInput, 'onStep' | 'waitUntil'>,
  deps: BrowserUseEngineDeps,
  tracker: BrowserTracker,
  paying: PlanPayingToken,
): Promise<BrowserUsePlanResult | BrowserUsePlanCheckpoint> {
  const checkout: BrowserUsePlanResult = {
    ...planResult(
      failure('needs_human', 'none', {
        runId: paying.runId,
        sessionId: paying.sessionId,
        costUsd: paying.costUsd,
      }),
      'needs_human',
      'none',
      paying.choiceIndex,
    ),
    cartTotalCents: paying.cartTotalCents,
    holdExpiresAt: paying.holdExpiresAt ? new Date(paying.holdExpiresAt) : null,
  };
  // A sweep died between storing `paying` and storing the run id: a payment run may exist.
  // Read the confirmation before treating that as unread: a finished order is reported,
  // and a page that is not a confirmation still never pays again.
  if (!paying.runId) {
    const order = await readDroppedOrder(deps, paying);
    if (order.kind === 'succeeded') {
      return reportDroppedOrder(input, paying, order);
    }
    return reportPayment(input, { ...checkout, detail: 'unconfirmed' });
  }
  return awaitPayment(input, deps, tracker, checkout, { ...paying, runId: paying.runId });
}

/**
 * The one door for a result where a charge may exist: every payment run's end, a payment
 * whose run id was never stored, a review that placed the order or was never read, and,
 * hardened (VIL-825), a first run that was never read or says it entered payment details. It
 * writes the payment row and says what was charged.
 */
/**
 * VIL-825 · an amount is what was charged only on a registration the provider confirmed. A
 * mismatch, an amount not read, a payment with no confirmation and a decline that names an
 * amount or a confirmation are each of unknown amount; the amount read stays on the result.
 */
function provenCharge(reported: BrowserUsePlanResult): PlanCharged {
  if (reported.outcome === 'completed' && reported.amountChargedCents !== null) {
    return { cents: reported.amountChargedCents };
  }
  const plainDecline =
    reported.detail === 'card_declined' &&
    reported.amountChargedCents === null &&
    reported.confirmationNumber === null;
  return plainDecline ? 'nothing' : 'unknown';
}

async function reportPayment(
  input: Pick<BrowserUsePlanInput, 'onStep'>,
  reported: BrowserUsePlanResult,
): Promise<BrowserUsePlanResult> {
  const charged: PlanCharged = browserUseSignupHardeningEnabled()
    ? provenCharge(reported)
    : reported.amountChargedCents !== null
      ? { cents: reported.amountChargedCents }
      : reported.detail === 'card_declined'
        ? 'nothing'
        : 'unknown';
  const result = { ...reported, charged };
  await input.onStep({
    step: 'payment',
    outcome: result.outcome,
    detail: result.detail,
    amountChargedCents: result.amountChargedCents,
    confirmed: result.confirmationNumber !== null,
  });
  return result;
}

async function awaitPayment(
  input: Pick<BrowserUsePlanInput, 'onStep' | 'waitUntil'>,
  deps: BrowserUseEngineDeps,
  tracker: BrowserTracker,
  checkout: BrowserUsePlanResult,
  paying: PlanPayingToken & { runId: string },
): Promise<BrowserUsePlanResult | BrowserUsePlanCheckpoint> {
  const runId = paying.runId;
  const handsOn = (
    detail: PlanEngineDetail,
    extra: Partial<BrowserUsePlanResult> = {},
  ): Promise<BrowserUsePlanResult> =>
    reportPayment(input, { ...checkout, outcome: 'needs_human', detail, runId, ...extra });
  try {
    const waited = await waitForRunUntil(deps, runId, input.waitUntil.getTime(), tracker);
    if (waited.kind === 'timeout') {
      return {
        outcome: 'checkpointed',
        resume: { ...paying, browserId: tracker.browserId ?? paying.browserId },
      };
    }
    const liveViewUrl = waited.liveViewUrl ?? checkout.liveViewUrl;
    const summary = await deps.api.getRun(runId);
    const costUsd = sumCost(checkout.costUsd, summary.totalCostUsd);
    if (waited.status !== 'completed') {
      const order = await readDroppedOrder(deps, {
        runId,
        sessionId: tracker.sessionId ?? paying.sessionId,
        browserId: tracker.browserId ?? paying.browserId,
      });
      if (order.kind === 'succeeded') {
        return reportDroppedOrder(input, { runId, sessionId: paying.sessionId }, order);
      }
      return handsOn('run_failed', { liveViewUrl, costUsd });
    }
    const output = parsePaymentOutput(summary.output);
    if (!output) return handsOn('unreadable_output', { liveViewUrl, costUsd });
    if (output.outcome === 'paid' && paying.cartTotalCents === 0) {
      // A free order: nothing was due, so a null amount is $0. Only the provider's own
      // confirmation number makes it `completed`.
      const charged = output.amount_charged_cents;
      // VIL-825. Hardened, "nothing was due" is not "nothing was charged" until a $0 is read.
      if (charged === null && browserUseSignupHardeningEnabled()) {
        return handsOn('charge_unverified', {
          liveViewUrl,
          costUsd,
          confirmationNumber: output.confirmation_number,
        });
      }
      if (charged !== null && charged > 0) {
        return handsOn('charge_mismatch', {
          liveViewUrl,
          costUsd,
          amountChargedCents: charged,
          confirmationNumber: output.confirmation_number,
        });
      }
      if (!output.confirmation_number) return handsOn('unconfirmed', { liveViewUrl, costUsd });
      return reportPayment(input, {
        ...checkout,
        outcome: 'completed',
        detail: 'none',
        liveViewUrl: null,
        checkoutUrl: null,
        holdExpiresAt: null,
        confirmationNumber: output.confirmation_number,
        amountChargedCents: 0,
        runId,
        costUsd,
      });
    }
    if (output.outcome === 'paid') {
      const charged = output.amount_charged_cents;
      if (charged !== paying.cartTotalCents) {
        return handsOn(charged === null ? 'charge_unverified' : 'charge_mismatch', {
          liveViewUrl,
          costUsd,
          amountChargedCents: charged,
          confirmationNumber: output.confirmation_number,
        });
      }
      if (!output.confirmation_number) {
        return handsOn('unconfirmed', { liveViewUrl, costUsd, amountChargedCents: charged });
      }
      return reportPayment(input, {
        ...checkout,
        outcome: 'completed',
        detail: 'none',
        liveViewUrl: null,
        checkoutUrl: null,
        holdExpiresAt: null,
        confirmationNumber: output.confirmation_number,
        amountChargedCents: charged,
        runId,
        costUsd,
      });
    }
    if (output.outcome === 'declined') {
      return reportPayment(input, {
        ...checkout,
        outcome: 'payment_not_approved',
        detail: 'card_declined',
        liveViewUrl,
        runId,
        costUsd,
        // VIL-825. A decline that names an amount or a confirmation is not a plain decline.
        ...(browserUseSignupHardeningEnabled()
          ? {
              amountChargedCents: output.amount_charged_cents,
              confirmationNumber: output.confirmation_number,
            }
          : {}),
      });
    }
    return handsOn(output.detail === 'none' ? 'page_error' : output.detail, {
      liveViewUrl,
      costUsd,
    });
  } catch (error) {
    await deps.api.cancelRun(runId).catch(() => undefined);
    if (error instanceof BrowserUseApiError) {
      return handsOn(
        apiErrorDetail(error),
        browserUseSignupHardeningEnabled() ? { liveViewUrl: null } : {},
      );
    }
    throw error;
  }
}
