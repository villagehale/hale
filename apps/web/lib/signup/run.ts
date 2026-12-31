import { type Database, schema } from '@hale/db';
import type { PlanTier } from '@hale/types';
import { and, eq } from 'drizzle-orm';
import { noteRegistrationRunFailed, noteTaskCompleted } from '~/lib/analytics/product-hooks';
import { entitlementsForFamily } from '~/lib/billing/max-entitlements';
import { parentSeasonClock } from '~/lib/channel/family-tz';
import { isParentHeld } from '~/lib/channel/intake/opt-out-hold';
import type { OptOutReader } from '~/lib/channel/intake/opt-out-reader';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { familyOutboundTarget } from '~/lib/channel/linq/family-outbound';
import { isUuid } from '~/lib/channel/mid-activity/claim';
import { createOutboundTransport } from '~/lib/channel/outbound-transport';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { withSignupRunSend } from '~/lib/channel/parent-text-send-gate';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import type { Asked } from '~/lib/channel/router/open-questions';
import { pageOps } from '~/lib/monitoring/failure-page';
import type { RegistrationPageFetch } from '~/lib/registration/page';
import { shownPriceDecision, soleOpenSessionIndex } from './approval';
import type { SignupApprovalAskWriter } from './approval-ask';
import {
  type AskPlace,
  type LiveAsk,
  SIGNUP_ASK_BACK_QUESTION,
  loadLiveAsks,
  stoppedTurn,
  wordsNameAsk,
} from './asks';
import { redactSignupAudit } from './audit';
import { authorizeSignup, consentForProposed } from './authorize';
import { answerParkedAuto } from './auto-registration/answer';
import { prepareAutoFill } from './auto-registration/fill';
import { autoRegistrationEngineInput } from './auto-registration/flag';
import { fieldDecisionHoldState, freshAutoRun } from './auto-registration/flow';
import {
  probeFamilyActivationLink,
  readFamilyGmailVerification,
} from './auto-registration/gmail-inbox';
import { defaultAskClient, writeAccountLink, writeFieldAsk } from './auto-registration/parent-ask';
import {
  ONE_SHOT_SUBMIT_LEASE_MS,
  holdApprovedSignIn,
  parkPendingApproval,
  signInResumeEngineFlags,
} from './auto-registration/pending-approval';
import {
  type FieldDecisionHold,
  type ParkedOffer,
  clearFieldDecisionHold,
  fieldDecisionStillHeld,
  loadFieldDecisionHold,
  loadParkedOffer,
  loadPersistedAuto,
  loadSignupOffer,
  releaseFieldDecisionClaim,
  savePersistedAuto,
} from './auto-registration/persist';
import { handWalkthrough, oneShotAutoRegistration } from './auto-registration/turn';
import type { WalkthroughWriter } from './auto-registration/walkthrough';
import {
  BrowserUseEngineThrew,
  type BrowserUseSignupResult,
  PAYMENT_RUN_MAX_COST_USD,
  SIGNUP_RUN_MAX_COST_USD,
} from './browser-use/engine';
import {
  browserUseSignupEnabled,
  browserUseSignupHardeningEnabled,
  browserUseSignupPaymentEnabled,
} from './browser-use/flag';
import { browserUseProxyFor } from './browser-use/proxy';
import {
  type BrowserUseSignupRunner,
  browserUseSignupRunnerFromEnv,
  remoteProfileDeleterFromEnv,
} from './browser-use/runner';
import {
  deleteProviderSession,
  loadProviderSession,
  portalLoginStillNeeded,
  providerSessionStill,
  recordBrowserUseProfile,
} from './browser-use/vault';
import { bookingConnectors } from './connectors/registry';
import { connectorBookingSlots } from './connectors/slots';
import {
  ensureSignupConsent,
  fieldsPreparedToType,
  signupProviderHost,
  typedOutsideGrant,
} from './consent';
import type { ShareableSignupField } from './consent';
import {
  type SignupConsentReader,
  type SignupConsentReading,
  createSignupConsentReader,
} from './consent-reader';
import { markInboundSignupConsumed } from './consumed';
import { providerAccountCreateEnabled, providerCredentialsEnabled } from './credentials/flag';
import { readCredentialsForRun } from './credentials/store';
import { deliverSignupBubbles } from './deliver-bubbles';
import { type ReportDoor, chooseReportDoor } from './door';
import { signupVerifiedConfirmationEnabled } from './flag';
import { authorizedSignupEnabled } from './flag';
import { type RushSignal, rushOpensAt } from './forms/rush';
import { collapseSignupFact } from './handoff';
import { inspectRegistrationPage } from './inspect';
import { LINK_SPEND_CEILING_CENTS } from './link/client';
import { mintFreshLoginLink } from './login-link/store';
import { answerPendingLoginSave } from './login-save';
import type { SignupLoginSaveReader } from './login-save-reader';
import {
  optOutReadingClearsStop,
  rereadUnreadOptOut,
  unreadOptOutRereadTexts,
} from './opt-out-reread';
import {
  type SignupHelpSeasonFacts,
  type SignupOutcomeFacts,
  type SignupOutcomeWriter,
  createSignupOutcomeWriter,
  outcomeReplies,
} from './outcome-reply';
import { type InfoPackSlot, signupInfoPack } from './pack';
import { namesFacts } from './parent-quote';
import { differentOfferAskedAfterHandoff } from './payment-handoff/asked-after';
import { expiryAskHoldsReply } from './payment-handoff/expiry-ask';
import { paymentHandoffEnabled } from './payment-handoff/flag';
import type { PaymentReplyPorts } from './payment-handoff/reply';
import { openReplyAttempt } from './payment-handoff/store';
import {
  type PlanTurnDeps,
  childFirstName,
  runPlanAsk,
  runPlanTakeBack,
} from './plan/conversation';
import { decideFieldsAfterClaim, sendApprovedAfterLastField } from './plan/fill-ask';
import { signupPendingTurnRecoveryEnabled } from './plan/flag';
import type { PlanPrepWriter } from './plan/prep';
import { bindProviderEmailSender } from './plan/provider-email';
import { untrustedActivityLabel } from './plan/reader';
import { loadPlanConsent } from './plan/store';
import { type BookingConnector, bookingRoute } from './providers';
import { type GroupSignupDelivery, sendSignupToGroup } from './report';
import { reportedSignupPriceCents } from './reported-price';
import type { SignupRuntimeAcquire, SignupRuntimeSkipped } from './runtime/types';
import {
  claimSignupHelpAttempt,
  releaseSignupHelpAttempt,
  signupHelpAttempted,
  signupHelpSeasonFacts,
  signupHelpSlotReleaseEnabled,
} from './signup-help-season';
import {
  type BrowserUseSessionCostRead,
  type PendingSignupOffer,
  type SendStamp,
  armSignupAuthorization,
  askStamp,
  browserUseSessionCostReader,
  loadBusy,
  loadPendingOfferForFamily,
  loadSignupIdentity,
  markOffer,
  recordBrowserUseCost,
  reopenSignupForPrice,
  reserveBrowserUseAllowance,
  retargetPendingPrice,
} from './store';
import { registrationPreflightEnabled } from './terms/flag';
import { someOfferHasTerms } from './terms/store';
import type {
  SignupBrowser,
  SignupIdentity,
  SignupPage,
  SignupSession,
  SignupStopReason,
} from './types';
import { pageUnheardPlan, pageUnwrittenReply } from './unheard';
import { registrationUrlAllowed } from './url';

export interface SignupRunInput {
  familyId: string;
  parentUserId: string;
  body: string;
  inboundChannelMessageId: string | null;
  /** True when this turn is already inside a thread the parent opened. */
  existingThread: boolean;
  now: Date;
  /** The door's opt-out read could not read this text (`ChannelTurn.optOutUnread`). */
  optOutUnread?: boolean;
  /**
   * The unread texts this turn carries. A burst lists each unread member. Absent
   * on a lone turn means this turn's `body` is the one unread text. A burst never
   * falls back to the joined body.
   */
  optOutUnreadBodies?: readonly string[];
  /**
   * How many texts this turn reads as one. Absent or 1 is a lone turn. Two or
   * more means `body` is the joined burst text.
   */
  burstSize?: number;
  /**
   * The parent's open questions on the router's list (`HandlerContext.openQuestions`). One
   * asked after Hale's last text about their sign-up asks takes a bare yes or no instead
   * (VIL-302, `loadLiveAsks`). Absent: no list was read for this turn, and none is ranked.
   */
  openQuestions?: readonly Asked[];
  /**
   * A like, a love, a numbered pick, or a signup poll already resolved the
   * reading. The consent model is not asked again. A tapback or a poll is bound
   * to one offer, including in the group the ask was sent to.
   */
  structuredReading?: SignupConsentReading;
  askSurface?: 'tapback' | 'poll';
  /** Set with `askSurface`: only this offer is read. */
  offerId?: string;
  /** The parent who said yes, when the reply should name them for the other parent. */
  approvedByFirstName?: string | null;
  /**
   * The chat a tapback or a poll arrived in. The price re-ask goes back into it.
   * Absent on a typed turn: the router sends that reply.
   */
  replyTo?: { chatId: string; messageId: string; isGroup: boolean };
}

export interface SignupRunDeps {
  /** Reads whether the parent said to sign up. Undefined uses the reply model. */
  consentReader?: SignupConsentReader;
  /** Writes the parent's reply from the structured outcome. Undefined uses the reply model. */
  outcomeWriter?: SignupOutcomeWriter;
  /** VIL-558 · the day-before plan read and its replies. Undefined uses the reply model. */
  planReader?: PlanTurnDeps['planReader'];
  takeBackReader?: PlanTurnDeps['takeBackReader'];
  planWriter?: PlanTurnDeps['planWriter'];
  mismatchReader?: PlanTurnDeps['mismatchReader'];
  dobReader?: PlanTurnDeps['dobReader'];
  providerEmailWriter?: PlanTurnDeps['providerEmailWriter'];
  sendProviderEmail?: PlanTurnDeps['sendProviderEmail'];
  /** True when this sender holds a group seat that may not authorize a sign-up. */
  declineSeat?: () => Promise<boolean>;
  /** Undefined loads Playwright. Null means the browser is absent. */
  browser?: SignupBrowser | null;
  /**
   * Defaults to `bookingConnectors()`. A connector failure does not fall
   * through to the browser.
   */
  connectors?: readonly BookingConnector[];
  deliverGroup?: (input: GroupSignupDelivery) => Promise<'sent' | 'failed' | 'already_sent'>;
  /** The short "I'm filling it in" bubbles. Absent: nothing is said before the browser. */
  approvalAsk?: SignupApprovalAskWriter;
  /** Sends those bubbles on the thread the parent already opened. */
  announce?: (bubbles: readonly string[]) => Promise<void>;
  /** Clears a typing indicator before the browser run. A miss is logged, never thrown. */
  quiet?: () => Promise<void>;
  /**
   * Where a price re-ask is sent. Absent uses the env outbound transport, and a
   * transport that cannot send is logged rather than dropped.
   */
  transport?: ChannelTransport;
  /**
   * Browser Use engine (T8), used only when BROWSER_USE_SIGNUP_ENABLED is
   * exactly `true`. Undefined builds it from env; null means it is absent, and
   * that absence is returned as `not_configured`.
   */
  browserUseSignup?: BrowserUseSignupRunner | null;
  /**
   * Reads a session's real cost when a terminal run did not report one.
   * Undefined uses the configured Browser Use API. Null never asks.
   */
  readSessionCost?: BrowserUseSessionCostRead | null;
  /**
   * When Browser Use was skipped because the seasonal allowance is spent, the
   * numbers the reply model restates. Production sets this internally.
   */
  signupHelpSeason?: SignupHelpSeasonFacts | null;
  /** Registration page read for the auto-registration lane. Undefined uses the public https fetch. */
  fetchRegistrationPage?: (url: string) => Promise<RegistrationPageFetch>;
  /** Walkthrough writer. Undefined uses the signup-walkthrough skill. An injection tests the link, not the judgement. */
  walkthroughWrite?: WalkthroughWriter;
  /** One question for a field Hale has never seen. Undefined uses the signup-field-ask skill. */
  fieldAskWrite?: typeof writeFieldAsk;
  /** Reads the parent's answer. Undefined uses the signup-field-read skill. */
  fieldAnswerRead?: Parameters<typeof answerParkedAuto>[1]['fieldAnswerRead'];
  /** Whether the parent is signed in. Undefined uses the signup-parent-in-read skill. */
  parentInRead?: Parameters<typeof answerParkedAuto>[1]['parentInRead'];
  /** The bubble before a create-account or sign-in link. Undefined uses the signup-account-link skill. */
  accountLinkWrite?: typeof writeAccountLink;
  /**
   * Reads whether an unclaimed text asks to save or update a pending offer's login.
   * Undefined uses the signup-login-save skill. Tests inject the reading.
   */
  loginSaveReader?: SignupLoginSaveReader;
  /** Writes the login-save line. Undefined uses the signup-provider-notice skill. */
  loginSaveWriter?: PlanPrepWriter;
  /**
   * Re-reads a text the door could not finish. Undefined uses the shared opt-out
   * reader. Tests inject a reader; production does not stub the model's judgment.
   */
  optOutReader?: OptOutReader;
  /**
   * Payment-handoff reply ports. Undefined uses the reply model. Tests inject the
   * reading; production does not stub the model's judgment.
   */
  paymentHandoff?: PaymentReplyPorts;
}

export interface SignupRunResult {
  /** Present when a rush signal handed the sign-up to the parent. */
  rush?: RushHandoff | null;
  claimed: boolean;
  outcome: string;
  reply: string | null;
  /** Separate Linq sends, one bubble each. When set, the handler sends these instead of `reply`. */
  replies?: string[];
  deliverOnThread: boolean;
  /**
   * For the router to bracket the send of the reply on the thread (`askStamp`): the ask it
   * speaks to becomes the one Hale asked this parent last, so their next bare yes or no
   * answers it.
   */
  stamp?: SendStamp;
  /**
   * The planned offer this approved-yes reply is about. The send gate uses it
   * so that reply can claim a start the sweep is about to make.
   */
  offerId?: string;
  /**
   * Set on the Browser Use path. Hale's AI writes the parent message from it;
   * this module has no fixed copy for it. `liveViewUrl` goes to the parent only.
   */
  browserUse?: BrowserUseHandoff;
  /** The turn was claimed and nothing was sent because no acceptable reply was written. */
  unsent?: 'reply_unwritten';
  /**
   * Browser Use path: Hale could not tell whether the yes came 1:1 or in a group, so the
   * reply carried only the public registration link (no pack, no live view).
   */
  withheld?: 'thread_unresolved';
}

export type BrowserUseHandoff =
  | BrowserUseSignupResult
  | {
      outcome: 'error' | 'needs_login';
      detail: 'not_configured' | 'no_provider_session' | 'engine_threw' | 'spend_reserve_reached';
      liveViewUrl: null;
      checkoutUrl: null;
      holdExpiresAt: null;
      cartTotalCents: null;
      confirmationNumber: null;
      opensAt: null;
      amountChargedCents: null;
      /** Set only on engine_threw, from the ids the engine had created. */
      runId: string | null;
      sessionId: string | null;
      costUsd: null;
      sessionCostUsd: string | null;
      browserId: string | null;
      recordingId?: string | null;
      recordingAvailable?: boolean | null;
      recordingReady?: boolean;
    };

const UNCLAIMED: SignupRunResult = {
  claimed: false,
  outcome: 'not_claimed',
  reply: null,
  deliverOnThread: false,
};

/**
 * Parent-authorized booking for anything a parent needs signed up. A connector
 * from the registry runs first when one matches the host. A connector failure
 * returns connector_failed and does not open the browser. Otherwise the sandbox
 * browser opens that provider's own page and follows it until it submits or
 * a page repeats unchanged.
 * Any provider host may take the browser. A rush signal (queue,
 * resident or identity check, timed open-at) hands back with no submit and a
 * `rush` handoff: the open time, the link, and the parent's prefilled info. The browser opens only after the gate accepts one activity, one
 * session, and the price, the result has a door, and
 * a consent row from this yes covers every slot about to be typed or packed.
 */
export async function runAuthorizedSignup(
  database: Database,
  input: SignupRunInput,
  deps: SignupRunDeps = {},
): Promise<SignupRunResult> {
  const result = await runAuthorizedSignupTurn(database, input, deps);
  if (result.claimed && input.inboundChannelMessageId && signupTurnHandled(result)) {
    await markInboundSignupConsumed(database, {
      familyId: input.familyId,
      inboundChannelMessageId: input.inboundChannelMessageId,
      now: input.now,
    });
  }
  return result;
}

/** A reply went out, or the turn meant to send nothing. An unwritten reply stays retryable. */
function signupTurnHandled(result: SignupRunResult): boolean {
  return result.unsent !== 'reply_unwritten';
}

/**
 * A yes already stored the plan and left the field decision unfinished. Only a
 * retry of that authorizing inbound, in the asker's private thread, finishes it.
 * Any later message is read by the plan ask, including a take-back.
 */
async function resumeFieldDecision(
  database: Database,
  input: SignupRunInput,
  deps: SignupRunDeps,
): Promise<SignupRunResult | null> {
  const hold = await loadFieldDecisionHold(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
  });
  if (!hold) return null;
  if ((await yesThread(database, input)) !== 'private') return null;
  if (
    !input.inboundChannelMessageId ||
    input.inboundChannelMessageId !== hold.authorizingMessageId
  ) {
    return null;
  }
  const asked = await decideFieldsAfterClaim(database, input, hold, {
    ...(deps.fetchRegistrationPage ? { fetchRegistrationPage: deps.fetchRegistrationPage } : {}),
    ...(deps.fieldAskWrite ? { fieldAskWrite: deps.fieldAskWrite } : {}),
  });
  if (asked === 'busy') {
    return {
      claimed: true,
      outcome: 'awaiting_parent',
      reply: null,
      deliverOnThread: false,
      unsent: 'reply_unwritten',
    };
  }
  if (asked !== 'no_field') return asked;
  if (
    !(await fieldDecisionStillHeld(database, { offerId: hold.offerId, familyId: input.familyId }))
  ) {
    return {
      claimed: true,
      outcome: 'plan_cancelled',
      reply: null,
      deliverOnThread: false,
    };
  }
  const approved = await sendApprovedAfterLastField(
    database,
    {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      now: input.now,
      ...(deps.planWriter ? { planWriter: deps.planWriter } : {}),
    },
    parkedFromHold(hold),
  );
  if (approved.unsent) {
    await releaseFieldDecisionClaim(database, {
      offerId: hold.offerId,
      familyId: input.familyId,
      now: input.now,
    });
    return approved;
  }
  await clearFieldDecisionHold(database, {
    offerId: hold.offerId,
    familyId: input.familyId,
    now: input.now,
  });
  return approved;
}

function parkedFromHold(hold: FieldDecisionHold): ParkedOffer {
  return {
    offerId: hold.offerId,
    childId: hold.childId,
    parentUserId: hold.parentUserId,
    registrationUrl: hold.registrationUrl,
    providerHost: hold.providerHost,
    activityKey: hold.activityKey,
    activityLabel: hold.activityLabel,
    authorizingMessageId: null,
    authorizedSessionId: null,
    planOpensAt: hold.planOpensAt,
    approvedPriceCents: hold.approvedPriceCents,
    sessions: hold.sessions,
    persisted: { state: fieldDecisionHoldState(), required: [] },
  };
}

async function runAuthorizedSignupTurn(
  database: Database,
  input: SignupRunInput,
  deps: SignupRunDeps = {},
): Promise<SignupRunResult> {
  if (!authorizedSignupEnabled(input.familyId)) return { ...UNCLAIMED, outcome: 'flag_off' };
  const planDeps: PlanTurnDeps = {
    planReader: deps.planReader,
    takeBackReader: deps.takeBackReader,
    planWriter: deps.planWriter,
    mismatchReader: deps.mismatchReader,
    dobReader: deps.dobReader,
    declineSeat: deps.declineSeat,
    providerEmailWriter: deps.providerEmailWriter,
    sendProviderEmail:
      deps.sendProviderEmail ??
      bindProviderEmailSender(database, async (email, who) => {
        const { createGmailEmailSender } = await import('~/lib/integrations/gmail-send-service');
        await createGmailEmailSender(database)(email, who);
      }),
    fetchRegistrationPage: deps.fetchRegistrationPage,
    fieldAskWrite: deps.fieldAskWrite,
  };
  // This parent's asks, newest first, plan and one-shot alike: each is read by its own lane,
  // and a message one ask's reader finds unrelated goes on to the next. No ask left:
  // someone else's.
  const asks = await loadLiveAsks(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    now: input.now,
    openQuestions: input.openQuestions ?? [],
  });
  // A stop is the opt-out's, read at the door before any turn reaches here. A text of theirs
  // the opt-out read could not read may be one, so until it is read it moves none of their
  // asks: this text, as the turn carries it (the door's hold row may not have been written),
  // or an earlier one still held (opt-out-hold.ts). A held parent stays blocked. When only
  // this text is unread, re-read it once; continue only if that reading clearly is not a stop.
  if (asks.length > 0 && (await isParentHeld(database, input.parentUserId))) {
    console.warn(
      {
        outcome: 'signup_opt_out_unread',
        asks: asks.length,
        thisText: input.optOutUnread === true,
        held: true,
      },
      'signup asks: a text of theirs may be an unread stop - no ask moves',
    );
    return { ...UNCLAIMED, outcome: 'opt_out_unread' };
  }
  if (asks.length > 0 && input.optOutUnread === true) {
    const texts = unreadOptOutRereadTexts(input.body, input.optOutUnreadBodies, {
      joinedBurst: (input.burstSize ?? 1) > 1,
    });
    let cleared = texts !== null;
    let fail: string | null = texts === null ? 'uncovered' : null;
    let intent: string | null = null;
    if (texts) {
      for (const text of texts) {
        let reread: Awaited<ReturnType<typeof rereadUnreadOptOut>>;
        try {
          reread = await rereadUnreadOptOut(text, deps.optOutReader);
        } catch {
          cleared = false;
          fail = 'threw';
          break;
        }
        console.info(
          {
            optOutRereadMs: reread.ms,
            intent: reread.reading?.intent ?? null,
            ...(reread.fail ? { fail: reread.fail } : {}),
          },
          'signup: opt-out re-read',
        );
        intent = reread.reading?.intent ?? null;
        if (!optOutReadingClearsStop(reread.reading)) {
          cleared = false;
          fail = reread.fail;
          break;
        }
      }
    }
    if (!cleared) {
      console.warn(
        {
          outcome: 'signup_opt_out_unread',
          asks: asks.length,
          thisText: true,
          ...(fail ? { fail } : { intent }),
        },
        'signup asks: a text of theirs may be an unread stop - no ask moves',
      );
      return { ...UNCLAIMED, outcome: 'opt_out_unread' };
    }
  }
  // A live ask or a parked offer is this parent's. An unclear handoff reading
  // must not take that text, and must not mark the old handoff engaged (VIL-993).
  // The handoff reader sees only this text and the handoff's program, so a plain
  // yes or no can come back as start, try_again, or never_mind. When a different
  // live offer was shown after the handoff's last message, the signup reader
  // takes the text first. The handoff reads it only if that offer finds it unrelated.
  const parkedForHandoff = paymentHandoffEnabled(input.familyId)
    ? await loadParkedOffer(database, {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
      })
    : null;
  const yieldUnclear = asks.length > 0 || parkedForHandoff !== null;
  const claimPaymentHandoff = async () => {
    if (!paymentHandoffEnabled(input.familyId)) return null;
    const handoffInput = {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      body: input.body,
      now: input.now,
      yieldUnclear,
    };
    return deps.paymentHandoff
      ? await (await import('./payment-handoff/reply')).answerPaymentHandoff(
          database,
          handoffInput,
          deps.paymentHandoff,
        )
      : await (await import('./payment-handoff/from-env')).answerPaymentHandoffFromEnv(
          database,
          handoffInput,
        );
  };
  let deferHandoff = false;
  if (paymentHandoffEnabled(input.familyId)) {
    const attempt = await openReplyAttempt(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      now: input.now,
    });
    deferHandoff = attempt
      ? (await differentOfferAskedAfterHandoff(database, {
          attempt,
          offerIds: [
            ...asks.map((ask) => ask.offerId),
            ...(parkedForHandoff ? [parkedForHandoff.offerId] : []),
          ],
        })) || expiryAskHoldsReply(attempt)
      : false;
    if (!deferHandoff) {
      const handoff = await claimPaymentHandoff();
      if (handoff) return handoff;
    }
  }
  const handoffAfterOffer = async (turn: SignupRunResult): Promise<SignupRunResult> => {
    if (!deferHandoff || turn.claimed) return turn;
    return (await claimPaymentHandoff()) ?? turn;
  };
  const parked = await answerParkedAuto(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    body: input.body,
    now: input.now,
    ...(deps.fieldAnswerRead ? { fieldAnswerRead: deps.fieldAnswerRead } : {}),
    ...(deps.parentInRead ? { parentInRead: deps.parentInRead } : {}),
    ...(deps.fieldAskWrite ? { fieldAskWrite: deps.fieldAskWrite } : {}),
    ...(deps.planWriter ? { planWriter: deps.planWriter } : {}),
  });
  if (parked.kind === 'reply') return parked.reply;
  if (parked.kind === 'walkthrough') {
    return handWalkthrough({
      database,
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      offerId: parked.offer.offerId,
      childFirstName: null,
      sessionLabel: parked.offer.activityLabel,
      lane: {
        kind: 'walkthrough',
        platform: 'unknown',
        url: parked.offer.registrationUrl,
        handoff: 'link_follows',
        steps: [],
      },
      ...(deps.walkthroughWrite ? { write: deps.walkthroughWrite } : {}),
      finish: () => finish(database, input, parked.offer.offerId, 'handed_back'),
    });
  }
  if (parked.kind === 'login_card') {
    return sendLoginCard(database, input, parked.offer);
  }
  if (parked.kind === 'browser') {
    if (parked.offer.planOpensAt !== null) {
      return { claimed: true, outcome: 'awaiting_parent', reply: null, deliverOnThread: false };
    }
    return startParkedBrowser(database, input, deps, parked.offer);
  }
  // VIL-715: a registration's terms are the asker's alone, so a yes counts only in their own
  // thread. Elsewhere only a take-back moves an ask (VIL-760); the coach takes any other turn.
  // That holds for every ask, whatever the pre-flight flag says (VIL-682).
  // A tapback or a poll is already tied to one ask message, so it is not held. A typed yes
  // in the group counts only when that ask was sent in the group.
  const structured = input.askSurface === 'tapback' || input.askSurface === 'poll';
  // A retry of the authorizing yes finishes a hold the yes left open. A later
  // message, and any group message, is read below so a take-back still acts and
  // an unrelated question is not swallowed.
  if (!structured) {
    const heldDecision = await resumeFieldDecision(database, input, deps);
    if (heldDecision) return heldDecision;
  }
  if (asks.length > 0 && !structured) {
    const thread = await yesThread(database, input);
    if (thread !== 'private') {
      const inGroup =
        thread === 'group'
          ? asks.filter(
              (ask): ask is Extract<LiveAsk, { lane: 'one_shot' }> =>
                ask.lane === 'one_shot' && ask.offer.askedInGroup,
            )
          : [];
      if (inGroup.length === 0) {
        return handoffAfterOffer(
          await runTakeBackOnly(database, input, deps, planDeps, asks, thread),
        );
      }
      for (const ask of inGroup) {
        const turn = await runOneShotAsk(
          database,
          input,
          deps,
          ask.offer,
          { newest: true, laneNewest: true },
          false,
        );
        if (turn !== 'unrelated') return turn;
      }
      return handoffAfterOffer(
        await runTakeBackOnly(database, input, deps, planDeps, asks, thread),
      );
    }
  }
  if (structured && input.offerId && !asks.some((ask) => ask.offerId === input.offerId)) {
    const offer = await loadPendingOfferForFamily(database, input.familyId, input.offerId);
    if (offer && offer.familyId === input.familyId) {
      const turn = await runOneShotAsk(
        database,
        input,
        deps,
        offer,
        { newest: true, laneNewest: true },
        false,
      );
      if (turn !== 'unrelated') return turn;
    }
  }
  // Flag on: the login-save model reads the turn before a yes/no reader can claim
  // it as unclear. A yes that also mentions the login stays a go-ahead: that
  // reader returns false, and the plan reader still sees the yes.
  const recovered =
    !structured && asks.length > 0 && signupPendingTurnRecoveryEnabled(input.familyId);
  if (recovered) {
    const early = await pendingLoginSaveTurn(database, input, deps, structured);
    if (early) return early;
  }
  const scoped = input.offerId ? asks.filter((ask) => ask.offerId === input.offerId) : asks;
  for (const ask of scoped) {
    const turn =
      ask.lane === 'plan'
        ? await runPlanAsk(database, input, planDeps, ask.plan, ask.place)
        : await runOneShotAsk(
            database,
            input,
            deps,
            ask.offer,
            ask.place,
            asks.some((other) => other !== ask && wordsNameAsk(input.body, other)),
          );
    if (turn !== 'unrelated') {
      // Yes/no readers already left this turn unclaimed. A save-or-update login
      // ask can still mint a link; a yes that also mentions the login never
      // reaches here.
      if (!turn.claimed && !recovered) {
        const saved = await pendingLoginSaveTurn(database, input, deps, structured);
        if (saved) return saved;
      }
      return turn;
    }
  }
  const saved = recovered ? null : await pendingLoginSaveTurn(database, input, deps, structured);
  return handoffAfterOffer(saved ?? UNCLAIMED);
}

/**
 * After the yes/no readers left the turn unclaimed: mint a login link when the
 * parent asked to save or update the pending offer's login. Private thread only.
 */
async function pendingLoginSaveTurn(
  database: Database,
  input: SignupRunInput,
  deps: SignupRunDeps,
  structured: boolean,
): Promise<SignupRunResult | null> {
  if (structured) return null;
  if ((await yesThread(database, input)) !== 'private') return null;
  const saved = await answerPendingLoginSave(
    database,
    {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      body: input.body,
      now: input.now,
      privateThread: true,
    },
    { reader: deps.loginSaveReader, writer: deps.loginSaveWriter },
  );
  if (!saved.handled) return null;
  if ('unsent' in saved) {
    return {
      claimed: true,
      outcome: saved.unsent === 'link_unminted' ? 'link_unminted' : 'login_save',
      reply: null,
      deliverOnThread: false,
      ...(saved.unsent === 'reply_unwritten' ? { unsent: 'reply_unwritten' as const } : {}),
    };
  }
  return {
    claimed: true,
    outcome: 'login_save',
    reply: null,
    replies: saved.replies,
    deliverOnThread: true,
  };
}

/**
 * Outside the asker's own thread: a take-back moves its ask, and anything else is held. A
 * group turn answers none of the 1:1 asks (the router gives it no open questions), so a bare
 * "no" there may answer anyone: in a group only words that name an ask take it back. A
 * thread Hale cannot place leans toward cancelling, so its bare take-back still binds.
 */
async function runTakeBackOnly(
  database: Database,
  input: SignupRunInput,
  deps: SignupRunDeps,
  planDeps: PlanTurnDeps,
  asks: readonly LiveAsk[],
  thread: Exclude<YesThread, 'private'>,
): Promise<SignupRunResult> {
  for (const ask of asks) {
    // Words that name another of their asks are not this one's take-back, and words that
    // name two of them say which neither is: nothing moves, and the coach takes the turn.
    if (asks.some((other) => other !== ask && wordsNameAsk(input.body, other))) {
      if (wordsNameAsk(input.body, ask)) break;
      continue;
    }
    const place = thread === 'group' ? { ...ask.place, newest: false } : ask.place;
    const turn =
      ask.lane === 'plan'
        ? await runPlanTakeBack(database, input, planDeps, ask.plan, place)
        : await declineOneShot(database, input, deps, ask.offer, place);
    if (turn === 'held') break;
    if (turn !== 'unrelated') return turn;
  }
  console.info({ outcome: 'asks_held_for_private' }, 'signup asks: not in their own thread');
  return { ...UNCLAIMED, outcome: 'asks_held_for_private' };
}

/** {@link runPlanTakeBack} for a one-shot ask: a decline acts, and its reply names nothing. */
async function declineOneShot(
  database: Database,
  input: SignupRunInput,
  deps: SignupRunDeps,
  offer: PendingSignupOffer,
  place: AskPlace,
): Promise<SignupRunResult | 'unrelated' | 'held'> {
  const reader = deps.consentReader ?? defaultConsentReader();
  const reading = await readSignupConsent(database, input, offer, reader);
  if (!reading) return 'held';
  if (reading.verdict === 'unrelated') return 'unrelated';
  if (reading.verdict !== 'decline') return 'held';
  const named = namesFacts(input.body, {
    activity: untrustedActivityLabel(offer.activityLabel),
    host: offer.providerHost,
  });
  // No question back can go here, so words that name this ask are enough to decline it.
  if (!place.newest && !named) return 'held';
  await markFromPending(database, input, offer.id, null);
  return replyFor(database, input, deps, await reportDoor(database, input), {
    offerId: offer.id,
    outcome: 'declined',
    reason: null,
    link: '',
    prefilled: [],
    host: offer.providerHost,
    inGroup: true,
    leavesAskOrder: true,
  });
}

/**
 * One pending ask Hale made this parent with no open ahead: the consent read, then the
 * booking. `unrelated` hands the message to the next ask. A yes or a no moves this ask only
 * when Hale asked the parent about it last, or when it is the sign-up ask Hale asked about
 * last and their words name it while an open question outranks it (`AskPlace.laneNewest`).
 * Otherwise words that carry its program's name or its site, in whole words, only make Hale
 * ask about it; once that question went out it is the ask asked last, and the parent's next
 * answer is its. A yes or no in no ask's words stops the
 * turn, and so does one whose words name another of their asks (`namesAnother`) and not
 * this one: it is not this ask's, and it is not handed on. A reading that failed stops the
 * turn. A question back comes only from the ask Hale asked last or one their words name;
 * any other passes the message on.
 */
async function bindShownPrice(
  database: Database,
  input: SignupRunInput,
  offer: PendingSignupOffer,
  reading: SignupConsentReading,
): Promise<
  | { kind: 'same' }
  | { kind: 'bound'; offer: PendingSignupOffer }
  | { kind: 'reask'; shownPriceCents: number | null; sessionLabel: string; sessionId: string }
> {
  if (reading.verdict !== 'consent') return { kind: 'same' };
  const open = offer.sessions.filter((session) => !session.full);
  const session =
    (reading.sessionId ? offer.sessions.find((item) => item.id === reading.sessionId) : null) ??
    (offer.proposedSessionId
      ? offer.sessions.find((item) => item.id === offer.proposedSessionId)
      : null) ??
    (open.length === 1 ? open[0] : null);
  if (!session) return { kind: 'same' };
  const decision = shownPriceDecision({
    askRecorded: offer.askProviderMessageIds.length > 0,
    shownPriceCents: offer.shownPriceCents,
    approvedPriceCents: offer.approvedPriceCents,
    sessionPriceCents: session.priceCents,
  });
  if (decision.kind === 'keep') return { kind: 'same' };
  if (decision.kind === 'drift') {
    if (decision.shownPriceCents == null) return { kind: 'same' };
    await retargetPendingPrice(database, {
      offerId: offer.id,
      familyId: input.familyId,
      sessionId: session.id,
      priceCents: decision.shownPriceCents,
      now: input.now,
    });
    return {
      kind: 'reask',
      shownPriceCents: decision.shownPriceCents,
      sessionLabel: session.label,
      sessionId: session.id,
    };
  }
  if (decision.approvedPriceCents === offer.approvedPriceCents) return { kind: 'same' };
  await database
    .update(schema.authorizedSignupOffers)
    .set({ approvedPriceCents: decision.approvedPriceCents, updatedAt: input.now })
    .where(
      and(
        eq(schema.authorizedSignupOffers.id, offer.id),
        eq(schema.authorizedSignupOffers.familyId, input.familyId),
        eq(schema.authorizedSignupOffers.status, 'pending'),
      ),
    );
  return { kind: 'bound', offer: { ...offer, approvedPriceCents: decision.approvedPriceCents } };
}

async function sayStarting(
  deps: SignupRunDeps,
  facts: {
    childFirstName: string | null;
    activityLabel: string | null;
    session: SignupSession;
  },
  runId: string | null,
): Promise<void> {
  const writer = deps.approvalAsk;
  if (!writer) return;
  if (deps.quiet) {
    try {
      await deps.quiet();
    } catch (err) {
      console.info(
        { reason: 'typing_stop_failed', detail: err instanceof Error ? err.name : 'unknown' },
        'signup approval: typing did not stop',
      );
    }
  }
  const draft = await writer.write({
    moment: 'starting',
    childFirstName: facts.childFirstName,
    activityLabel: facts.activityLabel,
    sessions: [
      {
        label: facts.session.label,
        startsAt: facts.session.startsAt,
        endsAt: facts.session.endsAt,
        priceCents: facts.session.priceCents,
        full: facts.session.full,
      },
    ],
    shownPriceCents: facts.session.priceCents,
    registrationUrl: null,
    language: null,
    waitlist: false,
    acceptsSiteTerms: true,
    chosenSessionLabel: facts.session.label,
  });
  if (!draft) {
    console.info(
      { reason: 'starting_unwritten' },
      'signup approval: the start line was not written',
    );
    return;
  }
  if (!deps.announce) {
    console.info(
      { reason: 'starting_unsent', absent: 'announce' },
      'signup approval: start line had nowhere to go',
    );
    return;
  }
  try {
    // Marked as the signup handler's progress send; the send gate replaces it if no run id backs it.
    await withSignupRunSend(runId, () => deps.announce!(draft.bubbles));
  } catch (err) {
    console.info(
      { reason: 'starting_unsent', detail: err instanceof Error ? err.name : 'unknown' },
      'signup approval: the start line was not sent',
    );
  }
}

const SEAT_CLEARED_OUTCOMES = new Set([
  'reached_checkout',
  'needs_human',
  'completed',
  'rush',
  'options_mismatch',
  'payment_not_approved',
]);

/** The run got past an open seat. A full class, a waitlist, or a run that never started did not. */
function seatCleared(handoff: BrowserUseHandoff): boolean {
  if (handoff.outcome === 'sold_out' || handoff.outcome === 'waitlist') return false;
  if ('seatsOpen' in handoff && handoff.seatsOpen === 0) return false;
  return SEAT_CLEARED_OUTCOMES.has(handoff.outcome);
}

/**
 * The price the parent approved is not the price on the page. Hale's AI writes a new
 * ask that states the exact new price, and only that ask's bubbles can approve it.
 * A writer that returns nothing is retried inside the writer; there is no fixed line.
 */
async function sendPriceReask(
  database: Database,
  input: SignupRunInput,
  deps: SignupRunDeps,
  door: ReportDoor,
  spec: { offerId: string; sessionId: string; priceCents: number; host: string | null },
): Promise<SignupRunResult> {
  const offers = schema.authorizedSignupOffers;
  const pending = and(
    eq(offers.id, spec.offerId),
    eq(offers.familyId, input.familyId),
    eq(offers.status, 'pending'),
  );
  const unwritten: SignupRunResult = {
    claimed: true,
    outcome: 'price_change',
    reply: null,
    deliverOnThread: false,
    unsent: 'reply_unwritten',
  };
  const [row] = await database
    .select({
      childId: offers.childId,
      activityLabel: offers.activityLabel,
      registrationUrl: offers.registrationUrl,
      sessions: offers.sessions,
    })
    .from(offers)
    .where(pending)
    .limit(1);
  if (!row) {
    console.info(
      { reason: 'price_reask_unwritten', absent: 'offer' },
      'authorized signup: price re-ask unwritten',
    );
    return unwritten;
  }
  const sessions = row.sessions.map((session) =>
    session.id === spec.sessionId ? { ...session, priceCents: spec.priceCents } : session,
  );
  await database
    .update(offers)
    .set({
      sessions,
      shownPriceCents: spec.priceCents,
      proposedSessionId: spec.sessionId,
      updatedAt: input.now,
    })
    .where(pending);
  const writer = deps.approvalAsk;
  if (!writer) {
    console.info(
      { reason: 'price_reask_unwritten', absent: 'approval_ask' },
      'authorized signup: price re-ask unwritten',
    );
    return unwritten;
  }
  const draft = await writer.write({
    moment: 'price_change',
    childFirstName: await childFirstName(database, {
      familyId: input.familyId,
      childId: row.childId,
    }),
    activityLabel: row.activityLabel,
    sessions: sessions.map((session) => ({
      label: session.label,
      startsAt: session.startsAt,
      endsAt: session.endsAt,
      priceCents: session.priceCents,
      full: session.full,
    })),
    shownPriceCents: spec.priceCents,
    registrationUrl: row.registrationUrl,
    language: await readParentLanguage(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
    }),
    waitlist: false,
    acceptsSiteTerms: true,
    chosenSessionLabel: sessions.find((session) => session.id === spec.sessionId)?.label ?? null,
  });
  if (!draft) {
    console.info({ reason: 'price_reask_unwritten' }, 'authorized signup: price re-ask unwritten');
    return unwritten;
  }
  const transport = deps.transport ?? createOutboundTransport();
  const reply = input.replyTo;
  const sent = await deliverSignupBubbles(database, transport, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    bubbles: draft.bubbles,
    link: draft.attachLink ? row.registrationUrl : null,
    dedupeKey: `signup-price:${spec.offerId}:${spec.priceCents}`,
    now: input.now,
    offerIds: [spec.offerId],
    ask: true,
    ...(reply?.isGroup ? { groupChatId: reply.chatId, inGroup: true } : {}),
    ...(reply && !reply.isGroup
      ? { replyIn: { chatId: reply.chatId, messageId: reply.messageId }, inGroup: false }
      : {}),
  });
  await database
    .update(offers)
    .set({
      shownPriceCents: spec.priceCents,
      proposedSessionId: spec.sessionId,
      updatedAt: input.now,
    })
    .where(pending);
  await writeAudit(database, input, spec.offerId, {
    step: 'report',
    outcome: 'price_change',
    reason: 'price_change',
    replied: sent === 'sent',
    door: door.kind,
    host: spec.host,
  });
  if (sent !== 'sent') {
    console.info(
      { reason: 'price_reask_unsent', absent: sent === 'withheld' ? 'phone' : 'send' },
      'authorized signup: price re-ask unsent',
    );
    return unwritten;
  }
  return { claimed: true, outcome: 'price_change', reply: null, deliverOnThread: false };
}

async function runOneShotAsk(
  database: Database,
  input: SignupRunInput,
  deps: SignupRunDeps,
  offerArg: PendingSignupOffer,
  place: AskPlace,
  namesAnother: boolean,
): Promise<SignupRunResult | 'unrelated'> {
  let offer = offerArg;
  let reportDeps = deps;
  const reader = deps.consentReader ?? defaultConsentReader();
  const picked = input.structuredReading ? null : soleOpenSessionIndex(input.body, offer.sessions);
  const reading: SignupConsentReading | null =
    input.structuredReading ??
    (picked
      ? { verdict: 'consent', sessionId: picked.id }
      : await readSignupConsent(database, input, offer, reader));
  // Unreadable (no model, model failure) is not consent and does not claim the message.
  if (!reading) return stoppedTurn('signup_unread', { offerId: offer.id, status: 'pending' });
  if (reading.verdict === 'unrelated') return 'unrelated';
  const named = namesFacts(input.body, {
    activity: untrustedActivityLabel(offer.activityLabel),
    host: offer.providerHost,
  });
  if (namesAnother && !named && !input.structuredReading && !picked) {
    console.info(
      { offerId: offer.id, verdict: reading.verdict },
      'signup asks: words name another ask',
    );
    if (reading.verdict === 'unclear') return 'unrelated';
    return stoppedTurn('signup_unnamed', { offerId: offer.id, status: 'pending' });
  }
  const structured =
    input.askSurface === 'tapback' || input.askSurface === 'poll' || picked !== null;
  if (reading.verdict === 'unclear' && !place.newest && !named && !structured) return 'unrelated';
  // Named in whole words while only an open question outranks it: the words bind it.
  const binds = structured || place.newest || (place.laneNewest && named);
  if (reading.verdict === 'consent' || reading.verdict === 'decline') {
    if (!place.newest && !named && !structured) {
      return stoppedTurn('signup_unnamed', { offerId: offer.id, status: 'pending' });
    }
    if (deps.declineSeat && (await deps.declineSeat())) {
      return {
        claimed: true,
        outcome: 'group_member_not_authorized',
        reply: null,
        deliverOnThread: false,
      };
    }
  }
  const door = await reportDoor(database, input);

  const allowed = registrationUrlAllowed(offer.registrationUrl);
  const host = allowed.ok ? signupProviderHost(new URL(allowed.href).hostname) : null;
  if (door.kind === 'held') {
    await writeAudit(database, input, offer.id, {
      step: 'door',
      reason: 'would_initiate_1_1',
      host,
    });
    return {
      claimed: true,
      outcome: 'would_initiate_1_1',
      reply: null,
      deliverOnThread: false,
    };
  }

  if (reading.verdict === 'unclear' || !binds) {
    return replyFor(database, input, reportDeps, door, {
      offerId: offer.id,
      outcome: 'clarify',
      reason: null,
      link: '',
      prefilled: [],
      host,
      askAgain: true,
      question: reading.verdict === 'unclear' ? reading.question : SIGNUP_ASK_BACK_QUESTION,
    });
  }
  if (reading.verdict === 'decline') {
    await markFromPending(database, input, offer.id, null);
    return replyFor(database, input, reportDeps, door, {
      offerId: offer.id,
      outcome: 'declined',
      reason: null,
      link: '',
      prefilled: [],
      host,
    });
  }

  // VIL-715: with pre-flight on nothing runs inside a text turn, and an ask carried no terms
  // to bind. An ask that has terms is never a one-shot either, after the flag goes off too.
  // It goes back with the link, and a new ask is the way to try again.
  if (
    registrationPreflightEnabled(input.familyId) ||
    (await someOfferHasTerms(database, { familyId: input.familyId, offerIds: [offer.id] }))
  ) {
    await markFromPending(database, input, offer.id, null);
    const handedBack = await replyFor(database, input, reportDeps, door, {
      offerId: offer.id,
      outcome: 'error',
      reason: null,
      link: offer.registrationUrl,
      prefilled: [],
      host,
    });
    return handedBack;
  }

  const price = await bindShownPrice(database, input, offer, reading);
  if (price.kind === 'reask') {
    if (price.shownPriceCents == null || price.shownPriceCents <= 0) {
      return {
        claimed: true,
        outcome: 'price_change',
        reply: null,
        deliverOnThread: false,
        unsent: 'reply_unwritten',
      };
    }
    return sendPriceReask(database, input, reportDeps, door, {
      offerId: offer.id,
      sessionId: price.sessionId,
      priceCents: price.shownPriceCents,
      host,
    });
  }
  if (price.kind === 'bound') offer = price.offer;
  const decision = authorizeSignup({
    reading: consentForProposed(reading, offer.proposedSessionId),
    offer,
    busy: await loadBusy(database, input.familyId),
  });
  if (!decision.ok) {
    await markFromPending(database, input, offer.id, null);
    return replyFor(database, input, reportDeps, door, {
      offerId: offer.id,
      outcome: decision.reason,
      reason: decision.reason,
      link: offer.registrationUrl,
      prefilled: [],
      host,
    });
  }

  const identity = await loadSignupIdentity(database, {
    familyId: input.familyId,
    childId: offer.childId,
    parentUserId: input.parentUserId,
    now: input.now,
  });
  if (!identity) {
    await markFromPending(database, input, offer.id, decision.sessionId);
    return replyFor(database, input, reportDeps, door, {
      offerId: offer.id,
      outcome: 'missing_detail',
      reason: 'missing_detail',
      link: offer.registrationUrl,
      prefilled: [],
      host,
    });
  }
  if (!allowed.ok) {
    await markFromPending(database, input, offer.id, decision.sessionId);
    return replyFor(database, input, reportDeps, door, {
      offerId: offer.id,
      outcome: 'url_refused',
      reason: 'url_refused',
      link: '',
      prefilled: [],
      host: null,
    });
  }

  const route = bookingRoute(allowed.href, deps.connectors ?? bookingConnectors());
  const session = offer.sessions.find((item) => item.id === decision.sessionId);
  if (!session) {
    await markFromPending(database, input, offer.id, decision.sessionId);
    return replyFor(database, input, reportDeps, door, {
      offerId: offer.id,
      outcome: 'session_not_offered',
      reason: 'session_not_offered',
      link: offer.registrationUrl,
      prefilled: [],
      host,
    });
  }
  const providerHost = signupProviderHost(new URL(allowed.href).hostname);
  const typedFields = fieldsPreparedToType(identity, session);
  const consent = await ensureSignupConsent(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    messageId: input.inboundChannelMessageId,
    activityKey: decision.activityKey,
    providerHost,
    fieldsAllowed: typedFields,
    now: input.now,
  });
  if (!consent.ok) {
    await markFromPending(database, input, offer.id, decision.sessionId);
    return replyFor(database, input, reportDeps, door, {
      offerId: offer.id,
      outcome: consent.reason,
      reason: consent.reason,
      link: offer.registrationUrl,
      prefilled: [],
      host,
    });
  }
  if (input.inboundChannelMessageId) {
    const armed = await armSignupAuthorization(database, {
      offerId: offer.id,
      familyId: input.familyId,
      messageId: input.inboundChannelMessageId,
      parentUserId: input.parentUserId,
      now: input.now,
    });
    if (!armed) {
      return replyFor(database, input, reportDeps, door, {
        offerId: offer.id,
        outcome: 'already_in_progress',
        reason: 'already_in_progress',
        link: offer.registrationUrl,
        prefilled: [],
        host,
        leavesAskOrder: true,
      });
    }
  }
  const claimed = await markOffer(database, {
    offerId: offer.id,
    familyId: input.familyId,
    from: 'pending',
    status: 'submitting',
    sessionId: decision.sessionId,
    messageId: input.inboundChannelMessageId,
    matchAuthorizingMessage: input.inboundChannelMessageId != null,
    now: input.now,
  });
  if (!claimed) {
    const [still] = await database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(
        and(
          eq(schema.authorizedSignupOffers.id, offer.id),
          eq(schema.authorizedSignupOffers.familyId, input.familyId),
        ),
      )
      .limit(1);
    if (still?.status === 'pending') {
      return {
        claimed: true,
        outcome: 'approval_voided',
        reply: null,
        deliverOnThread: false,
      };
    }
    return replyFor(database, input, reportDeps, door, {
      offerId: offer.id,
      outcome: 'already_in_progress',
      reason: 'already_in_progress',
      link: offer.registrationUrl,
      prefilled: [],
      host,
    });
  }

  await writeAudit(database, input, offer.id, {
    step: 'authorized',
    activityKey: decision.activityKey,
    sessionId: decision.sessionId,
    shownPriceCents: offer.shownPriceCents,
    authorizingParentUserId: input.parentUserId,
    surface: input.askSurface ?? 'text',
    route: route.kind,
    connector: route.kind === 'connector' ? route.connector.id : null,
    host,
  });
  const auto = await oneShotAutoRegistration({
    env: process.env,
    database,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    offerId: offer.id,
    url: allowed.href,
    childFirstName: identity.childFirstName,
    sessionLabel: labelFor(offer, decision.sessionId) || null,
    ...(deps.fetchRegistrationPage ? { fetchPage: deps.fetchRegistrationPage } : {}),
    ...(deps.walkthroughWrite ? { write: deps.walkthroughWrite } : {}),
    audit: (after) => writeAudit(database, input, offer.id, after),
    finish: () => finish(database, input, offer.id, 'handed_back'),
  });
  if (auto.action === 'done') return auto.result;
  const onAutoPath = auto.action === 'fill';
  const hardened = browserUseSignupHardeningEnabled();
  if (browserUseSignupEnabled() && !(hardened && route.kind === 'connector')) {
    const [family] = await database
      .select({ planTier: schema.families.planTier })
      .from(schema.families)
      .where(eq(schema.families.id, input.familyId))
      .limit(1);
    const planTier: PlanTier = family?.planTier ?? 'free';
    const cap = entitlementsForFamily(planTier, undefined, input.familyId).signupHelpPerSeason;
    const seasonClock = await parentSeasonClock(database, input.parentUserId, input.now);
    const season = seasonClock.outcome === 'season' ? seasonClock : null;
    let atSeasonCap = false;
    if (cap !== null && season) {
      const used = await signupHelpAttempted(database, {
        familyId: input.familyId,
        seasonKey: season.key,
      });
      if (used >= cap) {
        atSeasonCap = true;
        reportDeps = {
          ...deps,
          signupHelpSeason: signupHelpSeasonFacts({ used, cap, resetsOn: season.resetsOn }),
        };
        console.info(
          { outcome: 'signup_help_season_spent', used, cap, resetsOn: season.resetsOn },
          'authorized signup: Browser Use seasonal allowance spent, falling through',
        );
      }
    } else if (cap !== null) {
      console.info(
        { outcome: 'timezone_unset' },
        'authorized signup: season cap not claimed, zone unset',
      );
    }
    if (!atSeasonCap) {
      let fillIdentity = identity;
      let fillFields = consent.fieldsAllowed;
      let creatingAccount = false;
      if (onAutoPath && auto.action === 'fill') {
        const prepared = await prepareAutoFill(database, {
          familyId: input.familyId,
          childId: offer.childId,
          parentUserId: input.parentUserId,
          html: auto.html,
          streetRequired: auto.streetRequired,
          alreadyApproved: true,
          state: null,
          messageId: input.inboundChannelMessageId,
          activityKey: decision.activityKey,
          providerHost,
          now: input.now,
          offerId: offer.id,
        });
        if (prepared.action === 'ask') {
          const language = await readParentLanguage(database, {
            familyId: input.familyId,
            parentUserId: input.parentUserId,
          });
          const bubble = await (deps.fieldAskWrite ?? writeFieldAsk)(() => defaultAskClient(), {
            field: prepared.field,
            language,
            ...(prepared.label ? { label: prepared.label } : {}),
          });
          await savePersistedAuto(database, {
            offerId: offer.id,
            familyId: input.familyId,
            parentUserId: input.parentUserId,
            state: prepared.state,
            required: prepared.required,
            now: input.now,
            releaseClaim: false,
          });
          if (!bubble) {
            await pageOps(database, {
              site: 'registration_walkthrough_unwritten',
              facts: { reason: 'field_unwritten' },
              ref: offer.id,
            });
            return {
              claimed: true,
              outcome: 'awaiting_parent',
              reply: null,
              deliverOnThread: false,
              unsent: 'reply_unwritten',
            };
          }
          return {
            claimed: true,
            outcome: 'awaiting_parent',
            reply: null,
            replies: [bubble],
            deliverOnThread: true,
          };
        }
        if (prepared.action === 'flag_off') {
          await pageOps(database, {
            site: 'registration_walkthrough_unwritten',
            facts: { reason: 'credentials_flag_off' },
            ref: offer.id,
          });
          return { claimed: true, outcome: 'flag_off', reply: null, deliverOnThread: false };
        }
        if (prepared.action === 'wait') {
          return {
            claimed: true,
            outcome: 'awaiting_parent',
            reply: null,
            deliverOnThread: false,
          };
        }
        if (prepared.action !== 'go') {
          return handWalkthrough({
            database,
            familyId: input.familyId,
            parentUserId: input.parentUserId,
            offerId: offer.id,
            childFirstName: identity.childFirstName,
            sessionLabel: labelFor(offer, decision.sessionId) || null,
            lane: {
              kind: 'walkthrough',
              platform: auto.platform,
              url: auto.url,
              handoff: 'link_follows',
              steps: auto.steps,
            },
            ...(deps.walkthroughWrite ? { write: deps.walkthroughWrite } : {}),
            finish: () => finish(database, input, offer.id, 'handed_back'),
          });
        }
        creatingAccount = prepared.creatingAccount;
        const refreshed = await loadSignupIdentity(database, {
          familyId: input.familyId,
          childId: offer.childId,
          parentUserId: input.parentUserId,
          now: input.now,
        });
        if (refreshed) fillIdentity = refreshed;
        if (input.inboundChannelMessageId) {
          const granted = await loadPlanConsent(database, {
            familyId: input.familyId,
            parentUserId: input.parentUserId,
            messageId: input.inboundChannelMessageId,
            activityKey: decision.activityKey,
            providerHost,
          });
          if (granted) fillFields = granted;
        }
      }
      const result = await runBrowserUseBranch(database, input, deps, {
        door,
        offerId: offer.id,
        href: allowed.href,
        providerHost,
        host,
        identity: fillIdentity,
        session,
        activityLabel: offer.activityLabel,
        sessionId: decision.sessionId,
        fieldsAllowed: fillFields,
        approvedPriceCents: offer.approvedPriceCents,
        seasonCap: season ? cap : null,
        seasonKey: season?.key ?? '',
        resetsOn: season?.resetsOn ?? '',
        paymentForcedOff: onAutoPath,
        creatingAccount,
      });
      if (result.skipped === 'season_cap') {
        reportDeps = { ...deps, signupHelpSeason: result.signupHelpSeason };
        console.info(
          {
            outcome: 'signup_help_season_spent',
            used: result.signupHelpSeason.used,
            cap: result.signupHelpSeason.cap,
            resetsOn: result.signupHelpSeason.resetsOn,
          },
          'authorized signup: Browser Use seasonal allowance spent, falling through',
        );
      } else {
        return result;
      }
    }
  }

  if (onAutoPath && auto.action === 'fill') {
    return handWalkthrough({
      database,
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      offerId: offer.id,
      childFirstName: identity.childFirstName,
      sessionLabel: labelFor(offer, decision.sessionId) || null,
      lane: {
        kind: 'walkthrough',
        platform: auto.platform,
        url: auto.url,
        handoff: 'link_follows',
        steps: auto.steps,
      },
      ...(deps.walkthroughWrite ? { write: deps.walkthroughWrite } : {}),
      finish: () => finish(database, input, offer.id, 'handed_back'),
    });
  }

  if (route.kind === 'connector') {
    const slots = connectorBookingSlots({
      identity,
      session,
      fieldsAllowed: consent.fieldsAllowed,
    });
    if (!slots.ok) {
      await finish(database, input, offer.id, 'handed_back');
      return replyFor(database, input, reportDeps, door, {
        offerId: offer.id,
        outcome: slots.reason,
        reason: slots.reason,
        link: offer.registrationUrl,
        prefilled: [],
        host,
      });
    }
    try {
      const booked = await route.connector.book({
        url: allowed.href,
        activityKey: decision.activityKey,
        sessionId: decision.sessionId,
        approvedPriceCents: offer.approvedPriceCents,
        slots: slots.slots,
      });
      if (!booked.ok) {
        await finish(database, input, offer.id, 'handed_back');
        return replyFor(database, input, reportDeps, door, {
          offerId: offer.id,
          outcome: booked.reason,
          reason: booked.reason,
          link: offer.registrationUrl,
          prefilled: [],
          host,
        });
      }
      // Its yes comes with no confirmation number, so nothing proves a registration.
      if (hardened) {
        await finish(database, input, offer.id, 'handed_back');
        return replyFor(database, input, reportDeps, door, {
          offerId: offer.id,
          outcome: 'unconfirmed',
          reason: 'unconfirmed',
          link: offer.registrationUrl,
          prefilled: [],
          host,
        });
      }
      await finish(database, input, offer.id, 'completed');
      await writeAudit(database, input, offer.id, {
        step: 'completed',
        activityKey: decision.activityKey,
        sessionId: decision.sessionId,
        route: 'connector',
        connector: route.connector.id,
        host,
      });
      return replyFor(database, input, reportDeps, door, {
        offerId: offer.id,
        outcome: 'completed',
        reason: null,
        link: offer.registrationUrl,
        prefilled: [],
        host,
        sessionLabel: labelFor(offer, decision.sessionId),
        confirmation: { kind: 'connector', connector: route.connector.id },
      });
    } catch {
      await finish(database, input, offer.id, 'handed_back');
      console.warn(
        { familyId: input.familyId, offerId: offer.id, connector: route.connector.id },
        'authorized signup: connector stopped',
      );
      return replyFor(database, input, reportDeps, door, {
        offerId: offer.id,
        outcome: 'connector_failed',
        reason: 'connector_failed',
        link: offer.registrationUrl,
        prefilled: [],
        host,
      });
    }
  }

  const acquired = await resolveBrowser(deps);
  if (!acquired.browser) {
    await finish(database, input, offer.id, 'handed_back');
    return replyFor(database, input, reportDeps, door, {
      offerId: offer.id,
      outcome: 'browser_unavailable',
      reason: 'browser_unavailable',
      link: offer.registrationUrl,
      prefilled: [],
      host,
      runtimeSkipped: acquired.skipped,
    });
  }
  const browser = acquired.browser;

  let page: SignupPage | null = null;
  const filled: string[] = [];
  try {
    page = await browser.open(allowed.href);
    const origin = new URL(allowed.href).origin;
    const chosen = offer.sessions.find((item) => item.id === decision.sessionId);
    let sessionSelected = false;
    let previous: string | null = null;
    for (;;) {
      const snapshot = await page.snapshot();
      const fingerprint = JSON.stringify([snapshot.href, snapshot.formText, snapshot.controls]);
      if (fingerprint === previous) break;
      previous = fingerprint;
      const inspection = inspectRegistrationPage({
        snapshot,
        identity,
        sessionId: decision.sessionId,
        sessionStartsAt: chosen?.startsAt ?? null,
        partySize: chosen?.partySize ?? null,
        seatingNote: chosen?.seatingNote ?? null,
        approvedPriceCents: offer.approvedPriceCents,
        expectedOrigin: origin,
        sessionSelected,
      });
      if (inspection.action === 'stop') {
        const seenPrice = snapshot.priceCents.find((cents) => cents > 0) ?? null;
        if (
          inspection.reason === 'price_change' &&
          seenPrice != null &&
          seenPrice > 0 &&
          (await reopenSignupForPrice(database, {
            offerId: offer.id,
            familyId: input.familyId,
            sessionId: decision.sessionId,
            priceCents: seenPrice,
            now: input.now,
          }))
        ) {
          return sendPriceReask(database, input, reportDeps, door, {
            offerId: offer.id,
            sessionId: decision.sessionId,
            priceCents: seenPrice,
            host,
          });
        }
        await finish(database, input, offer.id, 'handed_back');
        return replyFor(database, input, reportDeps, door, {
          offerId: offer.id,
          outcome: inspection.reason,
          reason: inspection.reason,
          link: offer.registrationUrl,
          prefilled: filled,
          host,
          rush: rushHandoff(inspection.reason, snapshot.formText, offer.registrationUrl, identity),
        });
      }
      if (
        typedOutsideGrant(
          inspection.fills.map((item) => item.slot),
          consent.fieldsAllowed,
        )
      ) {
        await finish(database, input, offer.id, 'handed_back');
        return replyFor(database, input, reportDeps, door, {
          offerId: offer.id,
          outcome: 'consent_short',
          reason: 'consent_short',
          link: offer.registrationUrl,
          prefilled: filled,
          host,
        });
      }
      for (const fill of inspection.fills) {
        if (fill.control === 'select') await page.select(fill.name, fill.value);
        else await page.fill(fill.name, fill.value);
        if (fill.slot === 'session') sessionSelected = true;
      }
      filled.push(...inspection.fills.map((item) => item.slot));
      if (inspection.action === 'submit') {
        await page.submit();
        const after = await page.snapshot();
        if (!after.confirmed) {
          await finish(database, input, offer.id, 'handed_back');
          return replyFor(database, input, reportDeps, door, {
            offerId: offer.id,
            outcome: 'unconfirmed',
            reason: 'unconfirmed',
            link: offer.registrationUrl,
            prefilled: filled,
            host,
          });
        }
        await finish(database, input, offer.id, 'completed');
        await writeAudit(database, input, offer.id, {
          step: 'completed',
          activityKey: decision.activityKey,
          sessionId: decision.sessionId,
          fieldsFilled: filled,
          host,
        });
        return replyFor(database, input, reportDeps, door, {
          offerId: offer.id,
          outcome: 'completed',
          reason: null,
          link: offer.registrationUrl,
          prefilled: filled,
          host,
          sessionLabel: labelFor(offer, decision.sessionId),
          confirmation: { kind: 'page' },
        });
      }
      await page.continue();
    }
    await finish(database, input, offer.id, 'handed_back');
    return replyFor(database, input, reportDeps, door, {
      offerId: offer.id,
      outcome: 'unconfirmed',
      reason: 'unconfirmed',
      link: offer.registrationUrl,
      prefilled: filled,
      host,
    });
  } catch (err) {
    await finish(database, input, offer.id, 'handed_back');
    const reason: SignupStopReason =
      err instanceof Error && err.message === 'url_refused' ? 'url_refused' : 'browser_unavailable';
    console.warn(
      { familyId: input.familyId, offerId: offer.id, reason },
      'authorized signup: browser stopped',
    );
    return replyFor(database, input, reportDeps, door, {
      offerId: offer.id,
      outcome: reason,
      reason,
      link: offer.registrationUrl,
      prefilled: [],
      host,
    });
  } finally {
    await page?.close();
  }
}

/**
 * Barton's production reserve for Browser Use registrations (10/25): $25 total. The month cap
 * (`BROWSER_USE_REGISTRATION_MONTH_CAP_USD`, VIL-870) replaces it while its flag is on.
 */
export const BROWSER_USE_REGISTRATION_RESERVE_USD = 25;
/**
 * Held per run: the signup and payment agent caps plus $1 for what those caps
 * leave out (browser time incl. the 15-minute checkout keep-alive, proxy,
 * search and profile seeding).
 */
export const BROWSER_USE_RUN_ALLOWANCE_USD = SIGNUP_RUN_MAX_COST_USD + PAYMENT_RUN_MAX_COST_USD + 1;

/**
 * A season slot counts a run that reached the provider. A throw before any
 * provider session exists, a saved login that holds nothing for the portal, or
 * a page that is not open yet (`rush`), does not.
 * An unknown throw may have started a session, so it keeps the slot.
 */
function seasonSlotUnused(handoff: BrowserUseHandoff, sessionMayExist: boolean): boolean {
  if (handoff.outcome === 'rush') return true;
  const noProviderSession =
    handoff.runId === null && handoff.sessionId === null && !sessionMayExist;
  return (
    (handoff.detail === 'engine_threw' || handoff.detail === 'no_provider_session') &&
    noProviderSession
  );
}

async function releaseUnusedSeasonSlot(
  database: Database,
  input: SignupRunInput,
  ctx: { offerId: string; seasonKey: string },
  handoff: BrowserUseHandoff,
  state: { claimed: boolean; sessionMayExist: boolean },
): Promise<'returned' | null> {
  if (!state.claimed || !signupHelpSlotReleaseEnabled()) return null;
  if (!seasonSlotUnused(handoff, state.sessionMayExist)) return null;
  const released = await releaseSignupHelpAttempt(database, {
    familyId: input.familyId,
    seasonKey: ctx.seasonKey,
    now: input.now,
  });
  console.info(
    {
      offerId: ctx.offerId,
      attempted: released.attempted,
      outcome: handoff.outcome,
      detail: handoff.detail,
    },
    'authorized signup: season slot returned',
  );
  return 'returned';
}

function browserUseAbsent(
  outcome: 'error' | 'needs_login',
  detail: 'not_configured' | 'no_provider_session' | 'engine_threw' | 'spend_reserve_reached',
): BrowserUseHandoff {
  return {
    outcome,
    detail,
    liveViewUrl: null,
    checkoutUrl: null,
    holdExpiresAt: null,
    cartTotalCents: null,
    confirmationNumber: null,
    opensAt: null,
    amountChargedCents: null,
    runId: null,
    sessionId: null,
    costUsd: null,
    sessionCostUsd: null,
    browserId: null,
  };
}

async function sendLoginCard(
  database: Database,
  input: SignupRunInput,
  offer: { offerId: string; providerHost: string; activityLabel: string | null },
): Promise<SignupRunResult> {
  const language = await readParentLanguage(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
  });
  const bubble = await writeAccountLink(() => defaultAskClient(), { language, kind: 'sign_in' });
  if (!bubble) {
    await pageOps(database, {
      site: 'registration_walkthrough_unwritten',
      facts: { reason: 'login_card_unwritten' },
      ref: offer.offerId,
    });
    return {
      claimed: true,
      outcome: 'awaiting_parent',
      reply: null,
      deliverOnThread: false,
      unsent: 'reply_unwritten',
    };
  }
  const minted = await mintFreshLoginLink(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    offerId: offer.offerId,
    providerHost: offer.providerHost,
    purpose: {
      kind: 'login_ask',
      sessionLabel: offer.activityLabel,
      opensAt: null,
      card: null,
    },
    now: input.now,
  });
  return {
    claimed: true,
    outcome: 'awaiting_parent',
    reply: null,
    replies: [bubble, minted.url],
    deliverOnThread: true,
  };
}

async function startParkedBrowser(
  database: Database,
  input: SignupRunInput,
  deps: SignupRunDeps,
  parked: ParkedOffer,
): Promise<SignupRunResult> {
  const identity = await loadSignupIdentity(database, {
    familyId: input.familyId,
    childId: parked.childId,
    parentUserId: input.parentUserId,
    now: input.now,
  });
  if (!identity) {
    return { claimed: true, outcome: 'missing_detail', reply: null, deliverOnThread: false };
  }
  const allowed = registrationUrlAllowed(parked.registrationUrl);
  if (!allowed.ok) {
    return { claimed: true, outcome: 'url_refused', reply: null, deliverOnThread: false };
  }
  const session =
    parked.sessions.find((item) => item.id === parked.authorizedSessionId) ?? parked.sessions[0];
  if (!session) {
    return { claimed: true, outcome: 'session_not_offered', reply: null, deliverOnThread: false };
  }
  const granted = parked.authorizingMessageId
    ? await loadPlanConsent(database, {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        messageId: parked.authorizingMessageId,
        activityKey: parked.activityKey,
        providerHost: parked.providerHost,
      })
    : null;
  if (!granted) {
    return { claimed: true, outcome: 'consent_missing', reply: null, deliverOnThread: false };
  }
  const [family] = await database
    .select({ planTier: schema.families.planTier })
    .from(schema.families)
    .where(eq(schema.families.id, input.familyId))
    .limit(1);
  const planTier: PlanTier = family?.planTier ?? 'free';
  const cap = entitlementsForFamily(planTier, undefined, input.familyId).signupHelpPerSeason;
  const seasonClock = await parentSeasonClock(database, input.parentUserId, input.now);
  const season = seasonClock.outcome === 'season' ? seasonClock : null;
  const result = await runBrowserUseBranch(database, input, deps, {
    door: await reportDoor(database, input),
    offerId: parked.offerId,
    href: allowed.href,
    providerHost: parked.providerHost,
    host: parked.providerHost,
    identity,
    session,
    activityLabel: parked.activityLabel,
    sessionId: session.id,
    fieldsAllowed: granted,
    approvedPriceCents: parked.approvedPriceCents,
    seasonCap: season && cap !== null ? cap : null,
    seasonKey: season?.key ?? '',
    resetsOn: season?.resetsOn ?? '',
    paymentForcedOff: true,
    creatingAccount: parked.persisted.state.phase === 'creating_account',
    signInResume: parked.persisted.state.signInResume === true,
  });
  if (result.skipped === 'season_cap') {
    return handWalkthrough({
      database,
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      offerId: parked.offerId,
      childFirstName: identity.childFirstName,
      sessionLabel: parked.activityLabel,
      lane: {
        kind: 'walkthrough',
        platform: 'unknown',
        url: allowed.href,
        handoff: 'link_follows',
        steps: [],
      },
      ...(deps.walkthroughWrite ? { write: deps.walkthroughWrite } : {}),
      finish: () => finish(database, input, parked.offerId, 'handed_back'),
    });
  }
  return result;
}

/**
 * T8 — the parent's yes, the session, the price and the consent grant were all
 * checked above. Browser Use drives the provider's site through the saved
 * session to checkout, and the parent pays on the live browser: a one-shot ask
 * has no bound approval, so no card reaches the run (VIL-682). A rush
 * page comes back as a handoff. Every outcome ends through `replyFor`, so the
 * parent hears it in the reply model's words, or the non-send is named.
 */
type BrowserUseBranchResult =
  | (SignupRunResult & { skipped?: undefined })
  | { skipped: 'season_cap'; signupHelpSeason: SignupHelpSeasonFacts };

async function runBrowserUseBranch(
  database: Database,
  input: SignupRunInput,
  deps: SignupRunDeps,
  ctx: {
    door: ReportDoor;
    offerId: string;
    href: string;
    providerHost: string;
    host: string | null;
    identity: Parameters<BrowserUseSignupRunner['run']>[0]['identity'];
    session: SignupSession;
    activityLabel: string | null;
    sessionId: string;
    fieldsAllowed: readonly ShareableSignupField[];
    approvedPriceCents: number | null;
    seasonCap: number | null;
    seasonKey: string;
    resetsOn: string;
    /** Auto-registration never pays, even when the payment flag is on. */
    paymentForcedOff?: boolean;
    /** The generated password was just stored. The browser creates the account with it. */
    creatingAccount?: boolean;
    /** A later approval mail. Sign in with the account this signup already created. */
    signInResume?: boolean;
  },
): Promise<BrowserUseBranchResult> {
  const readCost = browserUseSessionCostReader(deps.readSessionCost);
  let allowanceHeld = false;
  // A throw that does not say which session it had created may have started one:
  // its hold stays until a real cost replaces it.
  let sessionMayExist = false;
  let seasonClaimed = false;
  const done = async (
    raw: BrowserUseHandoff,
    paymentSkipped: SignupPaymentSkipped | null = null,
  ): Promise<SignupRunResult> => {
    // Completed only with a captured confirmation number. engine.ts already hands back
    // 'unconfirmed'; this keeps any runner from reporting success without one.
    const handoff: BrowserUseHandoff =
      raw.outcome === 'completed' && raw.confirmationNumber === null
        ? { ...raw, outcome: 'needs_human', detail: 'unconfirmed' }
        : raw;
    const reportedPrice =
      handoff.outcome === 'needs_human' && handoff.detail === 'price_change'
        ? reportedSignupPriceCents({
            cartTotalCents: handoff.cartTotalCents,
            fees: 'fees' in handoff ? handoff.fees : null,
            siteChoices: 'siteChoices' in handoff ? handoff.siteChoices : null,
          })
        : null;
    const reasked =
      reportedPrice != null
        ? await reopenSignupForPrice(database, {
            offerId: ctx.offerId,
            familyId: input.familyId,
            sessionId: ctx.sessionId,
            priceCents: reportedPrice,
            now: input.now,
          })
        : false;
    const paid = handoff.outcome === 'completed';
    if (!reasked) await finish(database, input, ctx.offerId, paid ? 'completed' : 'handed_back');
    if (handoff.outcome === 'error') {
      noteRegistrationRunFailed({
        familyId: input.familyId,
        providerDomain: ctx.host ?? ctx.providerHost,
        stage: handoff.detail ?? 'error',
        source: 'signup',
      });
    }
    // No Browser Use session ever started (setup failed or the engine threw
    // before a run): release the held allowance. A started session settles to
    // the cost it reported, or to the cost read from its session. A cost that
    // cannot be read keeps the hold.
    const settledCostUsd =
      handoff.sessionCostUsd ??
      (allowanceHeld && !sessionMayExist && handoff.sessionId === null && handoff.runId === null
        ? '0'
        : null);
    await recordBrowserUseCost(database, {
      offerId: ctx.offerId,
      familyId: input.familyId,
      sessionCostUsd: settledCostUsd,
      sessionId: handoff.sessionId,
      now: input.now,
      readCost,
    });
    const seasonSlot = await releaseUnusedSeasonSlot(database, input, ctx, handoff, {
      claimed: seasonClaimed,
      sessionMayExist,
    });
    const thread = await yesThread(database, input);
    const withheld = thread === 'unresolved' ? { withheld: 'thread_unresolved' as const } : {};
    await writeAudit(database, input, ctx.offerId, {
      step: 'browser_use',
      outcome: handoff.outcome,
      detail: handoff.detail,
      runId: handoff.runId,
      holdExpiresAt: handoff.holdExpiresAt?.toISOString() ?? null,
      cartTotalCents: handoff.cartTotalCents,
      ...(handoff.detail === 'price_change' ? { reportedPriceCents: reportedPrice } : {}),
      amountChargedCents: handoff.amountChargedCents,
      confirmed: handoff.confirmationNumber !== null,
      paymentSkipped,
      rushOpensAt: handoff.opensAt,
      costUsd: handoff.costUsd,
      sessionCostUsd: handoff.sessionCostUsd,
      ...(handoff.recordingId
        ? {
            recordingId: handoff.recordingId,
            recordingAvailable: handoff.recordingAvailable ?? null,
            recordingReady: handoff.recordingReady === true,
          }
        : {}),
      host: ctx.host,
      ...(seasonSlot ? { seasonSlot } : {}),
      ...withheld,
    });
    const rush: RushHandoff | null =
      handoff.outcome === 'rush'
        ? {
            signal: handoff.detail === 'timed_open' ? 'timed_open' : 'waiting_room',
            opensAt: handoff.opensAt,
            link: ctx.href,
            prefill: signupInfoPack(ctx.identity),
          }
        : null;
    if (thread === 'unresolved') {
      console.info(
        { outcome: 'thread_unresolved' },
        'authorized signup: yes thread unresolved, details withheld',
      );
    }
    const requirePage = signupVerifiedConfirmationEnabled();
    // The parent is in when this lane says so. The verified-confirmation flag
    // keeps the login until a page read deletes it on the plan lane.
    if (
      handoff.outcome === 'completed' &&
      handoff.confirmationNumber !== null &&
      !requirePage &&
      !(await portalLoginStillNeeded(database, {
        familyId: input.familyId,
        providerHost: ctx.providerHost,
      }))
    ) {
      const released = await deleteProviderSession(
        database,
        { familyId: input.familyId, providerHost: ctx.providerHost },
        remoteProfileDeleterFromEnv(),
      );
      if (released === 'remote_pending' || released === 'remote_failed') {
        console.error(
          { offerId: ctx.offerId, portalLogin: released },
          'authorized signup: portal login still held',
        );
      }
    }
    const runId = handoff.runId?.trim() ?? '';
    if (seatCleared(handoff) && handoff.detail !== 'price_change' && runId.length > 0) {
      await sayStarting(
        deps,
        {
          childFirstName: ctx.identity.childFirstName,
          activityLabel: ctx.activityLabel,
          session: ctx.session,
        },
        runId,
      );
    }
    if (reasked && reportedPrice != null) {
      const sent = await sendPriceReask(database, input, deps, ctx.door, {
        offerId: ctx.offerId,
        sessionId: ctx.sessionId,
        priceCents: reportedPrice,
        host: ctx.host,
      });
      return { ...sent, browserUse: handoff, ...withheld };
    }
    const facts = browserUseReplyFacts(handoff, ctx, thread === 'private', rush, requirePage);
    if (handoff.outcome === 'needs_human' && handoff.detail === 'price_change') {
      if (reportedPrice != null) facts.shownPriceCents = reportedPrice;
      else facts.priceUnread = true;
    }
    if (
      requirePage &&
      handoff.outcome === 'completed' &&
      handoff.confirmationNumber !== null &&
      !facts.confirmation
    ) {
      await pageOps(database, {
        site: 'registration_receipt_unsent',
        facts: { reason: 'no_browser' },
        ref: ctx.offerId,
      });
    }
    // A live view or the pack goes back on the 1:1 thread the yes came from, never
    // into the family's claimed group.
    const door =
      facts.linkIs === 'live_browser' || (facts.pack?.length ?? 0) > 0
        ? chooseReportDoor({ groupChatId: null, existingThread: input.existingThread })
        : ctx.door;
    const reply = await replyFor(database, input, deps, door, facts);
    return { ...reply, browserUse: handoff, ...withheld };
  };

  const runner =
    deps.browserUseSignup !== undefined
      ? deps.browserUseSignup
      : browserUseSignupRunnerFromEnv().runner;
  if (!runner) {
    console.warn(
      { familyId: input.familyId, offerId: ctx.offerId, skipped: 'not_configured' },
      'authorized signup: browser use engine not configured',
    );
    return done(browserUseAbsent('error', 'not_configured'));
  }
  const sessionRead = await loadProviderSession(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    providerHost: ctx.providerHost,
    now: input.now,
  });
  if (sessionRead.status !== 'ready' && !ctx.paymentForcedOff) {
    console.info(
      { offerId: ctx.offerId, session: sessionRead.status },
      'authorized signup: no login of this parent to act in',
    );
    return done(browserUseAbsent('needs_login', 'no_provider_session'));
  }
  const stored = sessionRead.status === 'ready' ? sessionRead.session : null;
  const credentialRead =
    ctx.paymentForcedOff && providerCredentialsEnabled()
      ? await readCredentialsForRun(database, {
          familyId: input.familyId,
          providerHost: ctx.providerHost,
          parentUserId: input.parentUserId,
          now: input.now,
        })
      : { status: 'absent' as const };
  const credentials = credentialRead.status === 'ready' ? credentialRead.credentials : null;
  const engine = autoRegistrationEngineInput(ctx.paymentForcedOff === true, {
    credentials,
    paymentEnabled: false,
    accountCreate: providerAccountCreateEnabled(),
    creatingAccount: ctx.creatingAccount === true,
  });
  const resumeFlags = signInResumeEngineFlags({
    signInResume: ctx.signInResume === true,
    creatingAccount: ctx.creatingAccount === true,
    hasCredentials: engine.credentials !== null,
    accountCreate: engine.accountCreate,
  });

  const paymentSkipped = ctx.paymentForcedOff
    ? 'payment_flag_off'
    : signupPaymentSkipped(input.familyId);
  if (paymentSkipped !== 'payment_flag_off') {
    console.warn(
      { familyId: input.familyId, offerId: ctx.offerId, paymentSkipped },
      'authorized signup: agent payment skipped, stopping at checkout',
    );
  }

  // Production reserve for Browser Use registrations. The run's worst-case
  // allowance is held on this offer before it starts, under a lock, and
  // replaced by the real session cost when the run ends. A cost the run did
  // not report is read from Browser Use; only a cost that cannot be read
  // keeps the allowance, so total spend never passes the reserve.
  const reserved = await reserveBrowserUseAllowance(database, {
    offerId: ctx.offerId,
    familyId: input.familyId,
    allowanceUsd: BROWSER_USE_RUN_ALLOWANCE_USD,
    reserveUsd: BROWSER_USE_REGISTRATION_RESERVE_USD,
    now: input.now,
  });
  if (!reserved.ok) {
    console.warn(
      { familyId: input.familyId, offerId: ctx.offerId, spentUsd: reserved.spentUsd },
      'authorized signup: browser use registration reserve reached',
    );
    return done(browserUseAbsent('error', 'spend_reserve_reached'), paymentSkipped);
  }
  allowanceHeld = true;

  if (ctx.seasonCap !== null) {
    const claimed = await claimSignupHelpAttempt(database, {
      familyId: input.familyId,
      seasonKey: ctx.seasonKey,
      cap: ctx.seasonCap,
      now: input.now,
    });
    if (!claimed.ok) {
      await recordBrowserUseCost(database, {
        offerId: ctx.offerId,
        familyId: input.familyId,
        sessionCostUsd: '0',
        sessionId: null,
        now: input.now,
        readCost,
      });
      return {
        skipped: 'season_cap',
        signupHelpSeason: signupHelpSeasonFacts({
          used: claimed.attempted,
          cap: ctx.seasonCap,
          resetsOn: ctx.resetsOn,
        }),
      };
    }
    seasonClaimed = true;
  }

  const runOnce = (emailCode?: string) =>
    runner.run({
      familyId: input.familyId,
      correlationId: ctx.offerId,
      registrationUrl: ctx.href,
      identity: ctx.identity,
      fieldsAllowed: ctx.fieldsAllowed,
      session: ctx.session,
      approvedPriceCents: ctx.approvedPriceCents,
      payment: null,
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
      proxyCountryCode: browserUseProxyFor(ctx.providerHost),
      credentials: engine.credentials,
      accountCreate: resumeFlags.accountCreate,
      generatedAccount: resumeFlags.generatedAccount,
      generatedAccountSignIn: resumeFlags.generatedAccountSignIn,
      ...(ctx.paymentForcedOff ? { siteTermsAccepted: true } : {}),
      ...(emailCode ? { emailCode } : {}),
      readActivationLink: () =>
        probeFamilyActivationLink(database, {
          familyId: input.familyId,
          parentUserId: input.parentUserId,
          providerHost: ctx.providerHost,
          now: input.now,
          accountEmail: ctx.identity.parentEmail,
        }),
    });
  let result: BrowserUseSignupResult;
  try {
    result = await runOnce();
    if (
      ctx.paymentForcedOff &&
      result.outcome === 'needs_human' &&
      result.detail === 'verification_code'
    ) {
      const read = await readFamilyGmailVerification(database, {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        providerHost: ctx.providerHost,
        now: input.now,
      });
      if (read.secret) {
        result = await runOnce(read.secret);
      } else {
        const prior = await loadPersistedAuto(database, {
          offerId: ctx.offerId,
          familyId: input.familyId,
        });
        const base = prior?.state ?? freshAutoRun({ hasStoredLogin: engine.credentials !== null });
        await savePersistedAuto(database, {
          offerId: ctx.offerId,
          familyId: input.familyId,
          parentUserId: input.parentUserId,
          state: {
            ...base,
            phase: 'awaiting_parent_code',
            parentSaidYes: true,
            hasStoredLogin: base.hasStoredLogin || engine.credentials !== null,
            actions: base.actions.includes('yes') ? base.actions : ['yes', ...base.actions],
            verifyChannel: 'email',
          },
          required: prior?.required ?? [],
          now: input.now,
          releaseClaim: false,
        });
        await recordBrowserUseCost(database, {
          offerId: ctx.offerId,
          familyId: input.familyId,
          sessionCostUsd: result.sessionCostUsd,
          sessionId: result.sessionId,
          now: input.now,
          readCost,
        });
        return {
          claimed: true,
          outcome: 'awaiting_parent',
          reply: null,
          deliverOnThread: false,
        };
      }
    }
    if (
      ctx.paymentForcedOff &&
      (result.detail === 'pending_approval' || result.detail === 'account_approved')
    ) {
      await recordBrowserUseCost(database, {
        offerId: ctx.offerId,
        familyId: input.familyId,
        sessionCostUsd: result.sessionCostUsd,
        sessionId: result.sessionId,
        now: input.now,
        readCost,
      });
      const pendingSince =
        typeof result.approvalAtMs === 'number' && result.approvalAtMs > 0
          ? new Date(result.approvalAtMs)
          : null;
      if (result.detail === 'account_approved') {
        await holdApprovedSignIn(database, {
          offerId: ctx.offerId,
          familyId: input.familyId,
          parentUserId: input.parentUserId,
          now: input.now,
          pendingSince,
        });
        if (ctx.signInResume !== true) {
          await resumeApprovedAccountRun(
            database,
            {
              offerId: ctx.offerId,
              familyId: input.familyId,
              parentUserId: input.parentUserId,
              now: input.now,
            },
            deps,
          );
        }
        return {
          claimed: true,
          outcome: 'pending_approval',
          reply: null,
          deliverOnThread: false,
        };
      }
      await parkPendingApproval(
        database,
        {
          offerId: ctx.offerId,
          familyId: input.familyId,
          parentUserId: input.parentUserId,
          childFirstName: ctx.identity.childFirstName,
          activityLabel: ctx.activityLabel,
          registrationUrl: ctx.href,
          now: input.now,
          pendingSince,
        },
        { transport: deps.transport ?? null },
      );
      return {
        claimed: true,
        outcome: 'pending_approval',
        reply: null,
        deliverOnThread: false,
      };
    }
  } catch (err) {
    console.warn(
      {
        familyId: input.familyId,
        offerId: ctx.offerId,
        error: err instanceof Error ? err.name : 'unknown',
      },
      'authorized signup: browser use engine threw',
    );
    if (err instanceof BrowserUseEngineThrew) {
      // The engine reports the ids it had created; a started session keeps its hold.
      return done(
        {
          ...browserUseAbsent('error', 'engine_threw'),
          runId: err.runId,
          sessionId: err.sessionId,
          browserId: err.browserId,
          sessionCostUsd: err.sessionCostUsd,
        },
        paymentSkipped,
      );
    }
    sessionMayExist = true;
    return done(browserUseAbsent('error', 'engine_threw'), paymentSkipped);
  }
  if (result.detail === 'captcha_solver') {
    await pageOps(database, { site: 'registration_captcha_solver', facts: {}, ref: ctx.offerId });
  }
  if (ctx.paymentForcedOff && result.outcome === 'needs_human' && result.detail === 'captcha') {
    await recordBrowserUseCost(database, {
      offerId: ctx.offerId,
      familyId: input.familyId,
      sessionCostUsd: result.sessionCostUsd,
      sessionId: result.sessionId,
      now: input.now,
      readCost,
    });
    if (ctx.creatingAccount) {
      const language = await readParentLanguage(database, {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
      });
      const bubble = await (deps.accountLinkWrite ?? writeAccountLink)(() => defaultAskClient(), {
        language,
        kind: 'create',
      });
      const prior = await loadPersistedAuto(database, {
        offerId: ctx.offerId,
        familyId: input.familyId,
      });
      const base = prior?.state ?? freshAutoRun();
      const actions: typeof base.actions = base.actions.includes('yes')
        ? [...base.actions]
        : ['yes', ...base.actions];
      if (bubble && !actions.includes('account_link')) actions.push('account_link');
      await savePersistedAuto(database, {
        offerId: ctx.offerId,
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        state: {
          ...base,
          phase: 'awaiting_parent_account',
          parentSaidYes: true,
          accountLinkSent: bubble !== null || base.accountLinkSent,
          actions,
          captcha: result.captcha ?? base.captcha,
        },
        required: prior?.required ?? [],
        now: input.now,
        releaseClaim: false,
      });
      if (!bubble) {
        await pageOps(database, {
          site: 'registration_walkthrough_unwritten',
          facts: { reason: 'account_link_unwritten' },
          ref: ctx.offerId,
        });
        return {
          claimed: true,
          outcome: 'awaiting_parent',
          reply: null,
          deliverOnThread: false,
          unsent: 'reply_unwritten',
        };
      }
      return {
        claimed: true,
        outcome: 'awaiting_parent',
        reply: null,
        replies: [bubble, ctx.href],
        deliverOnThread: true,
      };
    }
    return handWalkthrough({
      database,
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      offerId: ctx.offerId,
      childFirstName: ctx.identity.childFirstName,
      sessionLabel: ctx.activityLabel,
      lane: {
        kind: 'walkthrough',
        platform: 'unknown',
        url: ctx.href,
        handoff: 'link_follows',
        steps: [],
      },
      ...(deps.walkthroughWrite ? { write: deps.walkthroughWrite } : {}),
      finish: () => finish(database, input, ctx.offerId, 'handed_back'),
    });
  }
  return done(result, paymentSkipped);
}

export type SignupPaymentSkipped = 'payment_flag_off' | 'no_bound_approval';

/** Rule #7 for sign-ups: the cap is the price the parent approved, never above $500. */
export function signupSpendingCap(approvedPriceCents: number) {
  return async (
    _familyId: string,
    cost: { amountUsd: number; category: string },
  ): Promise<{ ok: boolean; reason: string }> => {
    const cents = Math.round(cost.amountUsd * 100);
    if (cents > approvedPriceCents) {
      return {
        ok: false,
        reason: `amount ${cents} exceeds the approved price ${approvedPriceCents}`,
      };
    }
    if (cents > LINK_SPEND_CEILING_CENTS) {
      return {
        ok: false,
        reason: `amount ${cents} exceeds the ${LINK_SPEND_CEILING_CENTS} ceiling`,
      };
    }
    return { ok: true, reason: 'within the approved price and the sign-up ceiling' };
  };
}

/**
 * VIL-682: a card needs an approval bound to the terms Hale read from the page. A one-shot ask
 * never carries one (an ask with terms is handed back before any run), so its run stops at
 * checkout whatever the payment switch says, and the parent pays in the live view.
 */
function signupPaymentSkipped(familyId: string): SignupPaymentSkipped {
  return browserUseSignupPaymentEnabled(familyId) ? 'no_bound_approval' : 'payment_flag_off';
}

async function resolveBrowser(deps: SignupRunDeps): Promise<SignupRuntimeAcquire> {
  if (deps.browser !== undefined) {
    return { runtime: 'local', browser: deps.browser, skipped: null, missing: [] };
  }
  const { acquireSignupBrowser } = await import('./runtime/acquire');
  return acquireSignupBrowser();
}

async function reportDoor(database: Database, input: SignupRunInput): Promise<ReportDoor> {
  const target = await familyOutboundTarget(database, input.familyId);
  return chooseReportDoor({
    groupChatId: target.channel === 'group' ? target.chatId : null,
    existingThread: input.existingThread,
  });
}

async function markFromPending(
  database: Database,
  input: SignupRunInput,
  offerId: string,
  sessionId: string | null,
): Promise<void> {
  await markOffer(database, {
    offerId,
    familyId: input.familyId,
    from: 'pending',
    status: 'handed_back',
    sessionId,
    messageId: input.inboundChannelMessageId,
    now: input.now,
  });
}

async function finish(
  database: Database,
  input: SignupRunInput,
  offerId: string,
  status: 'completed' | 'handed_back',
): Promise<void> {
  await markOffer(database, {
    offerId,
    familyId: input.familyId,
    from: 'submitting',
    status,
    now: input.now,
  });
  if (status === 'completed') {
    noteTaskCompleted({ familyId: input.familyId, type: 'registration', source: 'browser_use' });
  }
}

function labelFor(offer: { sessions: { id: string; label: string }[] }, sessionId: string): string {
  return offer.sessions.find((item) => item.id === sessionId)?.label ?? '';
}

interface ReplyFacts {
  offerId: string;
  outcome: string;
  reason: SignupStopReason | BrowserUseHandoff['detail'] | null;
  link: string;
  signupHelpSeason?: SignupHelpSeasonFacts;
  /** Browser Use only. Elsewhere a set link is the registration page. */
  linkIs?: SignupOutcomeFacts['linkIs'];
  /** Browser Use live view only. */
  holdMinutes?: number | null;
  /** Browser Use only: the details the parent fills the form with, after a 1:1 yes. */
  pack?: InfoPackSlot[];
  /** Browser Use only: the yes came from the group, or from a thread Hale cannot place. */
  inGroup?: boolean;
  prefilled: string[];
  host: string | null;
  /** Session label for the completed line. */
  sessionLabel?: string;
  /** Named reason the runtime handed back no browser. Absent when a browser ran. */
  runtimeSkipped?: SignupRuntimeSkipped | null;
  /** Set when a rush signal stopped the run. Prefill values stay out of the audit. */
  rush?: RushHandoff | null;
  /** Evidence of a booking. `completed` without it is reported as `unconfirmed`. */
  confirmation?: SignupConfirmation;
  /** The consent read's clarifying question, for `clarify`. */
  question?: string;
  /** Not a text about an open ask: the parent's next bare yes still answers the one before. */
  leavesAskOrder?: boolean;
  /** This reply is the new ask. A tapback on the previous bubble is not a yes. */
  askAgain?: boolean;
  /** The price this reply is about, when it changed. */
  shownPriceCents?: number | null;
  /** The run said the price changed and no new price could be read. */
  priceUnread?: boolean;
}

/**
 * What proves a booking: the provider's confirmation page, its booking API saying
 * booked, or a confirmation number the Browser Use run captured.
 */
export type SignupConfirmation =
  | { kind: 'page' }
  | { kind: 'connector'; connector: string }
  | { kind: 'confirmation_number' };

/**
 * Never claim success without a confirmation. The only way to report
 * `completed` is to carry the evidence; anything else is `unconfirmed`.
 */
export function confirmedOutcome(facts: { outcome: string; confirmation?: SignupConfirmation }): {
  outcome: string;
  confirmed: boolean;
} {
  if (facts.outcome !== 'completed') return { outcome: facts.outcome, confirmed: false };
  if (!facts.confirmation) return { outcome: 'unconfirmed', confirmed: false };
  return { outcome: 'completed', confirmed: true };
}

/** The consent read sees the child's first name and never their id. Currency stays unset. */
async function readSignupConsent(
  database: Database,
  input: SignupRunInput,
  offer: PendingSignupOffer,
  reader: SignupConsentReader,
): Promise<SignupConsentReading | null> {
  return reader.read({
    text: input.body,
    offer,
    childFirstName: await childFirstName(database, {
      familyId: input.familyId,
      childId: offer.childId,
    }),
  });
}

let cachedConsentReader: SignupConsentReader | null = null;
let cachedOutcomeWriter: SignupOutcomeWriter | null = null;

function defaultConsentReader(): SignupConsentReader {
  cachedConsentReader ??= createSignupConsentReader(() => resolveReplyClient(undefined));
  return cachedConsentReader;
}

function defaultOutcomeWriter(): SignupOutcomeWriter {
  cachedOutcomeWriter ??= createSignupOutcomeWriter(() => resolveReplyClient(undefined));
  return cachedOutcomeWriter;
}

/** A rush sign-up is the parent's: hand over the open time, the link and the prefill. */
export interface RushHandoff {
  signal: RushSignal;
  opensAt: string | null;
  link: string;
  prefill: InfoPackSlot[];
}

const RUSH_STOPS: ReadonlySet<string> = new Set<RushSignal>([
  'waiting_room',
  'resident_verification',
  'timed_open',
]);

function rushHandoff(
  reason: SignupStopReason,
  pageText: string,
  link: string,
  identity: SignupIdentity,
): RushHandoff | null {
  if (!RUSH_STOPS.has(reason)) return null;
  return {
    signal: reason as RushSignal,
    opensAt: rushOpensAt(pageText),
    link,
    prefill: signupInfoPack(identity),
  };
}

type YesThread = 'private' | 'group' | 'unresolved';

/**
 * Where the yes arrived: the inbound row's group bit, or SMS, which has no group. A null
 * bit on iMessage (a row stored before the bit existed) is `unresolved` and read as the
 * group; the router already refuses such turns (`group_unscoped`), so this only fails
 * closed if one ever gets through.
 */
async function yesThread(database: Database, input: SignupRunInput): Promise<YesThread> {
  const id = input.inboundChannelMessageId;
  if (!id || !isUuid(id)) return 'unresolved';
  const [row] = await database
    .select({ inGroup: schema.channelMessages.inGroup, channel: schema.channelMessages.channel })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.id, id),
        eq(schema.channelMessages.familyId, input.familyId),
        eq(schema.channelMessages.direction, 'in'),
      ),
    )
    .limit(1);
  if (!row) return 'unresolved';
  if (row.inGroup !== null) return row.inGroup ? 'group' : 'private';
  return row.channel === 'sms' ? 'private' : 'unresolved';
}

/** Outcomes where the parent fills the provider's form next, so the pack helps. */
function parentFillsForm(handoff: BrowserUseHandoff): boolean {
  if (handoff.outcome === 'needs_human') return handoff.detail !== 'unconfirmed';
  return (
    handoff.outcome === 'needs_login' || handoff.outcome === 'rush' || handoff.outcome === 'error'
  );
}

/**
 * The live view only after a 1:1 yes, so the parent can finish the filled page.
 * Nothing after a confirmed booking. A payment stop with no live view uses the
 * provider checkout page. Every other stop uses the public registration page.
 */
function handoffLink(
  handoff: BrowserUseHandoff,
  registrationUrl: string,
  privately: boolean,
  confirmed: boolean,
): { link: string; linkIs: SignupOutcomeFacts['linkIs'] } {
  if (confirmed) return { link: '', linkIs: null };
  if (privately && handoff.liveViewUrl !== null) {
    return { link: handoff.liveViewUrl, linkIs: 'live_browser' };
  }
  const checkout = handoff.outcome === 'reached_checkout' ? handoff.checkoutUrl : null;
  if (checkout) {
    const allowed = registrationUrlAllowed(checkout);
    if (allowed.ok) return { link: allowed.href, linkIs: 'registration_page' };
  }
  return { link: registrationUrl, linkIs: 'registration_page' };
}

function browserUseReplyFacts(
  handoff: BrowserUseHandoff,
  ctx: {
    offerId: string;
    href: string;
    host: string | null;
    identity: SignupIdentity;
    session: { label: string };
  },
  privately: boolean,
  rush: RushHandoff | null,
  requirePage = false,
): ReplyFacts {
  // A confirmation number the run reported is not the page. Verified confirmation
  // tells the parent they are in only after the page is read, which this lane does not do.
  const confirmed =
    handoff.outcome === 'completed' && handoff.confirmationNumber !== null && !requirePage;
  const { link, linkIs } = handoffLink(handoff, ctx.href, privately, confirmed);
  const holdMinutes =
    linkIs === 'live_browser' && handoff.holdExpiresAt
      ? Math.max(0, Math.floor((handoff.holdExpiresAt.getTime() - Date.now()) / 60_000))
      : null;
  const pack =
    privately && linkIs === 'registration_page' && parentFillsForm(handoff)
      ? signupInfoPack(ctx.identity)
      : [];
  return {
    offerId: ctx.offerId,
    outcome: handoff.outcome,
    reason: handoff.detail === 'none' ? null : handoff.detail,
    link,
    linkIs,
    holdMinutes,
    ...(pack.length > 0 ? { pack } : {}),
    inGroup: !privately,
    prefilled: [],
    host: ctx.host,
    sessionLabel: ctx.session.label,
    rush,
    ...(confirmed ? { confirmation: { kind: 'confirmation_number' as const } } : {}),
  };
}

async function replyFor(
  database: Database,
  input: SignupRunInput,
  deps: SignupRunDeps,
  door: ReportDoor,
  rawFacts: ReplyFacts,
): Promise<SignupRunResult> {
  const checked = confirmedOutcome(rawFacts);
  const facts: ReplyFacts = {
    ...rawFacts,
    outcome: checked.outcome,
    reason:
      checked.outcome === 'unconfirmed' && rawFacts.reason === null
        ? 'unconfirmed'
        : rawFacts.reason,
  };
  const writer = deps.outcomeWriter ?? defaultOutcomeWriter();
  const signupHelpSeason = facts.signupHelpSeason ?? deps.signupHelpSeason;
  // A held turn sends nothing, so the pack and the live view never go to the model.
  const line: string | null =
    door.kind === 'held'
      ? null
      : await writer.write({
          outcome: facts.outcome,
          reason: facts.reason,
          confirmed: checked.confirmed,
          sessionLabel: facts.sessionLabel ? collapseSignupFact(facts.sessionLabel) : null,
          link: facts.link,
          linkIs: facts.linkIs ?? (facts.link ? 'registration_page' : null),
          holdMinutes: facts.holdMinutes ?? null,
          audience: door.kind === 'group' || facts.inGroup === true ? 'group' : 'direct',
          prefilled: facts.prefilled,
          ...(facts.pack
            ? {
                pack: facts.pack.map((item) => ({
                  slot: item.slot,
                  value: collapseSignupFact(item.value),
                })),
              }
            : {}),
          rush: facts.rush
            ? {
                signal: facts.rush.signal,
                opensAt: facts.rush.opensAt,
                prefillSlots: facts.rush.prefill.map((item) => item.slot),
              }
            : null,
          question: facts.question ?? null,
          language: await readParentLanguage(database, {
            familyId: input.familyId,
            parentUserId: input.parentUserId,
          }),
          ...(signupHelpSeason ? { signupHelpSeason } : {}),
          ...(facts.shownPriceCents != null ? { shownPriceCents: facts.shownPriceCents } : {}),
          ...(facts.priceUnread ? { priceUnread: true } : {}),
          ...(input.approvedByFirstName ? { approvedByFirstName: input.approvedByFirstName } : {}),
        });
  await writeAudit(database, input, facts.offerId, {
    step: 'report',
    outcome: facts.outcome,
    reason: facts.reason,
    replied: line !== null,
    door: door.kind,
    host: facts.host,
    fieldsFilled: facts.prefilled,
    ...(facts.runtimeSkipped ? { runtimeSkipped: facts.runtimeSkipped } : {}),
    ...(facts.rush ? { rushSignal: facts.rush.signal, rushOpensAt: facts.rush.opensAt } : {}),
  });
  const rush = facts.rush ? { rush: facts.rush } : {};
  const stamp = facts.leavesAskOrder
    ? undefined
    : askStamp(
        database,
        {
          familyId: input.familyId,
          parentUserId: input.parentUserId,
          offerIds: [facts.offerId],
        },
        facts.askAgain ? { mode: 'replace' } : undefined,
      );
  if (door.kind === 'held') {
    await pageUnheardPlan(database, facts.offerId, 'nothing');
    return { ...rush, claimed: true, outcome: facts.outcome, reply: null, deliverOnThread: false };
  }
  if (line === null) {
    // No reply model or no acceptable draft: nothing is sent, and there is no fixed fallback.
    console.warn({ outcome: facts.outcome }, 'authorized signup: outcome reply unwritten');
    await pageUnwrittenReply(database, facts.offerId);
    return {
      ...rush,
      claimed: true,
      outcome: facts.outcome,
      reply: null,
      deliverOnThread: false,
      unsent: 'reply_unwritten',
    };
  }
  const delivered = outcomeReplies(line, facts.link);
  const ownLink = facts.link && delivered.includes(facts.link) ? facts.link : null;
  const prose = delivered.filter((bubble) => bubble !== ownLink).join('\n\n');
  if (door.kind === 'group') {
    const send =
      deps.deliverGroup ?? ((item: GroupSignupDelivery) => sendSignupToGroup(database, item));
    const status = await send({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      chatId: door.chatId,
      body: prose.length > 0 ? prose : line,
      ...(prose.length > 0 && ownLink ? { link: ownLink } : {}),
      dedupeKey: `authorized_signup:${facts.offerId}:${facts.outcome}`,
      now: input.now,
      stamp,
    });
    if (status === 'sent' || status === 'already_sent') {
      return {
        ...rush,
        claimed: true,
        outcome: facts.outcome,
        reply: null,
        deliverOnThread: false,
      };
    }
    console.warn(
      { familyId: input.familyId, offerId: facts.offerId, outcome: facts.outcome },
      'authorized signup: group door failed, replying on the thread the parent opened',
    );
    if (!input.existingThread) {
      await pageUnheardPlan(database, facts.offerId, 'nothing');
      return {
        ...rush,
        claimed: true,
        outcome: facts.outcome,
        reply: null,
        deliverOnThread: false,
      };
    }
  }
  return {
    ...rush,
    claimed: true,
    outcome: facts.outcome,
    reply: line,
    ...(delivered.length > 1 ? { replies: delivered } : {}),
    deliverOnThread: true,
    ...(stamp ? { stamp } : {}),
  };
}

/**
 * A later approval mail. Signs in with the account this signup already created
 * and sends the outcome the run writes. A missing transport is named, not a success.
 */
export async function resumeApprovedAccountRun(
  database: Database,
  input: { offerId: string; familyId: string; parentUserId: string; now: Date },
  deps: SignupRunDeps,
): Promise<void> {
  const parked = await loadSignupOffer(database, {
    offerId: input.offerId,
    familyId: input.familyId,
  });
  if (!parked || parked.parentUserId !== input.parentUserId) return;
  if (parked.persisted.state.signInResume !== true) return;
  const claimed = await markOffer(database, {
    offerId: input.offerId,
    familyId: input.familyId,
    from: 'planned',
    status: 'submitting',
    now: input.now,
  });
  if (!claimed) return;
  await database
    .update(schema.authorizedSignupOffers)
    .set({
      planLeaseUntil: new Date(input.now.getTime() + ONE_SHOT_SUBMIT_LEASE_MS),
      updatedAt: input.now,
    })
    .where(
      and(
        eq(schema.authorizedSignupOffers.id, input.offerId),
        eq(schema.authorizedSignupOffers.familyId, input.familyId),
        eq(schema.authorizedSignupOffers.status, 'submitting'),
      ),
    );
  const result = await startParkedBrowser(
    database,
    {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      body: '',
      inboundChannelMessageId: null,
      existingThread: false,
      now: input.now,
    },
    deps,
    parked,
  );
  if (!result.deliverOnThread) return;
  const bubbles = (result.replies ?? (result.reply ? [result.reply] : []))
    .map((bubble) => bubble.trim())
    .filter((bubble) => bubble.length > 0);
  if (bubbles.length === 0) return;
  if (!deps.transport) {
    console.info(
      { absent: 'transport', offerId: input.offerId },
      'signup pending approval: resume reply not sent',
    );
    await pageOps(database, {
      site: 'registration_text_unwritten',
      facts: { moment: 'run_notice' },
      ref: input.offerId,
    });
    return;
  }
  await deliverSignupBubbles(database, deps.transport, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    bubbles,
    link: null,
    dedupeKey: `signup-approval-resume:${input.offerId}`,
    now: input.now,
    offerIds: [input.offerId],
  });
}

async function writeAudit(
  database: Database,
  input: SignupRunInput,
  offerId: string | null,
  after: Record<string, unknown>,
): Promise<void> {
  await database.insert(schema.auditLog).values({
    familyId: input.familyId,
    actor: input.parentUserId,
    actionTaken: 'authorized_signup_step',
    targetTable: 'authorized_signup_offers',
    targetId: offerId,
    after: redactSignupAudit(after),
  });
}
