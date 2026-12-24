import { type Database, schema } from '@hale/db';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import type { SignupApprovalAskWriter } from './approval-ask';
import {
  type SignupSessionUpdater,
  createSignupSessionUpdater,
} from './browser-use/session-update';
import {
  type SignupChangeOffer,
  type SignupChangeReader,
  type SignupChangeReading,
  createSignupChangeReader,
  sharedChangeReader,
} from './change-reader';
import { ensureSignupConsent, signupProviderHost } from './consent';
import { foldWords } from './parent-quote';
import { noticeOpensAt } from './plan/open-clock';
import { planFieldsToType, writePlanAudit } from './plan/store';
import { planReplyMode } from './plan/towns';
import {
  type PlanReplyFacts,
  type PlanReplySession,
  type PlanReplyWriter,
  createPlanReplyWriter,
  latestParentWords,
  withActivityLabel,
} from './plan/writer';
import type { SignupRunInput, SignupRunResult } from './run';
import { askStamp, loadSignupIdentity } from './store';
import type { SignupSession } from './types';
import { registrationUrlAllowed } from './url';

/**
 * VIL-976 · a parent who changes the child or the session while a signup is
 * underway updates that same signup. A new offer is not recorded. Same price:
 * the yes stands, rewritten onto the change. A different price: the previous
 * yes is dead and Hale asks again with a model-written ask.
 */

export interface MidSignupChangeDeps {
  changeReader?: SignupChangeReader;
  sessionUpdater?: SignupSessionUpdater;
  planWriter?: PlanReplyWriter;
  approvalAsk?: SignupApprovalAskWriter;
  declineSeat?: () => Promise<boolean>;
}

interface InProgressSignup {
  offerId: string;
  childId: string;
  parentUserId: string;
  activityKey: string;
  activityLabel: string | null;
  registrationUrl: string;
  providerHost: string;
  sessions: SignupSession[];
  status: 'planned' | 'submitting';
  planOpensAt: Date | null;
  planChoiceIds: string[] | null;
  planMaxPriceCents: number | null;
  planWaiverAccepted: boolean | null;
  authorizedSessionId: string | null;
  approvedPriceCents: number | null;
  authorizingMessageId: string | null;
  planResume: { phase: string; sessionId: string | null } | null;
}

export async function loadInProgressSignup(
  database: Database,
  input: { familyId: string; parentUserId: string; offerId?: string },
): Promise<InProgressSignup | null> {
  const offers = schema.authorizedSignupOffers;
  const rows = await database
    .select()
    .from(offers)
    .where(
      and(
        eq(offers.familyId, input.familyId),
        eq(offers.parentUserId, input.parentUserId),
        inArray(offers.status, ['planned', 'submitting']),
        isNull(offers.planCancelRequestedAt),
        input.offerId ? eq(offers.id, input.offerId) : undefined,
      ),
    );
  const ranked = [...rows].sort((a, b) => {
    if (a.status === 'submitting' && b.status !== 'submitting') return -1;
    if (b.status === 'submitting' && a.status !== 'submitting') return 1;
    return b.updatedAt.getTime() - a.updatedAt.getTime();
  });
  const row = ranked[0];
  if (!row || (row.status !== 'planned' && row.status !== 'submitting')) return null;
  return {
    offerId: row.id,
    childId: row.childId,
    parentUserId: row.parentUserId,
    activityKey: row.activityKey,
    activityLabel: row.activityLabel,
    registrationUrl: row.registrationUrl,
    providerHost: row.providerHost,
    sessions: row.sessions,
    status: row.status,
    planOpensAt: row.planOpensAt,
    planChoiceIds: row.planChoiceIds,
    planMaxPriceCents: row.planMaxPriceCents,
    planWaiverAccepted: row.planWaiverAccepted,
    authorizedSessionId: row.authorizedSessionId,
    approvedPriceCents: row.approvedPriceCents,
    authorizingMessageId: row.authorizingMessageId,
    planResume: row.planResume
      ? { phase: row.planResume.phase, sessionId: row.planResume.sessionId }
      : null,
  };
}

function chosenSessionIds(signup: InProgressSignup): string[] {
  if (signup.planChoiceIds && signup.planChoiceIds.length > 0) return signup.planChoiceIds;
  if (signup.authorizedSessionId) return [signup.authorizedSessionId];
  return [];
}

function sessionById(signup: InProgressSignup, id: string | null): SignupSession | null {
  if (!id) return null;
  return signup.sessions.find((session) => session.id === id) ?? null;
}

function currentPriceCents(signup: InProgressSignup): number | null {
  const chosen = chosenSessionIds(signup);
  const session = sessionById(signup, chosen[0] ?? null);
  if (session?.priceCents != null) return session.priceCents;
  if (signup.planMaxPriceCents != null) return signup.planMaxPriceCents;
  return signup.approvedPriceCents;
}

async function childFirstName(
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

async function parentTimeZone(database: Database, parentUserId: string): Promise<string> {
  const [user] = await database
    .select({ timezone: schema.users.timezone })
    .from(schema.users)
    .where(eq(schema.users.id, parentUserId))
    .limit(1);
  if (!user) throw new Error('a signup parent has no user row');
  return user.timezone;
}

function replySessions(sessions: readonly SignupSession[]): PlanReplySession[] {
  return sessions.map((session) => ({
    label: session.label,
    startsAt: session.startsAt,
    endsAt: session.endsAt,
    priceCents: session.priceCents,
  }));
}

async function familyChildren(
  database: Database,
  familyId: string,
): Promise<Array<{ id: string; name: string }>> {
  const rows = await database
    .select({ id: schema.children.id, name: schema.children.name })
    .from(schema.children)
    .where(eq(schema.children.familyId, familyId));
  return rows.flatMap((row) => (row.name ? [{ id: row.id, name: row.name }] : []));
}

async function writePlanChangeReply(
  database: Database,
  input: SignupRunInput,
  deps: MidSignupChangeDeps,
  signup: InProgressSignup,
  moment: 'updated' | 'price_change' | 'clarify' | 'refused',
  extra: {
    childId: string;
    sessions: readonly SignupSession[];
    maxPriceCents: number | null;
    question?: string;
    refusal?: string;
  },
): Promise<SignupRunResult> {
  const words = latestParentWords([input.body]);
  const facts: PlanReplyFacts = withActivityLabel(
    {
      moment,
      mode: planReplyMode(signup.registrationUrl),
      childFirstName: await childFirstName(database, {
        familyId: input.familyId,
        childId: extra.childId,
      }),
      opensAt: signup.planOpensAt
        ? noticeOpensAt(
            signup.planOpensAt,
            await parentTimeZone(database, input.parentUserId),
            signup.registrationUrl,
            signup.providerHost,
          )
        : { local: '', timeZone: '' },
      sessions: replySessions(extra.sessions),
      maxPriceCents: extra.maxPriceCents,
      waiverAccepted: signup.planWaiverAccepted,
      question: extra.question ?? null,
      refusal: extra.refusal ?? null,
      run: null,
      language: words
        ? null
        : await readParentLanguage(database, {
            familyId: input.familyId,
            parentUserId: input.parentUserId,
          }),
      ...(words ? { parentWords: words } : {}),
    },
    signup.activityLabel,
  );
  const writer = deps.planWriter ?? createPlanReplyWriter(() => resolveReplyClient(undefined));
  const text = await writer.write(facts);
  await writePlanAudit(database, {
    familyId: input.familyId,
    actor: input.parentUserId,
    offerId: signup.offerId,
    after: { step: 'signup_change_reply', moment, replied: text !== null },
  });
  if (text === null) {
    console.warn({ outcome: moment, absent: 'plan_writer' }, 'signup change: reply unwritten');
    return {
      claimed: true,
      outcome: moment === 'price_change' ? 'price_change' : `signup_${moment}`,
      reply: null,
      deliverOnThread: false,
      unsent: 'reply_unwritten',
    };
  }
  const asked = {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    offerIds: [signup.offerId],
  };
  return {
    claimed: true,
    outcome: moment === 'price_change' ? 'price_change' : `signup_${moment}`,
    reply: text,
    deliverOnThread: true,
    stamp: askStamp(database, asked, moment === 'price_change' ? { mode: 'replace' } : undefined),
  };
}

async function steerSession(
  deps: MidSignupChangeDeps,
  signup: InProgressSignup,
  update: {
    childFirstName: string | null;
    session: SignupSession | null;
    approvedPriceCents: number | null;
  },
): Promise<void> {
  const sessionId = signup.planResume?.sessionId;
  if (!sessionId) return;
  const updater = deps.sessionUpdater ?? createSignupSessionUpdater();
  const result = await updater.update({
    sessionId,
    childFirstName: update.childFirstName,
    session: update.session ? { id: update.session.id, label: update.session.label } : null,
    approvedPriceCents: update.approvedPriceCents,
    interrupt: true,
  });
  if (result !== 'updated') {
    console.info(
      { reason: 'session_update', absent: result, offerId: signup.offerId },
      'signup change: running browser session was not updated',
    );
  }
}

async function refreshConsent(
  database: Database,
  input: SignupRunInput,
  signup: InProgressSignup,
  childId: string,
  sessions: readonly SignupSession[],
): Promise<'ok' | 'missing_detail' | 'consent_missing' | 'consent_wider' | 'consent_short'> {
  if (!input.inboundChannelMessageId) return 'consent_missing';
  const allowed = registrationUrlAllowed(signup.registrationUrl);
  if (!allowed.ok) return 'missing_detail';
  const identity = await loadSignupIdentity(database, {
    familyId: input.familyId,
    childId,
    parentUserId: input.parentUserId,
    now: input.now,
  });
  if (!identity) return 'missing_detail';
  if (identity.teenager) return 'missing_detail';
  const consent = await ensureSignupConsent(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    messageId: input.inboundChannelMessageId,
    activityKey: signup.activityKey,
    providerHost: signupProviderHost(new URL(allowed.href).hostname),
    fieldsAllowed: planFieldsToType(identity, sessions),
    now: input.now,
  });
  return consent.ok ? 'ok' : consent.reason;
}

async function applySamePriceChange(
  database: Database,
  input: SignupRunInput,
  deps: MidSignupChangeDeps,
  signup: InProgressSignup,
  next: { childId: string; sessionIds: string[]; sessions: SignupSession[] },
): Promise<SignupRunResult> {
  const consent = await refreshConsent(database, input, signup, next.childId, next.sessions);
  if (consent !== 'ok') {
    return writePlanChangeReply(database, input, deps, signup, 'refused', {
      childId: signup.childId,
      sessions: next.sessions,
      maxPriceCents: currentPriceCents(signup),
      refusal: consent,
    });
  }
  const price = next.sessions[0]?.priceCents ?? currentPriceCents(signup);
  const offers = schema.authorizedSignupOffers;
  await database
    .update(offers)
    .set({
      childId: next.childId,
      authorizingMessageId: input.inboundChannelMessageId,
      authorizingParentUserId: input.parentUserId,
      ...(signup.planOpensAt
        ? {
            planChoiceIds: next.sessionIds,
            planMaxPriceCents: signup.planMaxPriceCents ?? price,
            approvedPriceCents: price,
          }
        : {
            authorizedSessionId: next.sessionIds[0] ?? signup.authorizedSessionId,
            approvedPriceCents: price,
          }),
      updatedAt: input.now,
    })
    .where(
      and(
        eq(offers.id, signup.offerId),
        eq(offers.familyId, input.familyId),
        inArray(offers.status, ['planned', 'submitting']),
      ),
    );
  await database
    .update(schema.authorizedSignupTerms)
    .set({ childId: next.childId })
    .where(
      and(
        eq(schema.authorizedSignupTerms.offerId, signup.offerId),
        eq(schema.authorizedSignupTerms.familyId, input.familyId),
      ),
    );
  await writePlanAudit(database, {
    familyId: input.familyId,
    actor: input.parentUserId,
    offerId: signup.offerId,
    after: {
      step: 'signup_changed',
      childChanged: next.childId !== signup.childId,
      sessionChanged: next.sessionIds.join(',') !== chosenSessionIds(signup).join(','),
    },
  });
  const childName = await childFirstName(database, {
    familyId: input.familyId,
    childId: next.childId,
  });
  await steerSession(deps, signup, {
    childFirstName: childName,
    session: next.sessions[0] ?? null,
    approvedPriceCents: price,
  });
  return writePlanChangeReply(database, input, deps, signup, 'updated', {
    childId: next.childId,
    sessions: next.sessions,
    maxPriceCents: signup.planMaxPriceCents ?? price,
  });
}

async function applyPriceChange(
  database: Database,
  input: SignupRunInput,
  deps: MidSignupChangeDeps,
  signup: InProgressSignup,
  next: { childId: string; session: SignupSession },
): Promise<SignupRunResult> {
  const price = next.session.priceCents;
  if (price == null || price <= 0) {
    return writePlanChangeReply(database, input, deps, signup, 'refused', {
      childId: next.childId,
      sessions: [next.session],
      maxPriceCents: null,
      refusal: 'max_price',
    });
  }
  const offers = schema.authorizedSignupOffers;
  await database
    .update(offers)
    .set({
      status: 'pending',
      childId: next.childId,
      authorizingMessageId: null,
      authorizingParentUserId: null,
      approvedPriceCents: null,
      authorizedSessionId: null,
      planChoiceIds: null,
      planMaxPriceCents: null,
      planApprovedAt: null,
      shownPriceCents: price,
      proposedSessionId: next.session.id,
      askProviderMessageIds: [],
      // The previous yes is dead, so the fill that yes started must not resume.
      planResume: null,
      planLeaseUntil: null,
      autoRegistration: null,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(offers.id, signup.offerId),
        eq(offers.familyId, input.familyId),
        inArray(offers.status, ['planned', 'submitting']),
      ),
    );
  await database
    .update(schema.authorizedSignupTerms)
    .set({
      childId: next.childId,
      approved: null,
      approvedAt: null,
      approvingMessageId: null,
    })
    .where(
      and(
        eq(schema.authorizedSignupTerms.offerId, signup.offerId),
        eq(schema.authorizedSignupTerms.familyId, input.familyId),
      ),
    );
  await writePlanAudit(database, {
    familyId: input.familyId,
    actor: input.parentUserId,
    offerId: signup.offerId,
    after: { step: 'signup_change_price', priceCents: price },
  });
  const childName = await childFirstName(database, {
    familyId: input.familyId,
    childId: next.childId,
  });
  await steerSession(deps, signup, {
    childFirstName: childName,
    session: next.session,
    approvedPriceCents: price,
  });

  if (!signup.planOpensAt) {
    const writer = deps.approvalAsk;
    if (!writer) {
      console.info(
        { reason: 'price_reask_unwritten', absent: 'approval_ask' },
        'signup change: price re-ask unwritten',
      );
      return {
        claimed: true,
        outcome: 'price_change',
        reply: null,
        deliverOnThread: false,
        unsent: 'reply_unwritten',
      };
    }
    const draft = await writer.write({
      moment: 'price_change',
      childFirstName: childName,
      activityLabel: signup.activityLabel,
      sessions: signup.sessions.map((session) => ({
        label: session.id === next.session.id ? next.session.label : session.label,
        startsAt: session.startsAt,
        endsAt: session.endsAt,
        priceCents: session.id === next.session.id ? price : session.priceCents,
        full: session.full,
      })),
      shownPriceCents: price,
      registrationUrl: signup.registrationUrl,
      language: await readParentLanguage(database, {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
      }),
      waitlist: false,
      chosenSessionLabel: next.session.label,
    });
    if (!draft) {
      console.info({ reason: 'price_reask_unwritten' }, 'signup change: price re-ask unwritten');
      return {
        claimed: true,
        outcome: 'price_change',
        reply: null,
        deliverOnThread: false,
        unsent: 'reply_unwritten',
      };
    }
    const replies = draft.attachLink ? [...draft.bubbles, signup.registrationUrl] : draft.bubbles;
    return {
      claimed: true,
      outcome: 'price_change',
      reply: replies[0] ?? null,
      replies,
      deliverOnThread: true,
      stamp: askStamp(
        database,
        {
          familyId: input.familyId,
          parentUserId: input.parentUserId,
          offerIds: [signup.offerId],
        },
        { mode: 'replace' },
      ),
    };
  }

  return writePlanChangeReply(database, input, deps, signup, 'price_change', {
    childId: next.childId,
    sessions: [{ ...next.session, priceCents: price }],
    maxPriceCents: price,
  });
}

/**
 * A change on a signup already underway. Null: this turn is not that change, and
 * the rest of the signup lane may read it. A private-thread change is claimed.
 */
export async function answerMidSignupChange(
  database: Database,
  input: SignupRunInput,
  deps: MidSignupChangeDeps,
  place: { privateThread: boolean },
): Promise<SignupRunResult | null> {
  const signup = await loadInProgressSignup(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    ...(input.offerId ? { offerId: input.offerId } : {}),
  });
  if (!signup) return null;
  if (!place.privateThread) return null;
  if (deps.declineSeat && (await deps.declineSeat())) {
    return {
      claimed: true,
      outcome: 'group_member_not_authorized',
      reply: null,
      deliverOnThread: false,
    };
  }

  const children = await familyChildren(database, input.familyId);
  const currentName =
    children.find((child) => child.id === signup.childId)?.name ??
    (await childFirstName(database, { familyId: input.familyId, childId: signup.childId }));
  const offer: SignupChangeOffer = {
    status: signup.status === 'submitting' ? 'running' : 'planned',
    childFirstName: currentName,
    children: children.map((child) => child.name),
    sessions: signup.sessions.map((session) => ({
      id: session.id,
      label: session.label,
      priceCents: session.priceCents,
    })),
    chosenSessionIds: chosenSessionIds(signup),
    approvedPriceCents: currentPriceCents(signup),
  };
  const reader =
    deps.changeReader ??
    sharedChangeReader() ??
    createSignupChangeReader(() => resolveReplyClient(undefined));
  const reading: SignupChangeReading | null = await reader.read({
    text: input.body,
    signup: offer,
  });
  if (!reading || reading.verdict === 'unrelated') return null;
  if (reading.verdict === 'unclear') {
    return writePlanChangeReply(database, input, deps, signup, 'clarify', {
      childId: signup.childId,
      sessions: signup.sessions,
      maxPriceCents: currentPriceCents(signup),
      question: reading.question,
    });
  }

  if (signup.planResume?.phase === 'paying') {
    return writePlanChangeReply(database, input, deps, signup, 'refused', {
      childId: signup.childId,
      sessions: chosenSessionIds(signup).flatMap((id) => {
        const session = sessionById(signup, id);
        return session ? [session] : [];
      }),
      maxPriceCents: currentPriceCents(signup),
      refusal: 'paying',
    });
  }

  const nextChild =
    reading.childFirstName === null
      ? children.find((child) => child.id === signup.childId)
      : children.find((child) => foldWords(child.name) === foldWords(reading.childFirstName ?? ''));
  if (!nextChild) {
    return writePlanChangeReply(database, input, deps, signup, 'refused', {
      childId: signup.childId,
      sessions: signup.sessions,
      maxPriceCents: currentPriceCents(signup),
      refusal: 'missing_detail',
    });
  }
  const nextSessionId = reading.sessionId ?? chosenSessionIds(signup)[0] ?? null;
  const nextSession = sessionById(signup, nextSessionId);
  if (!nextSession) {
    return writePlanChangeReply(database, input, deps, signup, 'clarify', {
      childId: signup.childId,
      sessions: signup.sessions,
      maxPriceCents: currentPriceCents(signup),
      question: reading.said,
    });
  }
  const nextSessions =
    reading.sessionId === null
      ? chosenSessionIds(signup).flatMap((id) => {
          const session = sessionById(signup, id);
          return session ? [session] : [];
        })
      : [nextSession];
  const nextIds = nextSessions.map((session) => session.id);
  const oldPrice = currentPriceCents(signup);
  const newPrice = nextSession.priceCents;
  const priceChanged = oldPrice !== newPrice;

  if (priceChanged) {
    return applyPriceChange(database, input, deps, signup, {
      childId: nextChild.id,
      session: nextSession,
    });
  }
  return applySamePriceChange(database, input, deps, signup, {
    childId: nextChild.id,
    sessionIds: nextIds.length > 0 ? nextIds : [nextSession.id],
    sessions: nextSessions.length > 0 ? nextSessions : [nextSession],
  });
}
