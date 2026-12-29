import { type Database, schema } from '@hale/db';
import { and, eq, isNull, lte, or, sql } from 'drizzle-orm';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { pageOps } from '~/lib/monitoring/failure-page';
import { browserUseSignupPaymentEnabled } from '../browser-use/flag';
import { deliverSignupBubbles } from '../deliver-bubbles';
import { parentTimeZone } from '../plan/conversation';
import { writePlanAudit } from '../plan/store';
import { type PlanReplyFacts, type PlanReplyWriter, createPlanReplyWriter } from '../plan/writer';
import { pendingApprovalEnabled } from './flag';
import { type AutoRunState, freshAutoRun } from './flow';
import type { MemoryField } from './memory';
import { defaultAskClient } from './parent-ask';
import { loadPersistedAuto, persistedRecord, savePersistedAuto } from './persist';
import type { AccountMailNote } from './verify-gmail';

/** About three business days, the window after a staff-approval note. Weekends are not counted. */
export const PENDING_APPROVAL_BUSINESS_DAYS = 3;

/** Parked offers are not listed in Gmail on every minute cron. */
export const PENDING_APPROVAL_SWEEP_MS = 10 * 60 * 1000;

/** Message reads for one sweep, across every parked offer. Lists are separate. */
export const PENDING_APPROVAL_MAIL_CAP = 20;

const MAIL_READS_PER_OFFER = 8;

/** A one-shot left in `submitting` is released after this, so a dead run can sign in again. */
export const ONE_SHOT_SUBMIT_LEASE_MS = 20 * 60 * 1000;

const NOTICE_ATTEMPTS = 2;

export type PendingDelivery = 'sent' | 'failed' | 'withheld' | 'unwritten';

export interface SignInResumeFlags {
  generatedAccount: boolean;
  generatedAccountSignIn: boolean;
  accountCreate: boolean;
}

/**
 * A resumed run signs in with the account this signup already created.
 * A first run is unchanged: the generated account is only the one just stored.
 */
export function signInResumeEngineFlags(input: {
  signInResume: boolean;
  creatingAccount: boolean;
  hasCredentials: boolean;
  accountCreate: boolean;
}): SignInResumeFlags {
  if (input.signInResume) {
    return {
      generatedAccount: input.hasCredentials,
      generatedAccountSignIn: input.hasCredentials,
      accountCreate: false,
    };
  }
  return {
    generatedAccount: input.creatingAccount && input.hasCredentials,
    generatedAccountSignIn: false,
    accountCreate: input.accountCreate,
  };
}

const WEEKEND = new Set([0, 6]);

function calendarWeekday(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function addCalendarDay(
  year: number,
  month: number,
  day: number,
): { year: number; month: number; day: number } {
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
}

function zonedParts(
  date: Date,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const bag: Record<string, string> = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== 'literal') bag[part.type] = part.value;
  }
  const hour = Number(bag.hour);
  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    hour: hour === 24 ? 0 : hour,
    minute: Number(bag.minute),
    second: Number(bag.second),
  };
}

function zonedToUtc(
  parts: { year: number; month: number; day: number; hour: number; minute: number; second: number },
  timeZone: string,
): Date {
  let utc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  for (let i = 0; i < 4; i += 1) {
    const got = zonedParts(new Date(utc), timeZone);
    const gotAsUtc = Date.UTC(got.year, got.month - 1, got.day, got.hour, got.minute, got.second);
    const want = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    );
    const delta = want - gotAsUtc;
    if (delta === 0) break;
    utc += delta;
  }
  return new Date(utc);
}

/** `days` business days after `start`, at the same local time. An unknown zone is UTC. */
export function addBusinessDays(start: Date, days: number, timeZone: string): Date {
  let zone = timeZone;
  let parts: ReturnType<typeof zonedParts>;
  try {
    parts = zonedParts(start, zone);
  } catch {
    zone = 'UTC';
    parts = zonedParts(start, zone);
  }
  let cursor = { year: parts.year, month: parts.month, day: parts.day };
  let added = 0;
  while (added < days) {
    cursor = addCalendarDay(cursor.year, cursor.month, cursor.day);
    if (!WEEKEND.has(calendarWeekday(cursor.year, cursor.month, cursor.day))) added += 1;
  }
  return zonedToUtc(
    { ...cursor, hour: parts.hour, minute: parts.minute, second: parts.second },
    zone,
  );
}

export function defaultPendingApprovalWriter(): PlanReplyWriter {
  return createPlanReplyWriter(() => defaultAskClient());
}

function pendingReplyFacts(input: {
  moment: 'pending_approval' | 'pending_approval_closed';
  familyId: string;
  childFirstName: string | null;
  activityLabel: string | null;
  language: string | null;
}): PlanReplyFacts {
  const name = input.activityLabel?.trim() ?? '';
  return {
    moment: input.moment,
    mode: 'auto',
    paymentEnabled: browserUseSignupPaymentEnabled(input.familyId),
    childFirstName: input.childFirstName,
    opensAt: { local: '', timeZone: 'UTC' },
    sessions: [{ label: name || 'Class', startsAt: '', endsAt: '', priceCents: null }],
    maxPriceCents: null,
    waiverAccepted: null,
    question: null,
    refusal: null,
    run: null,
    language: input.language,
    ...(name ? { activityLabel: name } : {}),
  };
}

function bubblesOf(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((bubble) => bubble.trim())
    .filter((bubble) => bubble.length > 0);
}

async function deliverNotice(
  database: Database,
  transport: ChannelTransport | null,
  input: {
    offerId: string;
    familyId: string;
    parentUserId: string;
    text: string | null;
    dedupeKey: string;
    now: Date;
    link: string | null;
  },
): Promise<PendingDelivery> {
  if (!input.text) return 'unwritten';
  if (!transport) {
    console.info(
      { absent: 'transport', offerId: input.offerId },
      'signup pending approval: not sent',
    );
    return 'unwritten';
  }
  return deliverSignupBubbles(database, transport, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    bubbles: bubblesOf(input.text),
    link: input.link,
    dedupeKey: input.dedupeKey,
    now: input.now,
    offerIds: [input.offerId],
  });
}

async function pageUnwritten(
  database: Database,
  offerId: string,
  page: typeof pageOps,
): Promise<void> {
  await page(database, {
    site: 'registration_text_unwritten',
    facts: { moment: 'run_notice' },
    ref: offerId,
  });
}

export async function parkPendingApproval(
  database: Database,
  input: {
    offerId: string;
    familyId: string;
    parentUserId: string;
    childFirstName: string | null;
    activityLabel: string | null;
    registrationUrl: string;
    now: Date;
    /** The note's date. The wait starts then, not at the moment the run parked. */
    pendingSince?: Date | null;
  },
  deps: {
    writer?: PlanReplyWriter;
    transport: ChannelTransport | null;
    page?: typeof pageOps;
  },
): Promise<PendingDelivery> {
  const prior = await loadPersistedAuto(database, {
    offerId: input.offerId,
    familyId: input.familyId,
  });
  const base = prior?.state ?? freshAutoRun();
  const language = await readParentLanguage(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
  });
  const writer = deps.writer ?? defaultPendingApprovalWriter();
  const text = await writer.write(
    pendingReplyFacts({
      moment: 'pending_approval',
      familyId: input.familyId,
      childFirstName: input.childFirstName,
      activityLabel: input.activityLabel,
      language,
    }),
  );
  const delivery = await deliverNotice(database, deps.transport, {
    offerId: input.offerId,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    text,
    dedupeKey: `signup-pending-approval:${input.offerId}`,
    now: input.now,
    link: null,
  });
  const notice = delivery === 'sent' ? 'sent' : delivery === 'failed' ? 'unsent' : 'unwritten';
  const since =
    input.pendingSince && !Number.isNaN(input.pendingSince.getTime())
      ? input.pendingSince
      : input.now;
  await savePersistedAuto(database, {
    offerId: input.offerId,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    state: {
      ...base,
      phase: 'pending_approval',
      parentSaidYes: true,
      hasStoredLogin: true,
      signInResume: false,
      pendingSince: since.toISOString(),
      pendingNotice: notice,
      pendingNoticeAttempts: (base.pendingNoticeAttempts ?? 0) + (delivery === 'sent' ? 0 : 1),
      approvalSeen: false,
      actions: base.actions.includes('yes') ? base.actions : ['yes', ...base.actions],
    },
    required: prior?.required ?? [],
    now: input.now,
    releaseClaim: true,
    holdingClaim: true,
  });
  if (notice === 'unwritten') await pageUnwritten(database, input.offerId, deps.page ?? pageOps);
  return delivery;
}

/**
 * The mailbox already said the account is approved. Sign in on the next run.
 * No waiting text: the parent is not told the city is still deciding.
 */
export async function holdApprovedSignIn(
  database: Database,
  input: {
    offerId: string;
    familyId: string;
    parentUserId: string;
    now: Date;
    pendingSince?: Date | null;
  },
): Promise<void> {
  const prior = await loadPersistedAuto(database, {
    offerId: input.offerId,
    familyId: input.familyId,
  });
  const base = prior?.state ?? freshAutoRun();
  const since =
    input.pendingSince && !Number.isNaN(input.pendingSince.getTime())
      ? input.pendingSince
      : input.now;
  await savePersistedAuto(database, {
    offerId: input.offerId,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    state: {
      ...base,
      phase: 'registering',
      parentSaidYes: true,
      hasStoredLogin: true,
      signInResume: true,
      approvalSeen: true,
      pendingSince: since.toISOString(),
      actions: base.actions.includes('yes') ? base.actions : ['yes', ...base.actions],
    },
    required: prior?.required ?? [],
    now: input.now,
    releaseClaim: true,
    holdingClaim: true,
  });
}

interface PendingRow {
  id: string;
  familyId: string;
  parentUserId: string;
  childId: string;
  registrationUrl: string;
  providerHost: string;
  activityLabel: string | null;
  planOpensAt: Date | null;
  planLeaseUntil: Date | null;
  status: string;
  autoRegistration: unknown;
}

export interface PendingApprovalSweepDeps {
  writer?: PlanReplyWriter;
  transport: ChannelTransport | null;
  readNotes: (input: {
    familyId: string;
    parentUserId: string;
    providerHost: string;
    since: Date;
    accountEmail?: string | null;
    maxMessages?: number;
  }) => Promise<readonly AccountMailNote[]>;
  judge: (note: { subject: string; body: string }) => Promise<
    'pending_approval' | 'approved' | 'other' | null
  >;
  /** One-shot offers have no plan open. Plans are left for the plan claim. */
  resumeOneShot?: (input: {
    offerId: string;
    familyId: string;
    parentUserId: string;
    now: Date;
  }) => Promise<void>;
  planRunEnabled?: boolean;
  browserSignupEnabled?: boolean;
  page?: typeof pageOps;
}

async function childName(
  database: Database,
  familyId: string,
  childId: string,
): Promise<string | null> {
  const [child] = await database
    .select({ name: schema.children.name })
    .from(schema.children)
    .where(and(eq(schema.children.id, childId), eq(schema.children.familyId, familyId)))
    .limit(1);
  return child?.name ?? null;
}

function remembered(
  state: AutoRunState,
  id: string,
  kind: 'pending_approval' | 'approved' | 'other' | null,
): AutoRunState {
  if (!kind) return state;
  const ids = state.judgedMailIds ?? [];
  if (ids.includes(id)) return state;
  return { ...state, judgedMailIds: [...ids, id].slice(-20) };
}

/**
 * Staff-approval waits. An in-window approval resumes from sign-in. At the
 * deadline with none, one follow-up is sent and the offer is handed back.
 * Off, this reads nothing and changes nothing.
 */
export async function advancePendingApprovals(
  database: Database,
  input: { now: Date },
  deps: PendingApprovalSweepDeps,
): Promise<{ resumed: string[]; closed: string[] }> {
  if (!pendingApprovalEnabled()) return { resumed: [], closed: [] };
  const offers = schema.authorizedSignupOffers;
  const rows = (await database
    .select({
      id: offers.id,
      familyId: offers.familyId,
      parentUserId: offers.parentUserId,
      childId: offers.childId,
      registrationUrl: offers.registrationUrl,
      providerHost: offers.providerHost,
      activityLabel: offers.activityLabel,
      planOpensAt: offers.planOpensAt,
      planLeaseUntil: offers.planLeaseUntil,
      status: offers.status,
      autoRegistration: offers.autoRegistration,
    })
    .from(offers)
    .where(
      sql`${offers.status} in ('planned', 'submitting') and (
        ${offers.autoRegistration}->>'phase' = 'pending_approval'
        or (
          ${offers.autoRegistration}->>'phase' = 'registering'
          and ${offers.autoRegistration}->>'signInResume' = 'true'
          and ${offers.planOpensAt} is null
        )
      )`,
    )) as PendingRow[];
  const resumed: string[] = [];
  const closed: string[] = [];
  const budget = { left: PENDING_APPROVAL_MAIL_CAP };
  for (const row of rows) {
    try {
      const outcome = await advanceOne(database, row, input.now, deps, budget);
      if (outcome === 'resumed') resumed.push(row.id);
      if (outcome === 'closed') closed.push(row.id);
    } catch (err) {
      console.warn(
        { offerId: row.id, error: err instanceof Error ? err.name : 'unknown' },
        'signup pending approval: offer skipped',
      );
    }
  }
  return { resumed, closed };
}

async function parentAccountEmail(
  database: Database,
  parentUserId: string,
): Promise<string | null> {
  const [parent] = await database
    .select({ email: schema.users.email })
    .from(schema.users)
    .where(eq(schema.users.id, parentUserId))
    .limit(1);
  const email = parent?.email?.trim() ?? '';
  return email.length > 0 ? email : null;
}

async function advanceOne(
  database: Database,
  row: PendingRow,
  now: Date,
  deps: PendingApprovalSweepDeps,
  budget: { left: number },
): Promise<'resumed' | 'closed' | 'waiting'> {
  const persisted = await loadPersistedAuto(database, { offerId: row.id, familyId: row.familyId });
  const state = persisted?.state;
  if (!state?.pendingSince) return 'waiting';
  const pendingSince = new Date(state.pendingSince);
  if (Number.isNaN(pendingSince.getTime())) return 'waiting';
  let zone = 'UTC';
  try {
    zone = await parentTimeZone(database, row.parentUserId);
  } catch {
    zone = 'UTC';
  }
  const deadline = addBusinessDays(pendingSince, PENDING_APPROVAL_BUSINESS_DAYS, zone);
  const signingIn = state.phase === 'registering' && state.signInResume === true;
  if (signingIn) {
    // The approval already arrived. The deadline closes only a wait with no approval.
    let status = row.status;
    if (status === 'submitting' && row.planOpensAt === null) {
      const lease = row.planLeaseUntil?.getTime() ?? 0;
      if (lease > now.getTime()) return 'waiting';
      const released = await releaseOneShotLease(database, row, now);
      if (!released) return 'waiting';
      status = 'planned';
    }
    if (
      status === 'planned' &&
      row.planOpensAt === null &&
      deps.browserSignupEnabled !== false &&
      deps.resumeOneShot
    ) {
      await deps.resumeOneShot({
        offerId: row.id,
        familyId: row.familyId,
        parentUserId: row.parentUserId,
        now,
      });
      return 'resumed';
    }
    // A live lease is a sign-in still running. A runner that is off is paged,
    // and the next sweep resumes once that runner is back.
    if (deps.browserSignupEnabled === false) {
      await (deps.page ?? pageOps)(database, {
        site: 'registration_approval_held',
        facts: {},
        ref: row.id,
      });
    }
    return 'waiting';
  }
  const checked = state.pendingMailCheckedAt ? Date.parse(state.pendingMailCheckedAt) : Number.NaN;
  const mailFresh = Number.isFinite(checked) && now.getTime() - checked < PENDING_APPROVAL_SWEEP_MS;
  const atDeadline = now.getTime() >= deadline.getTime();
  let notes: readonly AccountMailNote[] = [];
  let next = state;
  if (!mailFresh || atDeadline) {
    const cap = Math.min(MAIL_READS_PER_OFFER, budget.left);
    if (cap > 0) {
      budget.left -= cap;
      const accountEmail = await parentAccountEmail(database, row.parentUserId);
      notes = await deps.readNotes({
        familyId: row.familyId,
        parentUserId: row.parentUserId,
        providerHost: row.providerHost,
        since: pendingSince,
        ...(accountEmail ? { accountEmail } : {}),
        maxMessages: cap,
      });
      next = { ...next, pendingMailCheckedAt: now.toISOString() };
    }
  }
  let approved = state.approvalSeen === true;
  const seen = new Set(state.judgedMailIds ?? []);
  for (const note of notes) {
    if (note.internalDateMs <= pendingSince.getTime()) continue;
    if (note.internalDateMs > deadline.getTime()) continue;
    if (seen.has(note.id)) continue;
    const kind = await deps.judge({ subject: note.subject, body: note.body });
    next = remembered(next, note.id, kind);
    if (kind === 'approved') approved = true;
  }
  if (approved) {
    const plan = row.planOpensAt !== null;
    const canResume = plan
      ? deps.planRunEnabled !== false
      : deps.browserSignupEnabled !== false && Boolean(deps.resumeOneShot);
    if (!canResume) {
      await (deps.page ?? pageOps)(database, {
        site: 'registration_approval_held',
        facts: {},
        ref: row.id,
      });
      const held = { ...next, approvalSeen: true };
      if (
        held.approvalSeen !== state.approvalSeen ||
        held.pendingMailCheckedAt !== state.pendingMailCheckedAt ||
        (held.judgedMailIds ?? []).join() !== (state.judgedMailIds ?? []).join()
      ) {
        await savePersistedAuto(database, {
          offerId: row.id,
          familyId: row.familyId,
          parentUserId: row.parentUserId,
          state: held,
          required: persisted?.required ?? [],
          now,
          releaseClaim: false,
        });
      }
      return 'waiting';
    }
    await savePersistedAuto(database, {
      offerId: row.id,
      familyId: row.familyId,
      parentUserId: row.parentUserId,
      state: {
        ...next,
        phase: 'registering',
        signInResume: true,
        parentSaidYes: true,
        hasStoredLogin: true,
        approvalSeen: true,
      },
      required: persisted?.required ?? [],
      now,
      releaseClaim: true,
      holdingClaim: true,
    });
    if (!plan && deps.resumeOneShot) {
      await deps.resumeOneShot({
        offerId: row.id,
        familyId: row.familyId,
        parentUserId: row.parentUserId,
        now,
      });
    }
    return 'resumed';
  }
  if (now.getTime() >= deadline.getTime()) {
    const closed = await closePending(database, row, next, persisted?.required ?? [], now, deps);
    return closed ? 'closed' : 'waiting';
  }
  if (next !== state) {
    await savePersistedAuto(database, {
      offerId: row.id,
      familyId: row.familyId,
      parentUserId: row.parentUserId,
      state: next,
      required: persisted?.required ?? [],
      now,
      releaseClaim: false,
    });
  }
  if (next.pendingNotice !== 'sent' && (next.pendingNoticeAttempts ?? 0) < NOTICE_ATTEMPTS) {
    await retryWaitingNotice(database, row, next, persisted?.required ?? [], now, deps);
  }
  return 'waiting';
}

async function retryWaitingNotice(
  database: Database,
  row: PendingRow,
  state: AutoRunState,
  required: readonly MemoryField[],
  now: Date,
  deps: PendingApprovalSweepDeps,
): Promise<void> {
  const language = await readParentLanguage(database, {
    familyId: row.familyId,
    parentUserId: row.parentUserId,
  });
  const writer = deps.writer ?? defaultPendingApprovalWriter();
  const text = await writer.write(
    pendingReplyFacts({
      moment: 'pending_approval',
      familyId: row.familyId,
      childFirstName: await childName(database, row.familyId, row.childId),
      activityLabel: row.activityLabel,
      language,
    }),
  );
  const delivery = await deliverNotice(database, deps.transport, {
    offerId: row.id,
    familyId: row.familyId,
    parentUserId: row.parentUserId,
    text,
    dedupeKey: `signup-pending-approval:${row.id}`,
    now,
    link: null,
  });
  const notice = delivery === 'sent' ? 'sent' : delivery === 'failed' ? 'unsent' : 'unwritten';
  await savePersistedAuto(database, {
    offerId: row.id,
    familyId: row.familyId,
    parentUserId: row.parentUserId,
    state: {
      ...state,
      pendingNotice: notice,
      pendingNoticeAttempts: (state.pendingNoticeAttempts ?? 0) + (delivery === 'sent' ? 0 : 1),
    },
    required,
    now,
    releaseClaim: false,
  });
  if (notice === 'unwritten') await pageUnwritten(database, row.id, deps.page ?? pageOps);
}

async function closePending(
  database: Database,
  row: PendingRow,
  state: AutoRunState,
  required: readonly MemoryField[],
  now: Date,
  deps: PendingApprovalSweepDeps,
): Promise<boolean> {
  const offers = schema.authorizedSignupOffers;
  const claimed = await database
    .update(offers)
    .set({
      status: 'handed_back',
      planResume: null,
      planLeaseUntil: null,
      autoRegistration: persistedRecord(
        { ...state, phase: 'ready', signInResume: false, pendingNotice: 'unwritten' },
        required,
      ),
      updatedAt: now,
    })
    .where(
      and(
        eq(offers.id, row.id),
        eq(offers.familyId, row.familyId),
        sql`${offers.autoRegistration}->>'phase' = 'pending_approval'`,
      ),
    )
    .returning({ id: offers.id });
  if (claimed.length === 0) return false;
  const language = await readParentLanguage(database, {
    familyId: row.familyId,
    parentUserId: row.parentUserId,
  });
  const writer = deps.writer ?? defaultPendingApprovalWriter();
  let delivery: PendingDelivery = 'unwritten';
  try {
    const text = await writer.write(
      pendingReplyFacts({
        moment: 'pending_approval_closed',
        familyId: row.familyId,
        childFirstName: await childName(database, row.familyId, row.childId),
        activityLabel: row.activityLabel,
        language,
      }),
    );
    delivery = await deliverNotice(database, deps.transport, {
      offerId: row.id,
      familyId: row.familyId,
      parentUserId: row.parentUserId,
      text,
      dedupeKey: `signup-pending-approval-closed:${row.id}`,
      now,
      link: row.registrationUrl,
    });
  } catch {
    delivery = 'unwritten';
  }
  if (delivery === 'sent') {
    await database
      .update(offers)
      .set({
        autoRegistration: persistedRecord(
          { ...state, phase: 'ready', signInResume: false, pendingNotice: 'sent' },
          required,
        ),
        updatedAt: now,
      })
      .where(and(eq(offers.id, row.id), eq(offers.familyId, row.familyId)));
  }
  await writePlanAudit(database, {
    familyId: row.familyId,
    actor: row.parentUserId,
    offerId: row.id,
    after: { step: 'pending_approval_closed', notice: delivery },
  });
  if (delivery !== 'sent') await pageUnwritten(database, row.id, deps.page ?? pageOps);
  return true;
}

async function releaseOneShotLease(
  database: Database,
  row: PendingRow,
  now: Date,
): Promise<boolean> {
  const offers = schema.authorizedSignupOffers;
  const released = await database
    .update(offers)
    .set({ status: 'planned', planLeaseUntil: null, updatedAt: now })
    .where(
      and(
        eq(offers.id, row.id),
        eq(offers.familyId, row.familyId),
        eq(offers.status, 'submitting'),
        or(isNull(offers.planLeaseUntil), lte(offers.planLeaseUntil, now)),
      ),
    )
    .returning({ id: offers.id });
  return released.length > 0;
}
