import { type Database, schema } from '@hale/db';
import { and, eq, sql } from 'drizzle-orm';
import { writePlanAudit } from '../plan/store';
import type { SignupSession } from '../types';

import { pendingApprovalEnabled } from './flag';
import { type AutoRunState, PARKED_PHASES, type ParkedPhase, autoActionAudit } from './flow';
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
  },
): Promise<void> {
  const offers = schema.authorizedSignupOffers;
  await database
    .update(offers)
    .set({
      autoRegistration: persistedRecord(input.state, input.required),
      ...(input.releaseClaim
        ? { status: 'planned' as const, planResume: null, planLeaseUntil: null }
        : {}),
      updatedAt: input.now,
    })
    .where(and(eq(offers.id, input.offerId), eq(offers.familyId, input.familyId)));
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
