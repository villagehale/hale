import { type Database, schema } from '@hale/db';
import { and, eq, or, sql } from 'drizzle-orm';
import { writePlanAudit } from '../plan/store';
import type { SignupSession } from '../types';

import { pendingApprovalEnabled } from './flag';
import {
  type AutoRunState,
  FIELD_DECISION_PHASE,
  PARKED_PHASES,
  type ParkedPhase,
  autoActionAudit,
} from './flow';
import { MEMORY_FIELDS, type MemoryField } from './memory';
import type { PageFieldAsk } from './page-fit';

export interface PersistedAuto {
  state: AutoRunState;
  required: MemoryField[];
}

const PHASES = new Set<string>([
  'ready',
  'creating_account',
  'registering',
  'pay_link',
  'walkthrough',
  'pending_approval',
  FIELD_DECISION_PHASE,
  ...PARKED_PHASES,
]);

export function parsePersistedAuto(value: unknown): PersistedAuto | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (typeof row.phase !== 'string' || !PHASES.has(row.phase)) return null;
  if (!Array.isArray(row.actions) || !Array.isArray(row.asked) || !Array.isArray(row.required)) {
    return null;
  }
  const required = row.required.filter(
    (item): item is MemoryField =>
      typeof item === 'string' && (MEMORY_FIELDS as readonly string[]).includes(item),
  );
  const asked = row.asked.filter(
    (item): item is MemoryField =>
      typeof item === 'string' && (MEMORY_FIELDS as readonly string[]).includes(item),
  );
  const actions = row.actions.filter(
    (item): item is AutoRunState['actions'][number] =>
      item === 'yes' ||
      item === 'pay' ||
      item === 'field_answer' ||
      item === 'code_relay' ||
      item === 'account_link',
  );
  const captcha =
    row.captcha && typeof row.captcha === 'object'
      ? (row.captcha as AutoRunState['captcha'])
      : {
          vendor: 'none' as const,
          started: false,
          success: null,
          durationMs: null,
          startedAtMs: null,
        };
  const pending =
    typeof row.pendingField === 'string' &&
    (MEMORY_FIELDS as readonly string[]).includes(row.pendingField)
      ? (row.pendingField as MemoryField)
      : null;
  const askedPageKeys = Array.isArray(row.askedPageKeys)
    ? row.askedPageKeys.filter(
        (item): item is string => typeof item === 'string' && item.length > 0,
      )
    : [];
  return {
    required,
    state: {
      phase: row.phase as AutoRunState['phase'],
      parentSaidYes: row.parentSaidYes === true,
      accountLinkSent: row.accountLinkSent === true,
      pendingField: pending,
      pendingPageField: parsePageField(row.pendingPageField),
      asked,
      askedPageKeys,
      pageQueue: parsePageQueue(row.pageQueue),
      accountUsername: typeof row.accountUsername === 'string' ? row.accountUsername : null,
      actions,
      captcha,
      hasStoredLogin: row.hasStoredLogin === true,
      verifyChannel:
        row.verifyChannel === 'email' || row.verifyChannel === 'sms' ? row.verifyChannel : null,
      pendingSince: typeof row.pendingSince === 'string' ? row.pendingSince : null,
      signInResume: row.signInResume === true,
      pendingNotice:
        row.pendingNotice === 'sent' || row.pendingNotice === 'unwritten'
          ? row.pendingNotice
          : 'unsent',
      pendingNoticeAttempts:
        typeof row.pendingNoticeAttempts === 'number' && row.pendingNoticeAttempts > 0
          ? Math.min(Math.floor(row.pendingNoticeAttempts), 5)
          : 0,
      judgedMailIds: mailIds(row.judgedMailIds),
      approvalSeen: row.approvalSeen === true,
      pendingMailCheckedAt:
        typeof row.pendingMailCheckedAt === 'string' ? row.pendingMailCheckedAt : null,
    },
  };
}

const STAFF_APPROVAL_KEYS = [
  'pendingSince',
  'signInResume',
  'pendingNotice',
  'pendingNoticeAttempts',
  'judgedMailIds',
  'approvalSeen',
  'pendingMailCheckedAt',
] as const;

function staffApprovalInUse(state: AutoRunState): boolean {
  return (
    state.phase === 'pending_approval' ||
    state.signInResume === true ||
    state.approvalSeen === true ||
    (typeof state.pendingSince === 'string' && state.pendingSince.length > 0)
  );
}

function mailIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (item): item is string => typeof item === 'string' && item.length > 0 && item.length < 200,
    )
    .slice(0, 20);
}

function parsePageField(value: unknown): PageFieldAsk | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (typeof row.key !== 'string' || typeof row.label !== 'string') return null;
  if (!row.key.trim() || !row.label.trim()) return null;
  return { key: row.key, label: row.label };
}

function parsePageQueue(value: unknown): PageFieldAsk[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const parsed = parsePageField(item);
    return parsed ? [parsed] : [];
  });
}

export function persistedRecord(
  state: AutoRunState,
  required: readonly MemoryField[],
): Record<string, unknown> {
  const record: Record<string, unknown> = { ...state, required: [...required] };
  // Flag off: an ordinary offer does not grow the six staff-approval keys.
  // A wait already stored keeps them, so turning the flag off does not wipe it.
  if (!pendingApprovalEnabled() && !staffApprovalInUse(state)) {
    for (const key of STAFF_APPROVAL_KEYS) delete record[key];
  }
  return record;
}

export async function loadPersistedAuto(
  database: Database,
  input: { offerId: string; familyId: string },
): Promise<PersistedAuto | null> {
  const offers = schema.authorizedSignupOffers;
  const [row] = await database
    .select({ autoRegistration: offers.autoRegistration })
    .from(offers)
    .where(and(eq(offers.id, input.offerId), eq(offers.familyId, input.familyId)))
    .limit(1);
  return row ? parsePersistedAuto(row.autoRegistration) : null;
}

export async function savePersistedAuto(
  database: Database,
  input: {
    offerId: string;
    familyId: string;
    parentUserId: string;
    state: AutoRunState;
    required: readonly MemoryField[];
    now: Date;
    /** A plan goes back to planned with no resume token, so a sweep does not restart it. */
    releaseClaim: boolean;
    /**
     * The caller holds this plan's sweep claim. A parent turn leaves this unset, so a
     * release cannot reset a plan the sweep already claimed or a run that has started.
     */
    holdingClaim?: boolean;
  },
): Promise<void> {
  const offers = schema.authorizedSignupOffers;
  // A one-shot park still moves a row that is not claimed. A submitting row is an
  // active claim: only the sweep that holds it may put it back to planned.
  const unclaimed = sql`${offers.status} <> 'submitting'`;
  const releaseHeld = and(
    eq(offers.status, 'submitting'),
    sql`coalesce(${offers.planResume}->>'phase', 'signup') <> 'paying'`,
  );
  const mayRelease = input.holdingClaim === true ? or(unclaimed, releaseHeld) : unclaimed;
  await database
    .update(offers)
    .set({
      autoRegistration: persistedRecord(input.state, input.required),
      updatedAt: input.now,
    })
    .where(and(eq(offers.id, input.offerId), eq(offers.familyId, input.familyId)));
  if (input.releaseClaim) {
    await database
      .update(offers)
      .set({
        status: 'planned',
        planResume: null,
        planLeaseUntil: null,
        updatedAt: input.now,
      })
      .where(and(eq(offers.id, input.offerId), eq(offers.familyId, input.familyId), mayRelease));
  }
  await writePlanAudit(database, {
    familyId: input.familyId,
    actor: input.parentUserId,
    offerId: input.offerId,
    after: autoActionAudit(input.state),
  });
}

export interface ParkedOffer {
  offerId: string;
  childId: string;
  parentUserId: string;
  registrationUrl: string;
  providerHost: string;
  activityKey: string;
  activityLabel: string | null;
  authorizingMessageId: string | null;
  authorizedSessionId: string | null;
  planOpensAt: Date | null;
  approvedPriceCents: number | null;
  sessions: SignupSession[];
  persisted: PersistedAuto;
}

export function isParkedPhase(phase: string): phase is ParkedPhase {
  return (PARKED_PHASES as readonly string[]).includes(phase);
}

export async function loadParkedOffer(
  database: Database,
  input: { familyId: string; parentUserId: string },
): Promise<ParkedOffer | null> {
  const offers = schema.authorizedSignupOffers;
  const [row] = await database
    .select({
      id: offers.id,
      childId: offers.childId,
      parentUserId: offers.parentUserId,
      registrationUrl: offers.registrationUrl,
      providerHost: offers.providerHost,
      activityKey: offers.activityKey,
      activityLabel: offers.activityLabel,
      authorizingMessageId: offers.authorizingMessageId,
      authorizedSessionId: offers.authorizedSessionId,
      planOpensAt: offers.planOpensAt,
      approvedPriceCents: offers.approvedPriceCents,
      sessions: offers.sessions,
      autoRegistration: offers.autoRegistration,
    })
    .from(offers)
    .where(
      and(
        eq(offers.familyId, input.familyId),
        eq(offers.parentUserId, input.parentUserId),
        sql`${offers.autoRegistration}->>'phase' in ('awaiting_field', 'awaiting_parent_account', 'awaiting_parent_code')`,
      ),
    )
    .limit(1);
  if (!row || row.parentUserId !== input.parentUserId) return null;
  const persisted = parsePersistedAuto(row.autoRegistration);
  if (!persisted || !isParkedPhase(persisted.state.phase)) return null;
  return {
    offerId: row.id,
    childId: row.childId,
    parentUserId: row.parentUserId,
    registrationUrl: row.registrationUrl,
    providerHost: row.providerHost,
    activityKey: row.activityKey,
    activityLabel: row.activityLabel,
    authorizingMessageId: row.authorizingMessageId,
    authorizedSessionId: row.authorizedSessionId,
    planOpensAt: row.planOpensAt,
    approvedPriceCents: row.approvedPriceCents,
    sessions: row.sessions,
    persisted,
  };
}

/** One offer, including a sign-in resume that is not a parent-reply park. */
export interface FieldDecisionHold {
  offerId: string;
  childId: string;
  parentUserId: string;
  registrationUrl: string;
  providerHost: string;
  activityKey: string;
  activityLabel: string | null;
  planOpensAt: Date | null;
  approvedPriceCents: number | null;
  sessions: SignupSession[];
  /** The inbound that approved the plan. Only a retry of this message resumes the hold. */
  authorizingMessageId: string | null;
}

/** A decision claim older than this is a crashed turn, and the next turn may take it. */
export const FIELD_DECISION_LEASE_MS = 120_000;

/** A hold with no live claim is finished by the sweep once it is this old. */
export const FIELD_DECISION_FALLBACK_MS = 60_000;

/** Sweep retries of a field decision that could not be told to the parent. */
export const FIELD_DECISION_SWEEP_ATTEMPTS = 3;

/** Wait after a failed sweep attempt. The first failure waits two fallback windows. */
export function fieldDecisionBackoffMs(failedAttempts: number): number {
  return FIELD_DECISION_FALLBACK_MS * 2 ** Math.max(1, failedAttempts);
}

/** How many sweep attempts have already failed on this hold. */
export function fieldDecisionAttempts(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  const raw = (value as { fieldDecisionAttempts?: unknown }).fieldDecisionAttempts;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/** True once this hold has already paged ops. */
export function fieldDecisionPaged(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  return (value as { fieldDecisionPaged?: unknown }).fieldDecisionPaged === true;
}

/** The yes is stored, and the field decision has not finished. */
export async function loadFieldDecisionHold(
  database: Database,
  input: { familyId: string; parentUserId: string },
): Promise<FieldDecisionHold | null> {
  const offers = schema.authorizedSignupOffers;
  const [row] = await database
    .select({
      id: offers.id,
      childId: offers.childId,
      parentUserId: offers.parentUserId,
      registrationUrl: offers.registrationUrl,
      providerHost: offers.providerHost,
      activityKey: offers.activityKey,
      activityLabel: offers.activityLabel,
      planOpensAt: offers.planOpensAt,
      approvedPriceCents: offers.approvedPriceCents,
      sessions: offers.sessions,
      authorizingMessageId: offers.authorizingMessageId,
    })
    .from(offers)
    .where(
      and(
        eq(offers.familyId, input.familyId),
        eq(offers.parentUserId, input.parentUserId),
        eq(offers.status, 'planned'),
        sql`${offers.autoRegistration}->>'phase' = ${FIELD_DECISION_PHASE}`,
      ),
    )
    .limit(1);
  if (!row || row.parentUserId !== input.parentUserId) return null;
  return {
    offerId: row.id,
    childId: row.childId,
    parentUserId: row.parentUserId,
    registrationUrl: row.registrationUrl,
    providerHost: row.providerHost,
    activityKey: row.activityKey,
    activityLabel: row.activityLabel,
    planOpensAt: row.planOpensAt,
    approvedPriceCents: row.approvedPriceCents,
    sessions: row.sessions,
    authorizingMessageId: row.authorizingMessageId,
  };
}

/**
 * One turn owns the field decision. A second turn that arrives while the first
 * still holds the claim does not fetch the page or send a reply.
 */
export async function claimFieldDecision(
  database: Database,
  input: { offerId: string; familyId: string; now: Date },
): Promise<boolean> {
  const offers = schema.authorizedSignupOffers;
  const staleBefore = new Date(input.now.getTime() - FIELD_DECISION_LEASE_MS).toISOString();
  const rows = await database
    .update(offers)
    .set({
      autoRegistration: sql`jsonb_set(coalesce(${offers.autoRegistration}, '{}'::jsonb), '{fieldDecisionClaimedAt}', to_jsonb(${input.now.toISOString()}::text), true)`,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(offers.id, input.offerId),
        eq(offers.familyId, input.familyId),
        eq(offers.status, 'planned'),
        sql`${offers.autoRegistration}->>'phase' = ${FIELD_DECISION_PHASE}`,
        sql`(
          ${offers.autoRegistration}->>'fieldDecisionClaimedAt' is null
          or ${offers.autoRegistration}->>'fieldDecisionClaimedAt' < ${staleBefore}
        )`,
      ),
    )
    .returning({ id: offers.id });
  return rows.length > 0;
}

/** Lets a later retry take the decision after this turn could not finish it. */
export async function releaseFieldDecisionClaim(
  database: Database,
  input: { offerId: string; familyId: string; now: Date },
): Promise<void> {
  const offers = schema.authorizedSignupOffers;
  await database
    .update(offers)
    .set({
      autoRegistration: sql`${offers.autoRegistration} - 'fieldDecisionClaimedAt'`,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(offers.id, input.offerId),
        eq(offers.familyId, input.familyId),
        sql`${offers.autoRegistration}->>'phase' = ${FIELD_DECISION_PHASE}`,
      ),
    );
}

/** True while this offer is still the planned hold the yes wrote. */
export async function fieldDecisionStillHeld(
  database: Database,
  input: { offerId: string; familyId: string },
): Promise<boolean> {
  const offers = schema.authorizedSignupOffers;
  const [row] = await database
    .select({ id: offers.id })
    .from(offers)
    .where(
      and(
        eq(offers.id, input.offerId),
        eq(offers.familyId, input.familyId),
        eq(offers.status, 'planned'),
        sql`${offers.autoRegistration}->>'phase' = ${FIELD_DECISION_PHASE}`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Clears the hold only while the field decision is still open, so a later park stays.
 * State the plan already had is put back.
 */
export async function clearFieldDecisionHold(
  database: Database,
  input: { offerId: string; familyId: string; now: Date },
): Promise<void> {
  const offers = schema.authorizedSignupOffers;
  await database
    .update(offers)
    .set({
      autoRegistration: sql`case
        when ${offers.autoRegistration}->'fieldDecisionPrior' is null
          or ${offers.autoRegistration}->'fieldDecisionPrior' = 'null'::jsonb
        then null
        else ${offers.autoRegistration}->'fieldDecisionPrior'
      end`,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(offers.id, input.offerId),
        eq(offers.familyId, input.familyId),
        sql`${offers.autoRegistration}->>'phase' = ${FIELD_DECISION_PHASE}`,
      ),
    );
}

/** One offer, including a sign-in resume that is not a parent-reply park. */
export async function loadSignupOffer(
  database: Database,
  input: { offerId: string; familyId: string },
): Promise<ParkedOffer | null> {
  const offers = schema.authorizedSignupOffers;
  const [row] = await database
    .select({
      id: offers.id,
      childId: offers.childId,
      parentUserId: offers.parentUserId,
      registrationUrl: offers.registrationUrl,
      providerHost: offers.providerHost,
      activityKey: offers.activityKey,
      activityLabel: offers.activityLabel,
      authorizingMessageId: offers.authorizingMessageId,
      authorizedSessionId: offers.authorizedSessionId,
      planOpensAt: offers.planOpensAt,
      approvedPriceCents: offers.approvedPriceCents,
      sessions: offers.sessions,
      autoRegistration: offers.autoRegistration,
    })
    .from(offers)
    .where(and(eq(offers.id, input.offerId), eq(offers.familyId, input.familyId)))
    .limit(1);
  if (!row) return null;
  const persisted = parsePersistedAuto(row.autoRegistration);
  if (!persisted) return null;
  return {
    offerId: row.id,
    childId: row.childId,
    parentUserId: row.parentUserId,
    registrationUrl: row.registrationUrl,
    providerHost: row.providerHost,
    activityKey: row.activityKey,
    activityLabel: row.activityLabel,
    authorizingMessageId: row.authorizingMessageId,
    authorizedSessionId: row.authorizedSessionId,
    planOpensAt: row.planOpensAt,
    approvedPriceCents: row.approvedPriceCents,
    sessions: row.sessions,
    persisted,
  };
}
