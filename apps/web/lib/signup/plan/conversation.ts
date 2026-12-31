import { type Database, schema } from '@hale/db';
import { and, eq, ne } from 'drizzle-orm';
import { entitlementsForFamily } from '~/lib/billing/max-entitlements';
import { parentSeasonClock } from '~/lib/channel/family-tz';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { pageOps } from '~/lib/monitoring/failure-page';
import type { RegistrationPageFetch } from '~/lib/registration/page';
import { signupProviderHost } from '../activenet-host';
import {
  type AskPlace,
  PICK_ASK_BACK_QUESTION,
  PLAN_ASK_BACK_QUESTION,
  stoppedTurn,
} from '../asks';
import { autoRegistrationEnabled } from '../auto-registration/flag';
import type { writeFieldAsk } from '../auto-registration/parent-ask';
import {
  clearFieldDecisionHold,
  fieldDecisionStillHeld,
  releaseFieldDecisionClaim,
} from '../auto-registration/persist';
import {
  browserUseSignupHardeningEnabled,
  browserUseSignupPaymentEnabled,
} from '../browser-use/flag';
import { signupProviderEmailEnabled } from '../flag';
import { namesFacts } from '../parent-quote';
import type { SignupRunInput, SignupRunResult } from '../run';
import { claimSignupHelpAttempt, releaseSignupHelpAttempt } from '../signup-help-season';
import { type SiteChoice, siteChoiceSchema } from '../site-choices';
import { askStamp, markOffer, recordSignupOffer } from '../store';
import {
  boundPriceCents,
  childFor,
  planReadTerms,
  taxBoundFor,
  termsTimeZone,
  writerTerms,
} from '../terms/ask';
import { bindApproval } from '../terms/bind';
import { boundWallClock } from '../terms/cart';
import { type DobReader, acceptDobReading, createDobReader } from '../terms/dob-reader';
import { ageFitFromRule, ageFitFromStored } from '../terms/evaluate';
import { registrationPreflightEnabled } from '../terms/flag';
import { priorChargeMayExist } from '../terms/prior-charge';
import { rememberExactDobForChild } from '../terms/remember-exact-dob';
import {
  type SignupTermsRead,
  type SignupTermsRow,
  askIsOnTerms,
  loadSignupTerms,
  someOfferHasTerms,
  termsAskStamp,
} from '../terms/store';
import type { SignupTermsShown } from '../terms/types';
import type { SignupSession } from '../types';
import { decideFieldsAfterClaim, fieldAskAfterPlanYes } from './fill-ask';
import { signupPendingTurnRecoveryEnabled } from './flag';
import { type MismatchReader, createMismatchReader } from './mismatch-reader';
import { noticeOpensAt } from './open-clock';
import { hasPlanNotice } from './prep';
import {
  type ProviderEmailFacts,
  type ProviderEmailWriter,
  anchoredAskMessageId,
  createProviderEmailWriter,
  oneAllowedProviderEmail,
  pageWrittenOn,
  providerEmailAskBody,
  providerEmailAskStamp,
  providerEmailHash,
  providerEmailKnownHosts,
  providerEmailViolations,
  readProviderEmailAsk,
} from './provider-email';
import {
  type PlanNaming,
  type PlanReadAudit,
  type PlanReadOffer,
  type PlanReader,
  type PlanReading,
  createPlanReader,
  planReadAuditOf,
  untrustedActivityLabel,
} from './reader';
import {
  type ConversablePlan,
  approveSignupPlan,
  cancelSignupPlan,
  parkSignupPlan,
  writePlanAudit,
} from './store';
import { planReplyMode } from './towns';
import {
  type PlanReplyFacts,
  type PlanReplyMoment,
  type PlanReplySession,
  type PlanReplyTerms,
  type PlanReplyWriter,
  createPlanReplyWriter,
  latestParentWords,
  planReplyBody,
  withActivityLabel,
} from './writer';

export interface PlanTurnDeps {
  /** Reads the parent's yes or take-back. Undefined uses the reply model. */
  planReader?: PlanReader;
  /** Reads a message outside the private thread, where only a take-back acts. Same default. */
  takeBackReader?: PlanReader;
  /** Writes the reply. Undefined uses the reply model. */
  planWriter?: PlanReplyWriter;
  /** Reads a pick after the site's options did not match. Undefined uses the reply model. */
  mismatchReader?: MismatchReader;
  /** Writes the provider email. Undefined uses the reply model. */
  providerEmailWriter?: ProviderEmailWriter;
  /**
   * Sends the provider email from the parent's Gmail, only to the address the parent
   * was shown. `unbound` means it was not sent. A missing sender is `not_configured`.
   */
  sendProviderEmail?: (input: {
    familyId: string;
    actorUserId: string;
    offerId: string;
    to: string;
    subject: string;
    body: string;
  }) => Promise<'sent' | 'unbound' | undefined>;
  /** True when this sender holds a group seat that may not authorize a sign-up. */
  declineSeat?: () => Promise<boolean>;
  /** VIL-715 · reads a date of birth from a reply to Hale's ask for it. */
  dobReader?: DobReader;
  /** Registration page read when a yes may still need a field. */
  fetchRegistrationPage?: (url: string) => Promise<RegistrationPageFetch>;
  fieldAskWrite?: typeof writeFieldAsk;
}

/**
 * How a plan turn bound this ask: it was the parent's newest (`newest`), or their words
 * named it (`tokens`: see {@link PlanNaming}). Recorded on the reply audit row.
 */
type PlanBinding = 'newest' | PlanNaming;

/**
 * The ask Hale asked last takes the parent's words unnamed; any other only words that name
 * it, and then only as far as a question back.
 */
function binding(newest: boolean, named: PlanNaming | null): PlanBinding | null {
  return newest ? 'newest' : named;
}

/**
 * Whether the parent's answer moves this plan rather than making Hale ask about it: it is
 * their newest ask, or the sign-up ask Hale asked about last and their own words name it in
 * whole words while only an open question outranks it (`AskPlace.laneNewest`).
 */
function binds(place: AskPlace, named: PlanNaming | null): boolean {
  return place.newest || (place.laneNewest && named === 'tokens');
}

/**
 * VIL-558 · the day-before plan conversation, for one plan ask among the live asks Hale
 * made this parent (`loadLiveAsks`, which holds only their own; the walk over them is
 * `runAuthorizedSignup`). A model reads the parent's words ({@link PlanReader}); a yes calls
 * `approveSignupPlan`, a take-back calls `cancelSignupPlan` (or closes the offer when it was
 * never approved). Every claimed turn writes one audit row and a model-written reply.
 *
 * `unrelated` hands the message to the next ask, of either lane. A yes or take-back moves
 * only the ask Hale asked the parent about last, whatever its status: a yes to that plan once
 * it is approved reads as unrelated, and no other ask takes it. Words that name another plan
 * (its program or site) never move it: Hale asks about it instead, and once that question
 * went out it is the ask asked last, so the parent's next answer is its. A yes or take-back
 * that does not name a plan Hale did not ask last stops the turn, and so does a reading that
 * failed: it is never carried on to the next ask. Nothing moves, and nothing is asked, from a
 * group seat that may not authorize a sign-up. A stopped turn is unclaimed, logged and named.
 */
export async function runPlanAsk(
  database: Database,
  input: SignupRunInput,
  deps: PlanTurnDeps,
  plan: ConversablePlan,
  place: AskPlace,
): Promise<SignupRunResult | 'unrelated'> {
  if (plan.availability && plan.availability.kind === 'options_mismatch') {
    return runMismatchTurn(database, input, deps, plan, place);
  }
  // VIL-715: a pending ask that has terms is read, and bound, against them, whatever the flag
  // says now. The flag decides only what a new ask is, and what an ask with no row does.
  const termsRead =
    plan.status === 'pending'
      ? await loadSignupTerms(database, { offerId: plan.offerId, familyId: input.familyId })
      : null;
  const terms = termsRead?.status === 'read' ? termsRead.row : null;
  let declined: boolean | undefined;
  const seatDeclined = async () => {
    if (!deps.declineSeat) return false;
    declined ??= await deps.declineSeat();
    return declined;
  };
  // A seat that may not authorize a sign-up answers no question about the child either.
  if (terms && place.newest && !(await seatDeclined())) {
    const answered = await runDobTurn(database, input, deps, plan, terms);
    if (answered) return answered;
  }
  // A date volunteered after the offer, and not as the answer to Hale's date ask, is
  // stored here so the yes and the later run can recompute the age fit.
  if (input.body.trim() && !(await seatDeclined())) {
    const child = await childAgeRow(database, input.familyId, plan.childId);
    if (child) {
      try {
        await rememberExactDobForChild(database, {
          familyId: input.familyId,
          actorUserId: input.parentUserId,
          child,
          texts: [input.body],
          now: input.now,
          reader: deps.dobReader,
        });
      } catch (err) {
        console.warn(
          { reason: err instanceof Error ? err.name : 'unknown' },
          'signup plan: birth date not stored',
        );
      }
    }
  }
  const reader = deps.planReader ?? createPlanReader(() => resolveReplyClient(undefined));
  const reading: PlanReading | null = await reader.read({
    text: input.body,
    offer: await planReadOffer(database, input, plan, termsRead),
  });
  if (!reading) return stopped('plan_unread', plan);
  if (reading.verdict === 'unrelated') return 'unrelated';

  if (reading.verdict === 'unclear') {
    // A question back about an older plan its words never named would leave the parent's
    // next bare yes to the newest ask: it passes on instead.
    const boundBy = binding(place.newest, reading.named);
    if (!boundBy) return 'unrelated';
    // The question may be whether the stated price is okay, so the writer needs it. A
    // seat that may not authorize this sign-up is not told a price.
    const statesPrice = terms && !(await seatDeclined());
    return reply(database, input, deps, plan, 'clarify', {
      question: reading.question,
      boundBy,
      readAudit: planReadAuditOf(reading),
      ...(statesPrice ? { terms: writerTerms(terms.shown) } : {}),
    });
  }

  const boundBy = binding(place.newest, reading.named);
  if (!boundBy) return stopped('plan_unnamed', plan);
  if (await seatDeclined()) return groupSeatDeclined();
  if (!binds(place, reading.named)) {
    return reply(database, input, deps, plan, 'clarify', {
      question: PLAN_ASK_BACK_QUESTION,
      boundBy,
      readAudit: planReadAuditOf(reading),
    });
  }

  if (reading.verdict === 'take_back') {
    return applyTakeBack(database, input, deps, plan, {
      boundBy,
      readAudit: planReadAuditOf(reading),
    });
  }

  if (!input.inboundChannelMessageId) {
    return reply(database, input, deps, plan, 'refused', {
      refusal: 'not_stored',
      boundBy,
      readAudit: planReadAuditOf(reading),
    });
  }
  if (
    termsRead !== null &&
    (termsRead.status !== 'none' || registrationPreflightEnabled(input.familyId))
  ) {
    return approveOnTerms(
      database,
      input,
      deps,
      plan,
      termsRead,
      reading,
      boundBy,
      planReadAuditOf(reading),
    );
  }
  const holdFieldDecision = autoRegistrationEnabled();
  const approved = await approveSignupPlan(database, {
    offerId: plan.offerId,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    messageId: input.inboundChannelMessageId,
    choiceIds: reading.choiceIds,
    maxPriceCents: reading.maxPriceCents,
    opensAt: plan.opensAt,
    waiverAccepted: reading.waiverAccepted,
    alreadyOpen: plan.alreadyOpen,
    holdFieldDecision,
    now: input.now,
  });
  if (!approved.ok) {
    return reply(database, input, deps, plan, 'refused', {
      refusal: approved.reason,
      boundBy,
      readAudit: planReadAuditOf(reading),
    });
  }
  const parked = holdFieldDecision
    ? await decideFieldsAfterClaim(database, input, plan, deps)
    : await fieldAskAfterPlanYes(database, input, plan, deps);
  if (parked === 'busy') {
    return {
      claimed: true,
      outcome: 'awaiting_parent',
      reply: null,
      deliverOnThread: false,
      unsent: 'reply_unwritten',
    };
  }
  if (parked && parked !== 'no_field') return parked;
  if (
    holdFieldDecision &&
    !(await fieldDecisionStillHeld(database, { offerId: plan.offerId, familyId: input.familyId }))
  ) {
    return {
      claimed: true,
      outcome: 'plan_cancelled',
      reply: null,
      deliverOnThread: false,
    };
  }
  const approvedReply = await reply(database, input, deps, plan, 'approved', {
    choiceIds: reading.choiceIds,
    maxPriceCents: reading.maxPriceCents,
    waiverAccepted: reading.waiverAccepted,
    boundBy,
    readAudit: planReadAuditOf(reading),
  });
  if (holdFieldDecision && approvedReply.unsent) {
    await releaseFieldDecisionClaim(database, {
      offerId: plan.offerId,
      familyId: input.familyId,
      now: input.now,
    });
    return approvedReply;
  }
  if (holdFieldDecision) {
    await clearFieldDecisionHold(database, {
      offerId: plan.offerId,
      familyId: input.familyId,
      now: input.now,
    });
  }
  return approvedReply;
}

/** The plan as its reader sees it, in the private thread and outside it. */
async function planReadOffer(
  database: Database,
  input: SignupRunInput,
  plan: ConversablePlan,
  termsRead: SignupTermsRead | null,
): Promise<PlanReadOffer> {
  const terms = termsRead?.status === 'read' ? termsRead.row : null;
  const asksWaiver = await hasPlanNotice(database, plan.offerId, 'ask_waiver');
  return {
    // A running plan is the approved plan to its reader: it can only be taken back.
    status: plan.status === 'running' ? 'planned' : plan.status,
    activity: plan.activityLabel,
    host: plan.providerHost,
    opensAt: plan.opensAt,
    sessions: plan.sessions,
    approvedPriceCents: plan.approvedPriceCents,
    plan: plan.plan,
    asksWaiver,
    // The offer's own text asked both, before any later waiver notice. A reply that is
    // only the go-ahead accepts the waiver (reader.ts). A recorded ask_waiver notice
    // keeps the separate-words rule instead.
    bundledWaiver: plan.status === 'pending' && terms !== null && !asksWaiver,
    ...(terms ? { terms: planReadTerms(terms.shown) } : {}),
    ...((termsRead ? termsRead.status !== 'none' : await offerHasTerms(database, input, plan))
      ? { labelsFromPage: true }
      : {}),
  };
}

async function applyTakeBack(
  database: Database,
  input: SignupRunInput,
  deps: PlanTurnDeps,
  plan: ConversablePlan,
  extra: { boundBy: PlanBinding; namesNothing?: boolean; readAudit?: PlanReadAudit },
): Promise<SignupRunResult> {
  if (plan.status === 'pending') {
    await markOffer(database, {
      offerId: plan.offerId,
      familyId: input.familyId,
      from: 'pending',
      status: 'handed_back',
      messageId: input.inboundChannelMessageId,
      now: input.now,
    });
    return reply(database, input, deps, plan, 'declined', extra);
  }
  const cancelled = await cancelSignupPlan(database, {
    offerId: plan.offerId,
    familyId: input.familyId,
    actor: input.parentUserId,
    now: input.now,
  });
  // Gone between the read and now. Or already paying: the take-back is marked, and the
  // sweep tells the parent what the payment did; this lane does not say it was cancelled.
  if (cancelled === 'not_planned' || cancelled === 'paying') {
    return {
      claimed: false,
      outcome: cancelled === 'paying' ? 'plan_cancel_paying' : 'plan_not_planned',
      reply: null,
      deliverOnThread: false,
    };
  }
  return reply(database, input, deps, plan, 'cancelled', extra);
}

/**
 * VIL-760 · a message on a terms ask from outside the asker's private thread, or from one
 * Hale cannot place. A yes grants authority, so it waits for the private thread. A take-back
 * removes it, so it acts here, from any seat, for an ask `loadLiveAsks` says is this sender's.
 * Its reply is written from facts that name no child, class, time or price. `held`: nothing
 * moved, and the turn goes to the coach.
 */
export async function runPlanTakeBack(
  database: Database,
  input: SignupRunInput,
  deps: PlanTurnDeps,
  plan: ConversablePlan,
  place: AskPlace,
): Promise<SignupRunResult | 'unrelated' | 'held'> {
  const termsRead =
    plan.status === 'pending'
      ? await loadSignupTerms(database, { offerId: plan.offerId, familyId: input.familyId })
      : null;
  const reader = deps.takeBackReader ?? createPlanReader(() => resolveReplyClient(undefined));
  const reading = await reader.read({
    text: input.body,
    offer: await planReadOffer(database, input, plan, termsRead),
  });
  if (!reading) return 'held';
  if (reading.verdict === 'unrelated') return 'unrelated';
  if (reading.verdict !== 'take_back') return 'held';
  // No question back can go here, so words that name this ask are enough to take it back.
  const boundBy = binding(place.newest, reading.named);
  if (!boundBy) return 'held';
  return applyTakeBack(database, input, deps, plan, {
    boundBy,
    namesNothing: true,
    readAudit: planReadAuditOf(reading),
  });
}

/** Asked once a date of birth is in: a date is not a yes. */
const TERMS_CONFIRM_QUESTION = 'Now that Hale has the date of birth, should it go ahead?';
const TERMS_DOB_OTHER_QUESTION =
  "The date they gave is someone else's. What is this child's date of birth?";
const TERMS_DOB_UNCLEAR_QUESTION =
  "The date they gave could not be read for certain. What is this child's date of birth, with the month written out?";
const SITE_OPTIONS_QUESTION =
  'Hale cannot email the provider. Which of the options the site currently offers do they want, or should Hale join the waitlist?';

const SITE_OPTIONS_ON_HOLD_QUESTION =
  'Hale cannot email the provider. Which of the options the site currently offers do they want?';

/** Facts for the model. The address, when there is one, is appended after its text. */
const PROVIDER_EMAIL_OFF_QUESTION =
  'Hale is not emailing the provider. Ask which option they want instead.';
const PROVIDER_EMAIL_NONE_QUESTION =
  "Hale has no address on this provider's own domain. Ask which option they want instead.";
const PROVIDER_EMAIL_ASK_QUESTION = [
  'Ask whether Hale should email the provider from their own Gmail about the start they asked for.',
  'The address is added after your text. Do not write an address or a link.',
].join(' ');

async function childAgeRow(database: Database, familyId: string, childId: string) {
  const [child] = await database
    .select({
      id: schema.children.id,
      name: schema.children.name,
      dateOfBirth: schema.children.dateOfBirth,
      dobPrecision: schema.children.dobPrecision,
    })
    .from(schema.children)
    .where(and(eq(schema.children.id, childId), eq(schema.children.familyId, familyId)))
    .limit(1);
  return child ?? null;
}

async function termsZone(database: Database, plan: ConversablePlan, parentUserId: string) {
  const host = signupProviderHost(new URL(plan.registrationUrl).hostname);
  return termsTimeZone(host, await parentTimeZone(database, parentUserId));
}

/**
 * VIL-715 · while Hale's ask for a date of birth stands, a reply that states this child's
 * is stored as the exact date, in the parent's own words, and the age check runs again. A
 * child now outside the band closes the offer. Otherwise Hale asks them to confirm. A date
 * given for someone else is stored nowhere, and Hale asks for this child's. Null: no date
 * in this message, and the turn goes on as usual.
 */
async function runDobTurn(
  database: Database,
  input: SignupRunInput,
  deps: PlanTurnDeps,
  plan: ConversablePlan,
  terms: SignupTermsRow,
): Promise<SignupRunResult | null> {
  if (!(await hasPlanNotice(database, plan.offerId, 'ask_dob'))) return null;
  const child = await childAgeRow(database, input.familyId, plan.childId);
  if (!child || child.dobPrecision === 'exact') return null;
  const reader = deps.dobReader ?? createDobReader(() => resolveReplyClient(undefined));
  if (!child.name) return null;
  const raw = await reader.read({ text: input.body, childFirstName: child.name });
  if (raw?.otherPerson) {
    return reply(database, input, deps, plan, 'clarify', {
      question: TERMS_DOB_OTHER_QUESTION,
      boundBy: 'newest',
    });
  }
  const date = raw ? acceptDobReading(raw, input.body, input.now) : null;
  if (date === null && raw?.date) {
    return reply(database, input, deps, plan, 'clarify', {
      question: TERMS_DOB_UNCLEAR_QUESTION,
      boundBy: 'newest',
    });
  }
  if (date === null) return null;
  const stored = await database.transaction(async (tx) => {
    const childIsThisFamilys = and(
      eq(schema.children.id, child.id),
      eq(schema.children.familyId, input.familyId),
    );
    const [before] = await tx
      .select({
        dateOfBirth: schema.children.dateOfBirth,
        dobPrecision: schema.children.dobPrecision,
      })
      .from(schema.children)
      .where(and(childIsThisFamilys, ne(schema.children.dobPrecision, 'exact')))
      .for('update')
      .limit(1);
    if (!before) return false;
    const after = { dateOfBirth: date, dobPrecision: 'exact' as const };
    await tx
      .update(schema.children)
      .set({ ...after, updatedAt: input.now })
      .where(childIsThisFamilys);
    await tx.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: input.parentUserId,
      actionTaken: 'child_updated',
      targetTable: 'children',
      targetId: child.id,
      before,
      after,
    });
    await writePlanAudit(tx, {
      familyId: input.familyId,
      actor: input.parentUserId,
      offerId: plan.offerId,
      after: { step: 'plan_dob_recorded', host: plan.providerHost },
    });
    return true;
  });
  if (!stored) return null;
  const rule = terms.shown.age.rule;
  const fit = rule
    ? ageFitFromRule(
        rule,
        { id: child.id, dateOfBirth: date, dobPrecision: 'exact' },
        { now: input.now, timeZone: await termsZone(database, plan, input.parentUserId) },
      )
    : 'unknown';
  if (fit === 'outside_band') {
    await markOffer(database, {
      offerId: plan.offerId,
      familyId: input.familyId,
      from: 'pending',
      status: 'handed_back',
      messageId: input.inboundChannelMessageId,
      now: input.now,
    });
    return reply(database, input, deps, plan, 'refused', {
      refusal: 'age_outside_band',
      terms: writerTerms(terms.shown),
      noLink: true,
      boundBy: 'newest',
    });
  }
  return reply(database, input, deps, plan, 'clarify', {
    question: TERMS_CONFIRM_QUESTION,
    boundBy: 'newest',
  });
}

/** A season slot for an ask that counts, claimed before the plan can run. */
async function claimSeasonSlot(
  database: Database,
  input: SignupRunInput,
): Promise<{ ok: true; seasonKey: string | null } | { ok: false }> {
  const [family] = await database
    .select({ planTier: schema.families.planTier })
    .from(schema.families)
    .where(eq(schema.families.id, input.familyId))
    .limit(1);
  const cap = entitlementsForFamily(
    family?.planTier ?? 'free',
    undefined,
    input.familyId,
  ).signupHelpPerSeason;
  if (cap === null) return { ok: true, seasonKey: null };
  const clock = await parentSeasonClock(database, input.parentUserId, input.now);
  if (clock.outcome !== 'season') {
    console.info({ outcome: 'timezone_unset' }, 'signup plans: season cap not claimed, zone unset');
    return { ok: true, seasonKey: null };
  }
  const claim = await claimSignupHelpAttempt(database, {
    familyId: input.familyId,
    seasonKey: clock.key,
    cap,
    now: input.now,
  });
  return claim.ok ? { ok: true, seasonKey: clock.key } : { ok: false };
}

/**
 * VIL-715 · the parent's yes to an ask that has terms. The yes binds only what Hale showed
 * them, and only once it reached them. A plan is stored with its approval in one
 * transaction; no run starts on this turn, so the reply is the ack and the sweep does the
 * work. An ask with no stored terms (made before the flag) is never bound: it goes back
 * with the link.
 */
async function approveOnTerms(
  database: Database,
  input: SignupRunInput,
  deps: PlanTurnDeps,
  plan: ConversablePlan,
  termsRead: SignupTermsRead,
  reading: Extract<PlanReading, { verdict: 'approve' }>,
  boundBy: PlanBinding,
  readAudit: PlanReadAudit,
): Promise<SignupRunResult> {
  const messageId = input.inboundChannelMessageId as string;
  if (termsRead.status !== 'read') {
    await markOffer(database, {
      offerId: plan.offerId,
      familyId: input.familyId,
      from: 'pending',
      status: 'handed_back',
      messageId,
      now: input.now,
    });
    return reply(database, input, deps, plan, 'refused', {
      refusal: 'no_terms',
      boundBy,
      readAudit,
    });
  }
  const { askedMessageId } = termsRead.row;
  // An earlier run may have ended with an unknown charge since the ask was made.
  const shown: SignupTermsShown = {
    ...termsRead.row.shown,
    priorChargeUnknown:
      termsRead.row.shown.priorChargeUnknown ||
      (await priorChargeMayExist(database, {
        familyId: input.familyId,
        childId: plan.childId,
        activityKey: plan.activityKey,
      })),
  };
  const child = await childAgeRow(database, input.familyId, plan.childId);
  if (!child) {
    return reply(database, input, deps, plan, 'refused', {
      refusal: 'missing_detail',
      boundBy,
      readAudit,
    });
  }
  const timeZone = await termsZone(database, plan, input.parentUserId);
  const bound = bindApproval({
    shown,
    askedMessageId,
    sessions: plan.sessions,
    activityLabel: plan.activityLabel,
    choiceIds: reading.choiceIds,
    ageFit: shown.age.rule
      ? ageFitFromStored(shown.age.rule, childFor(child), { now: input.now, timeZone })
      : 'unknown',
    taxBound: taxBoundFor(signupProviderHost(new URL(plan.registrationUrl).hostname)),
    timeZone,
    taxUnknownAccepted:
      reading.taxAccepted === true &&
      shown.sessions.some(
        (session) => reading.choiceIds.includes(session.sessionId) && session.tax === 'unknown',
      ),
  });
  const opensNow = plan.alreadyOpen || plan.opensAt.getTime() <= input.now.getTime();
  if (bound.kind === 'terms_unsent') {
    return reply(database, input, deps, plan, 'offer', {
      terms: writerTerms(shown, { runsNow: opensNow }),
      boundBy,
      readAudit,
    });
  }
  if (bound.kind === 'outside_band') {
    await markOffer(database, {
      offerId: plan.offerId,
      familyId: input.familyId,
      from: 'pending',
      status: 'handed_back',
      messageId,
      now: input.now,
    });
    return reply(database, input, deps, plan, 'refused', {
      refusal: 'age_outside_band',
      terms: writerTerms(shown),
      noLink: true,
      boundBy,
      readAudit,
    });
  }
  let seasonKey: string | null = null;
  if (bound.approved.countsAgainstSeason) {
    const slot = await claimSeasonSlot(database, input);
    if (!slot.ok) {
      return reply(database, input, deps, plan, 'refused', {
        refusal: 'season_cap',
        terms: writerTerms(shown),
        boundBy,
        readAudit,
      });
    }
    seasonKey = slot.seasonKey;
  }
  const approved = { ...bound.approved, seasonKey };
  const alreadyOpen = opensNow;
  const holdFieldDecision = autoRegistrationEnabled();
  const stored = await approveSignupPlan(database, {
    offerId: plan.offerId,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    messageId,
    choiceIds: reading.choiceIds,
    maxPriceCents: approved.maxCents,
    opensAt: alreadyOpen ? input.now : plan.opensAt,
    waiverAccepted: reading.waiverAccepted,
    alreadyOpen,
    terms: { approved },
    holdFieldDecision,
    now: input.now,
  });
  if (!stored.ok) {
    if (seasonKey) {
      await releaseSignupHelpAttempt(database, {
        familyId: input.familyId,
        seasonKey,
        now: input.now,
      });
    }
    return reply(database, input, deps, plan, 'refused', {
      refusal: stored.reason,
      boundBy,
      readAudit,
    });
  }
  const parked = holdFieldDecision
    ? await decideFieldsAfterClaim(database, input, plan, deps)
    : await fieldAskAfterPlanYes(database, input, plan, deps);
  if (parked === 'busy') {
    return {
      claimed: true,
      outcome: 'awaiting_parent',
      reply: null,
      deliverOnThread: false,
      unsent: 'reply_unwritten',
    };
  }
  if (parked && parked !== 'no_field') return parked;
  if (
    holdFieldDecision &&
    !(await fieldDecisionStillHeld(database, { offerId: plan.offerId, familyId: input.familyId }))
  ) {
    return {
      claimed: true,
      outcome: 'plan_cancelled',
      reply: null,
      deliverOnThread: false,
    };
  }
  const approvedReply = await reply(database, input, deps, plan, 'approved', {
    choiceIds: reading.choiceIds,
    maxPriceCents: boundPriceCents(approved),
    waiverAccepted: reading.waiverAccepted,
    terms: writerTerms(shown, { runsNow: alreadyOpen, hold: approved.hold }),
    boundBy,
    readAudit,
  });
  if (holdFieldDecision && approvedReply.unsent) {
    await releaseFieldDecisionClaim(database, {
      offerId: plan.offerId,
      familyId: input.familyId,
      now: input.now,
    });
    return approvedReply;
  }
  if (holdFieldDecision) {
    await clearFieldDecisionHold(database, {
      offerId: plan.offerId,
      familyId: input.familyId,
      now: input.now,
    });
  }
  return approvedReply;
}

/**
 * VIL-715 · with pre-flight on, a pick among the site's options is a new ask, never an edit
 * of the old approval. The parked plan closes, the option becomes an offer holding only
 * what the site listed, and a new yes binds it. Hale never pre-flighted that option, so it
 * always stops at checkout for the parent. Only a start that reads as a date can be a
 * session's: anything else is a page's free text, which every later model would see as a time.
 */
async function pickAsNewAsk(
  database: Database,
  input: SignupRunInput,
  deps: PlanTurnDeps,
  plan: ConversablePlan,
  choice: SiteChoice | undefined,
  boundBy: PlanBinding,
): Promise<SignupRunResult> {
  if (
    !choice?.starts_at ||
    boundWallClock(choice.starts_at, await termsZone(database, plan, input.parentUserId)) === null
  ) {
    return reply(database, input, deps, plan, 'refused', { refusal: 'choices', boundBy });
  }
  await markOffer(database, {
    offerId: plan.offerId,
    familyId: input.familyId,
    from: 'planned',
    status: 'handed_back',
    now: input.now,
  });
  // The site lists no end time. A session whose end is its start reads as "end not known":
  // the bound run is told so, and matches this one on its start (`planFacts`).
  const session: SignupSession = {
    id: SITE_OPTION_SESSION_ID,
    label: choice.label,
    startsAt: choice.starts_at,
    endsAt: choice.starts_at,
    full: false,
    priceCents: choice.price_cents,
  };
  const prior = await loadSignupTerms(database, {
    offerId: plan.offerId,
    familyId: input.familyId,
  });
  const shown: SignupTermsShown = {
    v: 1,
    read: 'unread',
    program: { courseIds: [], name: choice.label },
    residency: 'unknown',
    age: { fit: 'unknown', band: null, rule: null },
    prerequisite: { required: 'unknown', quote: null },
    refund: null,
    currency: prior.status === 'read' ? prior.row.shown.currency : null,
    countsAgainstSeason: false,
    priorChargeUnknown: await priorChargeMayExist(database, {
      familyId: input.familyId,
      childId: plan.childId,
      activityKey: plan.activityKey,
    }),
    sessions: [
      {
        sessionId: session.id,
        rates: choice.price_cents === null ? [] : [{ rate: 'flat', cents: choice.price_cents }],
        tax: 'unknown',
        source: 'site_option',
      },
    ],
  };
  const stored = await recordSignupOffer(database, {
    familyId: input.familyId,
    childId: plan.childId,
    parentUserId: input.parentUserId,
    activityKey: plan.activityKey,
    activityLabel: plan.activityLabel,
    registrationUrl: plan.registrationUrl,
    sessions: [session],
    approvedPriceCents: null,
    planOpensAt: input.now,
    planAlreadyOpen: true,
    terms: { shown },
    now: input.now,
  });
  if (!stored.ok) {
    return reply(database, input, deps, plan, 'refused', { refusal: 'not_stored', boundBy });
  }
  await writePlanAudit(database, {
    familyId: input.familyId,
    actor: input.parentUserId,
    offerId: plan.offerId,
    after: { step: 'plan_pick_new_ask', nextOffer: stored.id, host: plan.providerHost },
  });
  const next: ConversablePlan = {
    ...plan,
    offerId: stored.id,
    status: 'pending',
    sessions: [session],
    opensAt: input.now,
    alreadyOpen: true,
    plan: null,
    availability: null,
    lastAskedSeq: null,
    createdAt: input.now,
  };
  return reply(database, input, deps, next, 'offer', {
    terms: writerTerms(shown, { runsNow: true }),
    boundBy,
  });
}

/** The one session of an offer recorded from a site's option. */
const SITE_OPTION_SESSION_ID = 'site-option';

/**
 * A pick among the site's options, for a plan whose options did not match. A pick parks or
 * emails only for the parent's newest ask. The mismatch reader is never shown the program,
 * so any other plan is reached only by a message that names it, in whole words checked in
 * code, and then Hale asks for the pick instead of making it.
 */
async function runMismatchTurn(
  database: Database,
  input: SignupRunInput,
  deps: PlanTurnDeps,
  plan: ConversablePlan,
  place: AskPlace,
): Promise<SignupRunResult | 'unrelated'> {
  const rawChoices = plan.availability?.choices;
  const parsed = Array.isArray(rawChoices)
    ? rawChoices.flatMap((row) => {
        const item = siteChoiceSchema.safeParse(row);
        return item.success ? [item.data] : [];
      })
    : [];
  const askedStart =
    typeof plan.availability?.askedStart === 'string' ? plan.availability.askedStart : null;
  const reader = deps.mismatchReader ?? createMismatchReader(() => resolveReplyClient(undefined));
  const reading = await reader.read({
    text: input.body,
    askedStart,
    choices: parsed,
    ...((await offerHasTerms(database, input, plan)) ? { labelsFromPage: true } : {}),
  });
  if (!reading) return stopped('plan_unread', plan);
  if (reading.verdict === 'unrelated') return 'unrelated';
  const named = namesFacts(input.body, {
    activity: untrustedActivityLabel(plan.activityLabel),
    host: plan.providerHost,
  });
  const boundBy = binding(place.newest, named ? 'tokens' : null);
  if (reading.verdict === 'unclear') {
    if (!boundBy) return 'unrelated';
    return reply(database, input, deps, plan, 'clarify', { question: reading.question, boundBy });
  }
  if (!boundBy) return stopped('plan_unnamed', plan);
  // A pick parks the plan or emails the provider from the parent's Gmail: never from a
  // group seat that may not authorize a sign-up, as for any other ask.
  if (deps.declineSeat && (await deps.declineSeat())) return groupSeatDeclined();
  if (!binds(place, named ? 'tokens' : null)) {
    return reply(database, input, deps, plan, 'clarify', {
      question: PICK_ASK_BACK_QUESTION,
      boundBy,
    });
  }
  if (reading.verdict === 'waitlist') {
    if (await planOnHold(database, input, plan)) {
      return reply(database, input, deps, plan, 'refused', {
        refusal: 'waitlist_on_hold',
        boundBy,
      });
    }
    await parkSignupPlan(database, {
      offerId: plan.offerId,
      familyId: input.familyId,
      availability: { kind: 'join_waitlist', askedStart, choices: parsed },
      now: input.now,
    });
    return reply(database, input, deps, plan, 'approved', { boundBy });
  }
  if (await askIsOnTerms(database, input.familyId, plan.offerId)) {
    if (reading.verdict === 'option') {
      return pickAsNewAsk(
        database,
        input,
        deps,
        plan,
        onlyChoice(parsed, reading.choiceId),
        boundBy,
      );
    }
    // Hale sends no email: the parent gets the site's options in a model-written reply.
    return reply(database, input, deps, plan, 'clarify', {
      question: (await planOnHold(database, input, plan))
        ? SITE_OPTIONS_ON_HOLD_QUESTION
        : SITE_OPTIONS_QUESTION,
      siteOptions: parsed.map((item) => item.label),
      boundBy,
    });
  }
  if (reading.verdict === 'option') {
    if (registrationPreflightEnabled(input.familyId) && !onlyChoice(parsed, reading.choiceId)) {
      return reply(database, input, deps, plan, 'refused', { refusal: 'choices', boundBy });
    }
    const choice = parsed.find((item) => item.id === reading.choiceId);
    await parkSignupPlan(database, {
      offerId: plan.offerId,
      familyId: input.familyId,
      availability: { kind: 'take_option', choice, askedStart, choices: parsed },
      now: input.now,
    });
    return reply(database, input, deps, plan, 'approved', { boundBy });
  }
  return emailProvider(database, input, deps, plan, parsed, askedStart, boundBy);
}

/**
 * VIL-845. The first yes offers the one address on the provider's own domain, in the same
 * message. A later yes sends only to that address, and only when it is the message they
 * answered. The subject and body come from the model. A draft that cannot be written sends
 * nothing and pages #ops.
 */
async function emailProvider(
  database: Database,
  input: SignupRunInput,
  deps: PlanTurnDeps,
  plan: ConversablePlan,
  parsed: readonly SiteChoice[],
  askedStart: string | null,
  boundBy: PlanBinding,
): Promise<SignupRunResult> {
  if (!signupProviderEmailEnabled()) {
    return reply(database, input, deps, plan, 'clarify', {
      question: PROVIDER_EMAIL_OFF_QUESTION,
      boundBy,
    });
  }
  if (!deps.sendProviderEmail) {
    console.info({ outcome: 'not_configured' }, 'provider email: sender absent');
    return reply(database, input, deps, plan, 'clarify', {
      question: PROVIDER_EMAIL_OFF_QUESTION,
      boundBy,
    });
  }
  const address = oneAllowedProviderEmail(parsed, providerEmailKnownHosts(plan));
  if (!address) {
    return reply(database, input, deps, plan, 'clarify', {
      question: PROVIDER_EMAIL_NONE_QUESTION,
      boundBy,
    });
  }
  const ask = readProviderEmailAsk(plan.availability);
  const anchored = await anchoredAskMessageId(database, {
    offerId: plan.offerId,
    familyId: input.familyId,
  });
  if (!ask || ask.address !== address || ask.messageId !== anchored) {
    return reply(database, input, deps, plan, 'clarify', {
      question: PROVIDER_EMAIL_ASK_QUESTION,
      boundBy,
      providerEmail: address,
    });
  }
  if (!input.inboundChannelMessageId) {
    return reply(database, input, deps, plan, 'refused', { refusal: 'not_stored', boundBy });
  }
  await writePlanAudit(database, {
    familyId: input.familyId,
    actor: input.parentUserId,
    offerId: plan.offerId,
    after: {
      step: 'provider_email_yes',
      messageId: input.inboundChannelMessageId,
      askMessageId: ask.messageId,
      recipientHash: providerEmailHash(address),
      host: plan.providerHost,
      boundBy,
    },
  });
  const words = latestParentWords([input.body]);
  const facts: ProviderEmailFacts = {
    askedStart,
    shown: ask.shown,
    language: words
      ? null
      : await readParentLanguage(database, {
          familyId: input.familyId,
          parentUserId: input.parentUserId,
        }),
    parentWords: words || null,
    pageWritten: pageWrittenOn(parsed),
  };
  const writer =
    deps.providerEmailWriter ?? createProviderEmailWriter(() => resolveReplyClient(undefined));
  const draft = await writer.write(facts);
  if (!draft.ok || providerEmailViolations(draft, facts).length > 0) {
    await pageOps(database, {
      site: 'provider_email_unwritten',
      facts: { reason: draft.ok ? 'unusable' : draft.reason },
      ref: plan.offerId,
    });
    return providerEmailUnsent(database, input, plan, boundBy);
  }
  const outcome = await deps.sendProviderEmail({
    familyId: input.familyId,
    actorUserId: input.parentUserId,
    offerId: plan.offerId,
    to: address,
    subject: draft.subject,
    body: draft.body,
  });
  if (outcome === 'unbound') return providerEmailUnsent(database, input, plan, boundBy);
  await parkSignupPlan(database, {
    offerId: plan.offerId,
    familyId: input.familyId,
    availability: { kind: 'emailed', askedStart, choices: parsed },
    now: input.now,
  });
  return reply(database, input, deps, plan, 'approved', { boundBy });
}

async function providerEmailUnsent(
  database: Database,
  input: SignupRunInput,
  plan: ConversablePlan,
  boundBy: PlanBinding,
): Promise<SignupRunResult> {
  await writePlanAudit(database, {
    familyId: input.familyId,
    actor: input.parentUserId,
    offerId: plan.offerId,
    after: { step: 'plan_reply', moment: 'approved', refusal: null, replied: false, boundBy },
  });
  console.warn({ outcome: 'provider_email_unsent' }, 'signup plans: provider email unwritten');
  return {
    claimed: true,
    outcome: 'provider_email_unsent',
    reply: null,
    deliverOnThread: false,
    unsent: 'reply_unwritten',
  };
}

/**
 * The approval says the parent finishes this one at checkout, or cannot be read to say it
 * does not. Joining a waitlist would finish it without them.
 */
async function planOnHold(
  database: Database,
  input: SignupRunInput,
  plan: ConversablePlan,
): Promise<boolean> {
  const terms = await loadSignupTerms(database, {
    offerId: plan.offerId,
    familyId: input.familyId,
  });
  if (terms.status === 'unreadable') return true;
  if (terms.status === 'read' && terms.row.approved?.hold) return true;
  // VIL-825. The sweep reads this too, and joins no waitlist where it is true.
  return (
    browserUseSignupHardeningEnabled() &&
    priorChargeMayExist(database, {
      familyId: input.familyId,
      childId: plan.childId,
      activityKey: plan.activityKey,
    })
  );
}

/** The option with this id. A site can repeat an id, and then it names no one option. */
function onlyChoice(choices: readonly SiteChoice[], id: string): SiteChoice | undefined {
  const matches = choices.filter((item) => item.id === id);
  return matches.length === 1 ? matches[0] : undefined;
}

/** An ask made under pre-flight stays on its terms after the flag goes off. */
function stopped(outcome: 'plan_unread' | 'plan_unnamed', plan: ConversablePlan): SignupRunResult {
  return stoppedTurn(outcome, { offerId: plan.offerId, status: plan.status });
}

/** A sender whose group seat may not authorize a sign-up moves no plan, and hears nothing. */
function groupSeatDeclined(): SignupRunResult {
  return {
    claimed: true,
    outcome: 'group_member_not_authorized',
    reply: null,
    deliverOnThread: false,
  };
}

const OUTCOME: Record<
  Exclude<PlanReplyMoment, 'run_finished' | 'pending_approval' | 'pending_approval_closed'>,
  string
> = {
  /** VIL-715 · the terms go out as the ask, because they never reached the parent. */
  offer: 'plan_terms_sent',
  approved: 'plan_approved',
  cancelled: 'plan_cancelled',
  declined: 'plan_declined',
  clarify: 'plan_clarify',
  refused: 'plan_refused',
};

export function replySessions(sessions: readonly SignupSession[]): PlanReplySession[] {
  return sessions.map((session) => ({
    label: session.label,
    startsAt: session.startsAt,
    endsAt: session.endsAt,
    priceCents: session.priceCents,
  }));
}

/** The parent's own zone: a stored `UTC` default is restated as UTC, never guessed. */
export async function parentTimeZone(database: Database, parentUserId: string): Promise<string> {
  const [user] = await database
    .select({ timezone: schema.users.timezone })
    .from(schema.users)
    .where(eq(schema.users.id, parentUserId))
    .limit(1);
  if (!user) throw new Error('a plan parent has no user row');
  return user.timezone;
}

export async function childFirstName(
  database: Database,
  input: { familyId: string; childId: string },
): Promise<string | null> {
  const [child] = await database
    .select({ name: schema.children.name })
    .from(schema.children)
    .where(and(eq(schema.children.id, input.childId), eq(schema.children.familyId, input.familyId)))
    .limit(1);
  return child?.name ?? null;
}

function offerHasTerms(
  database: Database,
  input: SignupRunInput,
  plan: ConversablePlan,
): Promise<boolean> {
  return someOfferHasTerms(database, { familyId: input.familyId, offerIds: [plan.offerId] });
}

/** Only what happened and the language: no child, class, time or price to repeat. */
function factsNamingNothing({
  moment,
  mode,
  language,
  paymentEnabled,
}: PlanReplyFacts): PlanReplyFacts {
  return {
    moment,
    mode,
    ...(paymentEnabled !== undefined ? { paymentEnabled } : {}),
    childFirstName: null,
    opensAt: { local: '', timeZone: '' },
    sessions: [],
    maxPriceCents: null,
    waiverAccepted: null,
    question: null,
    refusal: null,
    run: null,
    language,
    // Others may read this text, so Hale adds no page and the writer is told none follows.
    linkFollows: false,
  };
}

async function reply(
  database: Database,
  input: SignupRunInput,
  deps: PlanTurnDeps,
  plan: ConversablePlan,
  moment: Exclude<PlanReplyMoment, 'run_finished' | 'pending_approval' | 'pending_approval_closed'>,
  extra: {
    question?: string;
    refusal?: string;
    choiceIds?: readonly string[];
    maxPriceCents?: number | null;
    waiverAccepted?: boolean;
    boundBy?: PlanBinding;
    /** VIL-715 · the terms this text states. Absent, the writer's request is what it was. */
    terms?: PlanReplyTerms;
    /** The labels of the site's options, when `question` is about them. */
    siteOptions?: readonly string[];
    /** A refusal that sends the parent nowhere: the class does not fit this child. */
    noLink?: boolean;
    /**
     * VIL-845. The address this ask names. Code appends it after the model's text, and the
     * stamp records it against the outbound message.
     */
    providerEmail?: string;
    /** Others may read this text: its facts hold no child, class, time or price. */
    namesNothing?: boolean;
    /** The plan-read verdict, stored on this reply's audit row. No parent words. */
    readAudit?: PlanReadAudit;
  },
): Promise<SignupRunResult> {
  const choices = extra.choiceIds
    ? extra.choiceIds.flatMap((id) => plan.sessions.filter((s) => s.id === id))
    : plan.sessions;
  const words = latestParentWords([input.body]);
  // A text others may read carries no child, class, time, or price, and not this turn's
  // words either: those can name them. It keeps the stored language.
  const shareWords = words.length > 0 && extra.namesNothing !== true;
  const runsNow =
    extra.terms?.runsNow === true ||
    plan.alreadyOpen ||
    plan.opensAt.getTime() <= input.now.getTime();
  const facts: PlanReplyFacts = withActivityLabel(
    {
      moment,
      mode: planReplyMode(plan.registrationUrl),
      paymentEnabled: browserUseSignupPaymentEnabled(input.familyId),
      childFirstName: await childFirstName(database, {
        familyId: input.familyId,
        childId: plan.childId,
      }),
      opensAt: runsNow
        ? null
        : noticeOpensAt(
            plan.opensAt,
            await parentTimeZone(database, input.parentUserId),
            plan.registrationUrl,
            plan.providerHost,
          ),
      ...(runsNow ? { runsNow: true } : {}),
      sessions: replySessions(choices),
      // A stored $0 is no figure to say: a free class states none, and an unstated price has none.
      maxPriceCents:
        extra.maxPriceCents !== undefined
          ? extra.maxPriceCents
          : plan.plan && plan.plan.maxPriceCents > 0
            ? plan.plan.maxPriceCents
            : null,
      waiverAccepted: extra.waiverAccepted ?? plan.plan?.waiverAccepted ?? null,
      question: extra.question ?? null,
      refusal: extra.refusal ?? null,
      run: null,
      language: shareWords
        ? null
        : await readParentLanguage(database, {
            familyId: input.familyId,
            parentUserId: input.parentUserId,
          }),
      ...(shareWords ? { parentWords: words } : {}),
      ...(extra.terms ? { terms: extra.terms } : {}),
      ...(extra.siteOptions ? { siteOptions: extra.siteOptions } : {}),
      ...((await offerHasTerms(database, input, plan)) ? { labelsFromPage: true } : {}),
    },
    plan.activityLabel,
  );
  const writer = deps.planWriter ?? createPlanReplyWriter(() => resolveReplyClient(undefined));
  const text = await writer.write(extra.namesNothing ? factsNamingNothing(facts) : facts);
  const outcome = OUTCOME[moment];
  await writePlanAudit(database, {
    familyId: input.familyId,
    actor: input.parentUserId,
    offerId: plan.offerId,
    after: {
      step: 'plan_reply',
      moment,
      refusal: extra.refusal ?? null,
      replied: text !== null,
      boundBy: extra.boundBy ?? null,
      ...(extra.readAudit
        ? {
            modelVerdict: extra.readAudit.modelVerdict,
            verdict: extra.readAudit.verdict,
            taxAccepted: extra.readAudit.taxAccepted,
            maxPriceCents: extra.readAudit.maxPriceCents,
            choiceIds: extra.readAudit.choiceIds,
            rewritten: extra.readAudit.rewritten,
          }
        : {}),
    },
  });
  if (text === null) {
    console.warn({ outcome }, 'signup plans: reply unwritten');
    if (extra.providerEmail) {
      await pageOps(database, {
        site: 'provider_email_unwritten',
        facts: { reason: 'unusable' },
        ref: plan.offerId,
      });
    } else if (await askIsOnTerms(database, input.familyId, plan.offerId)) {
      await pageOps(database, {
        site: 'registration_text_unwritten',
        facts: { moment: moment === 'offer' ? 'offer' : 'reply' },
        ref: plan.offerId,
      });
    }
    // The writer already retried with the violation fed back. Flag on: leave the
    // turn unclaimed so the coach can still answer. Nothing canned is sent.
    if (signupPendingTurnRecoveryEnabled(input.familyId)) {
      return {
        claimed: false,
        outcome: 'not_claimed',
        reply: null,
        deliverOnThread: false,
      };
    }
    return {
      claimed: true,
      outcome,
      reply: null,
      deliverOnThread: false,
      unsent: 'reply_unwritten',
    };
  }
  // Offer and refused already hand the class page. A declined take-back in the
  // private thread does too: the parent is registering themselves. A text others
  // may read names nothing, so it attaches nothing.
  const link =
    (moment === 'refused' && !extra.noLink) ||
    moment === 'offer' ||
    (moment === 'declined' && extra.namesNothing !== true)
      ? plan.registrationUrl
      : null;
  const asked = {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    offerIds: [plan.offerId],
  };
  const body = extra.providerEmail
    ? providerEmailAskBody(text, extra.providerEmail)
    : planReplyBody(text, link);
  const base = moment === 'offer' ? termsAskStamp(database, asked) : askStamp(database, asked);
  return {
    claimed: true,
    outcome,
    reply: body,
    deliverOnThread: true,
    ...(moment === 'approved' ? { offerId: plan.offerId } : {}),
    // Only the text that carries the terms records them as received. A text others may read
    // is no ask to this parent, so their next bare yes is not read against it.
    ...(extra.namesNothing
      ? {}
      : {
          stamp: extra.providerEmail
            ? providerEmailAskStamp(database, {
                base,
                offerId: plan.offerId,
                familyId: input.familyId,
                address: extra.providerEmail,
                shown: body,
              })
            : base,
        }),
  };
}
