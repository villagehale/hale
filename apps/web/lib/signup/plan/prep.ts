import { type Database, schema } from '@hale/db';
import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { pageOps } from '~/lib/monitoring/failure-page';
import { signupProviderHostAliases } from '../activenet-host';
import { signupProviderHost } from '../consent';
import { providerCredentialsEnabled } from '../credentials/flag';
import { type LoginCardText, hasOpenLoginLink, loginLinkForNotice } from '../login-link/store';
import type { SiteChoice, SiteFees } from '../site-choices';
import type { TakeoverPurpose } from '../takeover/purpose';
import { askIsOnTerms, someOfferHasTerms } from '../terms/store';
import type { SignupSession } from '../types';
import { type PlanNoticePart, asBubbles, withLinkBubbles } from './bubbles';
import { parentTimeZone } from './conversation';
import { noticeOpensAt } from './open-clock';
import { onPlanRunList, writePlanAudit } from './store';

/** Reminder fires 30 minutes before the open (6:30 for a 7:00 open). */
export const PRE_OPEN_LEAD_MS = 30 * 60_000;

export const PLAN_PREP_KINDS = ['login_ask', 'account_prep', 'pre_open'] as const;
export type PlanPrepKind = (typeof PLAN_PREP_KINDS)[number];

export type PlanNoticeKind =
  | PlanPrepKind
  | 'password_rejected'
  | 'options_mismatch'
  | 'seats'
  | 'receipt'
  | 'waitlist'
  | 'ask_dob'
  /** Recorded by the text that asks the parent whether Hale may tick the plan's waiver. */
  | 'ask_waiver'
  /** VIL-718 · the one takeover link for a step only the parent can do. */
  | 'takeover'
  /** VIL-718 · the takeover ended without the step done: Hale says so and stops. */
  | 'takeover_unfinished';

/**
 * The login card that follows the first bubble: what it is for, as its page and preview
 * state it. The writer writes the preview's words from these, never from anything else.
 */
export interface LoginCardFacts {
  sessionLabel: string | null;
  opensAt: { local: string; timeZone: string } | null;
  /** VIL-718 · a takeover card: the step the link opens Hale's browser for. */
  takeover?: TakeoverPurpose;
}

/**
 * VIL-718 · what a takeover text says. `minutes`: how long the link stays open. `ended`, on
 * `takeover_unfinished` only: the link ran out before a done (`ran_out`), the site still asked
 * for the step the parent said they finished (`still_there`), or it asked for yet another
 * step after the plan had asked as often as it may (`again`).
 */
export interface TakeoverNoticeFacts {
  purpose: TakeoverPurpose;
  mode: 'auto' | 'assisted';
  minutes: number | null;
  ended: 'ran_out' | 'still_there' | 'again' | null;
}

export interface PlanPrepFacts {
  kind: PlanNoticeKind;
  childFirstName: string | null;
  /** Null when registration is already open, so the writer is given no opening time. */
  opensAt: { local: string; timeZone: string } | null;
  host: string;
  language: string | null;
  loginStale?: boolean;
  passwordRejectionMessage?: string | null;
  passwordRule?: string | null;
  siteChoices?: readonly SiteChoice[] | null;
  askedStart?: string | null;
  sessionLabel?: string | null;
  fees?: SiteFees | null;
  confirmed?: boolean;
  joined?: boolean;
  /** Set when a login card goes with this notice; the writer then writes its preview too. */
  loginCard?: LoginCardFacts | null;
  /** VIL-718 · set on `takeover` and `takeover_unfinished` only. */
  takeover?: TakeoverNoticeFacts | null;
  /** The offer has a terms row: its labels and the site's words reach the writer marked. */
  labelsFromPage?: boolean;
}

/** The bubbles, and the card preview's words when one was asked for and passed its gate. */
export interface PlanPrepDraft {
  bubbles: readonly string[];
  card: LoginCardText | null;
}

export interface PlanPrepWriter {
  write(facts: PlanPrepFacts): Promise<PlanPrepDraft | null>;
}

/** What became of one notice: sent, held back (the parent cannot be texted), or stopped by a failed part. */
export type PlanPrepDelivery = 'sent' | 'withheld' | 'failed';

/**
 * One notice, in order. The login link is its own part, so the deliver can send it as a card.
 * `noticeKey` names a notice the sweep sends once per offer and retries until it goes: each
 * text bubble is ledgered under it with its index, so a retry never sends a bubble that
 * already went. Null for a one-off notice, which may rightly repeat.
 */
export type PlanPrepDeliver = (input: {
  familyId: string;
  parentUserId: string;
  offerId: string;
  kind: PlanNoticeKind;
  noticeKey: string | null;
  parts: readonly PlanNoticePart[];
  now: Date;
}) => Promise<PlanPrepDelivery>;

export interface PlanPrepDeps {
  writer: PlanPrepWriter;
  deliver: PlanPrepDeliver;
}

export interface PlanPrepSummary {
  offerId: string;
  kind: PlanPrepKind;
  /** `unwritten`: the model wrote nothing. Anything but `sent` leaves the notice for the next sweep. */
  outcome: PlanPrepDelivery | 'unwritten';
}

export async function hasPlanNotice(
  database: Database,
  offerId: string,
  kind: string,
): Promise<boolean> {
  const [row] = await database
    .select({ id: schema.providerLoginNotices.id })
    .from(schema.providerLoginNotices)
    .where(
      and(
        eq(schema.providerLoginNotices.offerId, offerId),
        eq(schema.providerLoginNotices.kind, kind),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export async function recordPlanNotice(
  database: Database,
  input: {
    familyId: string;
    offerId: string;
    providerHost: string;
    kind: string;
    now: Date;
  },
): Promise<boolean> {
  try {
    await database.insert(schema.providerLoginNotices).values({
      familyId: input.familyId,
      offerId: input.offerId,
      providerHost: input.providerHost,
      kind: input.kind,
      sentAt: input.now,
    });
    return true;
  } catch {
    return false;
  }
}

/** The plan's first choice: what the login is for. */
export function firstChoiceLabel(
  sessions: readonly SignupSession[],
  choiceIds: readonly string[] | null,
): string | null {
  const first = (choiceIds ?? [])[0];
  return sessions.find((session) => session.id === first)?.label ?? null;
}

/**
 * Whether the run at the open can already sign in: a saved login that is not stale, or a
 * provider session that lasts past the open. The run reads the same two (run.ts).
 * Only this plan's parent's own counts.
 */
async function loginReadyForOpen(
  database: Database,
  input: { familyId: string; parentUserId: string; providerHost: string; opensAt: Date },
): Promise<boolean> {
  if (providerCredentialsEnabled()) {
    const creds = schema.providerSignupCredentials;
    const [saved] = await database
      .select({ id: creds.id })
      .from(creds)
      .where(
        and(
          eq(creds.familyId, input.familyId),
          inArray(creds.providerHost, signupProviderHostAliases(input.providerHost)),
          isNull(creds.staleAt),
          eq(creds.parentUserId, input.parentUserId),
        ),
      )
      .limit(1);
    if (saved) return true;
  }
  const sessions = schema.providerSignupSessions;
  const [session] = await database
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.familyId, input.familyId),
        inArray(sessions.providerHost, signupProviderHostAliases(input.providerHost)),
        gt(sessions.expiresAt, input.opensAt),
        eq(sessions.parentUserId, input.parentUserId),
      ),
    )
    .limit(1);
  return Boolean(session);
}

function nextKind(
  sent: ReadonlySet<string>,
  opensAt: Date,
  now: Date,
  loginReady: boolean,
): PlanPrepKind | null {
  if (!loginReady && !sent.has('login_ask')) return 'login_ask';
  if (!loginReady && !sent.has('account_prep')) return 'account_prep';
  if (!sent.has('pre_open') && now.getTime() >= opensAt.getTime() - PRE_OPEN_LEAD_MS) {
    return 'pre_open';
  }
  return null;
}

/**
 * VIL-558 · the three parent texts that must exist before the open: the login
 * ask (with a /l/<code> link), account prep (create the provider account and
 * add the child as a family member), and the 30-minute reminder.
 * One kind per offer per sweep. Model-written, the card's preview too; a failed draft
 * sends nothing. The login ask's link replaces any open one for the host, except on a
 * retry, which reuses the card the ask already sent. Account prep follows a sweep later
 * and carries a link only when the parent holds no live card for the host, so the
 * login-ask card is never killed under the parent. Neither ask goes while the run can
 * already sign in.
 */
export async function runDueSignupPlanPrep(
  database: Database,
  sweep: { now: Date },
  deps: PlanPrepDeps,
): Promise<{ notices: PlanPrepSummary[] }> {
  const offers = schema.authorizedSignupOffers;
  const rows = await database
    .select()
    .from(offers)
    .where(
      and(
        eq(offers.status, 'planned'),
        gt(offers.planOpensAt, sweep.now),
        onPlanRunList(sql`${offers.familyId}`),
      ),
    );
  const notices: PlanPrepSummary[] = [];
  for (const offer of rows) {
    if (!offer.planOpensAt) continue;
    const host = signupProviderHost(offer.providerHost || new URL(offer.registrationUrl).hostname);
    const existing = await database
      .select({ kind: schema.providerLoginNotices.kind })
      .from(schema.providerLoginNotices)
      .where(eq(schema.providerLoginNotices.offerId, offer.id));
    const sent = new Set(existing.map((row) => row.kind));
    const asksLeft = !sent.has('login_ask') || !sent.has('account_prep');
    const loginReady =
      asksLeft &&
      (await loginReadyForOpen(database, {
        familyId: offer.familyId,
        parentUserId: offer.parentUserId,
        providerHost: host,
        opensAt: offer.planOpensAt,
      }));
    const kind = nextKind(sent, offer.planOpensAt, sweep.now, loginReady);
    if (!kind) continue;
    const [child] = await database
      .select({ name: schema.children.name })
      .from(schema.children)
      .where(eq(schema.children.id, offer.childId))
      .limit(1);
    const sessionLabel = firstChoiceLabel(offer.sessions, offer.planChoiceIds);
    const opensAt = noticeOpensAt(
      offer.planOpensAt,
      await parentTimeZone(database, offer.parentUserId),
      offer.registrationUrl,
      host,
    );
    const carriesCard =
      kind === 'login_ask' ||
      (kind === 'account_prep' &&
        !(await hasOpenLoginLink(database, {
          familyId: offer.familyId,
          providerHost: host,
          now: sweep.now,
        })));
    const facts: PlanPrepFacts = {
      kind,
      childFirstName: child?.name ?? null,
      opensAt,
      host,
      language: await readParentLanguage(database, {
        familyId: offer.familyId,
        parentUserId: offer.parentUserId,
      }),
      sessionLabel,
      loginCard: carriesCard ? { sessionLabel, opensAt } : null,
      ...((await someOfferHasTerms(database, { familyId: offer.familyId, offerIds: [offer.id] }))
        ? { labelsFromPage: true }
        : {}),
    };
    const outcome = await deliverRecordedPrepNotice(
      database,
      {
        familyId: offer.familyId,
        parentUserId: offer.parentUserId,
        offerId: offer.id,
        providerHost: host,
        kind,
        facts,
        carriesCard,
        now: sweep.now,
      },
      deps,
    );
    notices.push({ offerId: offer.id, kind, outcome });
  }
  return { notices };
}

/** VIL-715 · on the terms lane a text the model could not write is named on #ops. */
async function pageUnwrittenOnTerms(
  database: Database,
  familyId: string,
  offerId: string,
): Promise<void> {
  if (!(await askIsOnTerms(database, familyId, offerId))) return;
  await pageOps(database, {
    site: 'registration_text_unwritten',
    facts: { moment: 'run_notice' },
    ref: offerId,
  });
}

/**
 * The recorded prep notice: the writer's bubbles, the login card when this kind carries
 * one, then the row that makes a later sweep send this kind at most once. The day-before
 * sweep and a plan that has already reached its open with no city login use this same send.
 */
export async function deliverRecordedPrepNotice(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    offerId: string;
    providerHost: string;
    kind: PlanPrepKind;
    facts: PlanPrepFacts;
    carriesCard: boolean;
    now: Date;
  },
  deps: PlanPrepDeps,
): Promise<PlanPrepSummary['outcome']> {
  const draft = await deps.writer.write(input.facts);
  const written = draft ? asBubbles(draft.bubbles) : null;
  if (!draft || !written) {
    console.warn(
      { offerId: input.offerId, kind: input.kind, code: 'unwritten' },
      'signup plan prep: not sent',
    );
    await pageUnwrittenOnTerms(database, input.familyId, input.offerId);
    return 'unwritten';
  }
  const linkKind = input.kind === 'login_ask' || input.kind === 'account_prep' ? input.kind : null;
  const card =
    input.carriesCard && linkKind
      ? await loginLinkForNotice(database, {
          familyId: input.familyId,
          parentUserId: input.parentUserId,
          offerId: input.offerId,
          providerHost: input.providerHost,
          purpose: {
            kind: linkKind,
            sessionLabel: input.facts.sessionLabel ?? input.facts.loginCard?.sessionLabel ?? null,
            opensAt: input.facts.loginCard?.opensAt ?? null,
            card: draft.card,
          },
          now: input.now,
        })
      : null;
  const link = card?.status === 'minted' ? card : null;
  const delivered = await deps.deliver({
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    offerId: input.offerId,
    kind: input.kind,
    noticeKey: `${input.offerId}:${input.kind}`,
    parts: withLinkBubbles(written, link),
    now: input.now,
  });
  if (delivered !== 'sent') return delivered;
  await recordPlanNotice(database, {
    familyId: input.familyId,
    offerId: input.offerId,
    providerHost: input.providerHost,
    kind: input.kind,
    now: input.now,
  });
  await writePlanAudit(database, {
    familyId: input.familyId,
    actor: input.parentUserId,
    offerId: input.offerId,
    after: { step: `plan_${input.kind}`, host: input.providerHost },
  });
  return 'sent';
}

/**
 * One event-driven notice (rejected password, mismatched options). Each part is its own send.
 * With `mintLink`, the facts carry `loginCard`; the card is minted after the draft, so its
 * preview holds the words the writer wrote for it.
 */
export async function sendSignupPlanNotice(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    offerId: string;
    providerHost: string;
    kind: PlanNoticeKind;
    facts: PlanPrepFacts;
    mintLink?: (card: LoginCardText | null) => Promise<{ url: string; id: string }>;
    linkAfter?: number;
    now: Date;
  },
  deps: PlanPrepDeps,
): Promise<boolean> {
  const draft = await deps.writer.write(input.facts);
  const written = draft ? asBubbles(draft.bubbles) : null;
  if (!draft || !written) {
    await pageUnwrittenOnTerms(database, input.familyId, input.offerId);
    return false;
  }
  const link = input.mintLink ? await input.mintLink(draft.card) : null;
  const delivered = await deps.deliver({
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    offerId: input.offerId,
    kind: input.kind,
    noticeKey: null,
    parts: withLinkBubbles(written, link, input.linkAfter ?? 0),
    now: input.now,
  });
  if (delivered !== 'sent') return false;
  await writePlanAudit(database, {
    familyId: input.familyId,
    actor: input.parentUserId,
    offerId: input.offerId,
    after: { step: `plan_${input.kind}`, host: input.providerHost },
  });
  return true;
}

/** Planned offers whose 30-minute reminder is due, for tests. */
export function preOpenDueAt(opensAt: Date): Date {
  return new Date(opensAt.getTime() - PRE_OPEN_LEAD_MS);
}

export function plannedOfferDueForPrep(
  offer: { status: string; planOpensAt: Date | null },
  now: Date,
): boolean {
  return offer.status === 'planned' && offer.planOpensAt !== null && offer.planOpensAt > now;
}
