import { createHmac } from 'node:crypto';
import { type Database, schema } from '@hale/db';
import { and, eq, gt, gte, inArray, lt, ne, sql } from 'drizzle-orm';
import { posthogIdSalt } from '~/lib/analytics/identity';
import {
  type CaptureOutcome,
  captureServerEvent,
  hashFamilyId,
} from '~/lib/analytics/server-capture';
import { SPOT_PORTAL_HOSTS } from '~/lib/channel/spots/url';
import { CLAIM_EPOCH, STALE_CLAIM_MS } from '~/lib/monitoring/failure-page';
import { type OpsDailyOutcome, postOnce } from '~/lib/monitoring/ops-daily';
import type { OpsPageOutcome } from '~/lib/monitoring/ops-slack';
import { MUNICIPALITY_SOURCE_HOST } from '~/lib/registration/registration-windows';
import { parentTakesOverLiveView } from './browser-use/keep-alive';
import { sameProviderHost } from './browser-use/watch/context';
import { signupRunRecordEnabled } from './flag';
import { planModeFor, providerHint } from './plan/towns';

/**
 * VIL-871 · one record per signup run, read from the rows the run wrote and from nothing it
 * held in memory, so a run whose process died is recorded by the sweep that finds it.
 *
 * A run starts at its claim's first audit row: `authorized` on the one-shot lane, `plan_started`
 * on the plan lane, or `plan_resumed` when the sweep that claimed it died before writing that.
 * It ends at `plan_finished` or `plan_parked`, at the next claim of the same offer, or once
 * nothing can still be writing it: {@link RUN_SETTLE_MS} after its last write, with the offer no
 * longer `submitting` on the plan lane. A run handed to the parent waits up to
 * {@link PARENT_FINISH_WAIT_MS} for a booking email that says the parent finished it.
 *
 * The record carries ids, hosts and closed codes only: never a name, a phone, an email, a date
 * of birth, a card, a live view or any URL.
 */

export const SIGNUP_RUN_FINISHED_ROUTE = 'posthog:signup_run_finished';
export const SIGNUP_WEEK_ROUTE = 'ops:signup-week';
/** Longer than any process that writes a run's rows can live (800 s), as a plan's lease is. */
export const RUN_SETTLE_MS = 15 * 60_000;
export const PARENT_FINISH_WAIT_MS = 60 * 60_000;
export const RUN_RECORD_LOOKBACK_MS = 7 * 24 * 60 * 60_000;
const RUN_RECORD_MAX = 25;
const DAY_MS = 24 * 60 * 60_000;
const POSTED_COUNT = 1;

export type SignupRunResult =
  | 'confirmed'
  | 'waitlisted'
  | 'full'
  | 'handed_to_parent'
  | 'finished_by_parent'
  | 'failed'
  | 'cancelled';

export type SignupFailureReason =
  | 'sign_in'
  | 'captcha_handoff'
  | 'payment'
  | 'timeout'
  | 'page_changed'
  | 'other';

export type SignupPaymentPath = 'link' | 'saved_card' | 'takeover' | 'free' | 'none';

const STAGES = [
  'claimed',
  'started',
  'queued',
  'filled',
  'checkout',
  'cart_check',
  'spending_cap',
  'final_total',
  'payment',
  'confirmed',
] as const;
export type SignupStage = (typeof STAGES)[number];

const STAGE_OF_STEP: Readonly<Record<string, SignupStage>> = {
  authorized: 'started',
  plan_started: 'started',
  plan_resumed: 'started',
  plan_checkpointed: 'queued',
  plan_ready: 'filled',
  plan_checkout: 'checkout',
  plan_cart_check: 'cart_check',
  plan_spending_cap: 'spending_cap',
  plan_final_total: 'final_total',
  plan_payment: 'payment',
};

/** The event's properties. Every key passes `buildEvent`'s gate. */
export interface SignupRunProperties {
  lane: 'one_shot' | 'plan';
  mode: string;
  provider_host: string;
  provider_hint?: string;
  vendor: 'activenet' | 'xplor_perfectmind' | 'other';
  city: string;
  outcome: string;
  stop_reason: string;
  last_stage: SignupStage;
  result: SignupRunResult;
  failure_reason?: SignupFailureReason;
  minutes: number;
  browser_cost_usd?: number;
  payment_path: SignupPaymentPath;
  parent_told: boolean;
  open_to_submit_seconds?: number;
}

export interface SignupRunRecord {
  /** The run's first audit row, or `offer:<id>` for a one-shot claim that died before one. */
  key: string;
  familyId: string;
  endedAt: Date;
  properties: SignupRunProperties;
}

interface OfferFacts {
  id: string;
  familyId: string;
  status: string;
  registrationUrl: string;
  providerHost: string;
  planOpensAt: Date | null;
  planAlreadyOpen: boolean | null;
  planResume: unknown;
  planAvailability: Record<string, unknown> | null;
  lastAskedAt: Date | null;
  updatedAt: Date;
}

interface Step {
  id: string;
  step: string;
  after: Record<string, unknown>;
  at: Date;
}

interface Run {
  key: string;
  lane: 'one_shot' | 'plan';
  startedAt: Date;
  rows: Step[];
  end: Step | null;
  /** A later claim of the same offer started: this run is over. */
  closed: boolean;
}

const RUN_STARTS = new Set(['authorized', 'plan_started']);
const PLAN_ENDS = new Set(['plan_finished', 'plan_parked']);
/** A one-shot report from another turn that found this run already going. */
const NOT_THIS_RUN = 'already_in_progress';

/** A snake_case code and nothing else, as `captureAgentError` takes one. */
const ENUM_TOKEN = /^[a-z][a-z0-9_]{0,39}$/;
const HOSTNAME = /^[a-z0-9][a-z0-9.-]{0,252}$/;

function code(value: unknown, fallback: string): string {
  if (value === undefined || value === null) return fallback;
  return typeof value === 'string' && ENUM_TOKEN.test(value) && !/\d{7,}/.test(value)
    ? value
    : 'unclassified';
}

/** A cost as a row stored it. Never a figure long enough to be a card number. */
function usd(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed < 1_000_000 ? parsed : null;
}

function quietSince(offer: OfferFacts, run: Run): Date {
  const last = run.rows.at(-1)?.at ?? run.startedAt;
  return new Date(Math.max(last.getTime(), offer.updatedAt.getTime()));
}

function segment(offer: OfferFacts, steps: readonly Step[]): Run[] {
  const runs: Run[] = [];
  let open: Run | null = null;
  for (const row of steps) {
    if (row.step === 'plan_before_open') {
      if (open) runs.pop();
      open = null;
      continue;
    }
    if (RUN_STARTS.has(row.step) || (row.step === 'plan_resumed' && open === null)) {
      if (open) open.closed = true;
      open = {
        key: row.id,
        lane: row.step === 'authorized' ? 'one_shot' : 'plan',
        startedAt: row.at,
        rows: [row],
        end: null,
        closed: false,
      };
      runs.push(open);
      continue;
    }
    if (!open) continue;
    open.rows.push(row);
    if (open.lane === 'plan' && PLAN_ENDS.has(row.step)) {
      open.end = row;
      open = null;
    }
  }
  // Only a plan's claim stores a resume token: this is a one-shot claim that died before `authorized`.
  if (runs.length === 0 && offer.status === 'submitting' && offer.planResume === null) {
    runs.push({
      key: `offer:${offer.id}`,
      lane: 'one_shot',
      startedAt: offer.updatedAt,
      rows: [],
      end: null,
      closed: false,
    });
  }
  return runs;
}

function oneShotReport(run: Run): Step | null {
  return (
    run.rows.findLast((row) => row.step === 'report' && row.after.outcome !== NOT_THIS_RUN) ?? null
  );
}

/** When the run ended, or null while something may still be writing it. */
function endedAt(offer: OfferFacts, run: Run, now: Date): Date | null {
  if (run.end) return run.end.at;
  if (run.closed) return run.rows.at(-1)?.at ?? run.startedAt;
  const quiet = quietSince(offer, run);
  if (now.getTime() - quiet.getTime() < RUN_SETTLE_MS) return null;
  if (run.lane === 'plan' && offer.status === 'submitting') return null;
  return run.lane === 'one_shot' ? (oneShotReport(run)?.at ?? quiet) : quiet;
}

interface Ending {
  outcome: string;
  detail: string;
  confirmed: boolean;
  /** The parent was handed a live browser to finish in. */
  liveHandOff: boolean;
  told: boolean | null;
  costUsd: number | null;
}

function lastRow(run: Run, step: string): Step | null {
  return run.rows.findLast((row) => row.step === step) ?? null;
}

function parked(kind: unknown, run: Run): Ending | null {
  if (kind === 'needs_login') {
    return {
      outcome: 'needs_login',
      detail: 'no_provider_session',
      confirmed: false,
      liveHandOff: false,
      told: run.rows.some((row) => row.step === 'plan_login_ask'),
      costUsd: null,
    };
  }
  if (kind !== 'options_mismatch' && kind !== 'password_rejected') return null;
  return {
    outcome: kind === 'password_rejected' ? 'needs_login' : 'options_mismatch',
    detail: kind === 'password_rejected' ? 'password_rejected' : 'none',
    confirmed: false,
    liveHandOff: false,
    // The park's notice writes its row only once it went.
    told: run.rows.some((row) => row.step === `plan_${kind}`),
    costUsd: null,
  };
}

function died(offer: OfferFacts, run: Run): Ending {
  // A run a later claim replaced did not leave the offer where it stands now.
  const completed = !run.closed && offer.status === 'completed';
  return {
    outcome: completed ? 'completed' : 'sweep_died',
    detail: completed ? 'none' : 'sweep_died',
    confirmed: completed,
    liveHandOff: false,
    told: null,
    costUsd: null,
  };
}

function ending(offer: OfferFacts, run: Run): Ending {
  if (run.lane === 'plan') {
    const end = run.end?.after;
    if (end?.step === 'plan_parked') return parked(end.kind, run) ?? died(offer, run);
    if (!end) {
      return (
        (!run.closed && offer.status === 'planned'
          ? parked(offer.planAvailability?.kind, run)
          : null) ?? died(offer, run)
      );
    }
    const outcome = code(end.outcome, 'unclassified');
    const detail = code(end.detail, 'none');
    const confirmed = outcome === 'completed' && end.confirmed === true;
    return {
      outcome,
      detail,
      confirmed,
      liveHandOff:
        !confirmed && (end.holdExpiresAt != null || parentTakesOverLiveView(outcome, detail)),
      told: end.notice === 'sent',
      costUsd: usd(end.sessionCostUsd) ?? usd(end.costUsd),
    };
  }
  const browserUse = lastRow(run, 'browser_use')?.after;
  if (browserUse) {
    const outcome = code(browserUse.outcome, 'unclassified');
    const detail = code(browserUse.detail, 'none');
    const confirmed = outcome === 'completed' && browserUse.confirmed === true;
    return {
      outcome,
      detail,
      confirmed,
      liveHandOff:
        !confirmed &&
        browserUse.withheld === undefined &&
        (browserUse.holdExpiresAt != null || parentTakesOverLiveView(outcome, detail)),
      told: null,
      costUsd: usd(browserUse.sessionCostUsd) ?? usd(browserUse.costUsd),
    };
  }
  const report = oneShotReport(run)?.after;
  if (!report) return died(offer, run);
  const outcome = code(report.outcome, 'unclassified');
  return {
    outcome,
    detail: code(report.reason, 'none'),
    confirmed: outcome === 'completed' && lastRow(run, 'completed') !== null,
    liveHandOff: false,
    told: null,
    costUsd: null,
  };
}

const FAILED_OUTCOMES = new Set([
  'error',
  'not_open',
  'sweep_died',
  'browser_unavailable',
  'connector_failed',
  'url_refused',
]);

function resultOf(offer: OfferFacts, run: Run, end: Ending): SignupRunResult {
  if (end.confirmed) return 'confirmed';
  if (end.outcome === 'cancelled') return 'cancelled';
  if (end.outcome === 'waitlist') {
    return run.lane === 'plan' && offer.planAvailability?.kind === 'join_waitlist'
      ? 'waitlisted'
      : 'full';
  }
  if (end.outcome === 'sold_out' || end.outcome === 'session_full') return 'full';
  if (FAILED_OUTCOMES.has(end.outcome)) return 'failed';
  return 'handed_to_parent';
}

const FAILURE_BY_DETAIL: Readonly<Record<string, SignupFailureReason>> = {
  login_wall: 'sign_in',
  verification_code: 'sign_in',
  password_rejected: 'sign_in',
  no_provider_session: 'sign_in',
  captcha: 'captcha_handoff',
  timeout: 'timeout',
  timed_open: 'timeout',
  waiting_room: 'timeout',
  missed_open: 'timeout',
  open_window_passed: 'timeout',
  sweep_died: 'timeout',
  page_error: 'page_changed',
  unexpected_field: 'page_changed',
  session_not_found: 'page_changed',
  choice_unreadable: 'page_changed',
  unreadable_output: 'page_changed',
  cart_mismatch: 'page_changed',
  submit_boundary: 'page_changed',
  redirect: 'page_changed',
  payment: 'payment',
  payment_off: 'payment',
  payment_boundary: 'payment',
  payment_ceiling: 'payment',
  payment_denied: 'payment',
  payment_failed: 'payment',
  no_saved_card: 'payment',
  security_code: 'payment',
  spending_cap: 'payment',
  total_unread: 'payment',
  currency_unknown: 'payment',
  price_change: 'payment',
  price_unstated: 'payment',
  amount_changed: 'payment',
  charge_mismatch: 'payment',
  charge_unverified: 'payment',
  approval_timeout: 'payment',
  card_unavailable: 'payment',
  card_declined: 'payment',
  link_api_error: 'payment',
  review_placed_order: 'payment',
  prior_charge_unknown: 'payment',
};

const FAILURE_BY_OUTCOME: Readonly<Record<string, SignupFailureReason>> = {
  needs_login: 'sign_in',
  not_open: 'timeout',
  options_mismatch: 'page_changed',
  reached_checkout: 'payment',
  payment_not_approved: 'payment',
};

function failureOf(end: Ending): SignupFailureReason {
  return FAILURE_BY_DETAIL[end.detail] ?? FAILURE_BY_OUTCOME[end.outcome] ?? 'other';
}

function stageOf(run: Run, result: SignupRunResult, end: Ending): SignupStage {
  if (result === 'confirmed') return 'confirmed';
  const browserUse = lastRow(run, 'browser_use')?.after;
  const reached = [
    run.rows.length === 0 ? 'claimed' : 'started',
    ...run.rows.flatMap((row) => STAGE_OF_STEP[row.step] ?? []),
    ...(browserUse && typeof browserUse.cartTotalCents === 'number' ? ['checkout'] : []),
    ...(end.outcome === 'reached_checkout' || end.outcome === 'payment_not_approved'
      ? ['checkout']
      : []),
  ] as SignupStage[];
  return reached.reduce((best, stage) =>
    STAGES.indexOf(stage) > STAGES.indexOf(best) ? stage : best,
  );
}

function modeOf(offer: OfferFacts, run: Run): string {
  if (run.lane === 'plan') {
    const started = lastRow(run, 'plan_started')?.after;
    return code(started?.mode, planModeFor(offer.providerHost));
  }
  if (lastRow(run, 'browser_use')) return 'browser_use';
  if (lastRow(run, 'authorized')?.after.route === 'connector') return 'connector';
  // Browser Use and the sandbox browser both follow a `browser` route; a report tells them apart.
  return oneShotReport(run) ? 'sandbox' : 'unknown';
}

function paymentPathOf(run: Run, end: Ending, told: boolean): SignupPaymentPath {
  const payment = lastRow(run, 'plan_payment')?.after;
  if (payment && payment.outcome !== 'error') {
    return payment.amountChargedCents === 0 ? 'free' : 'saved_card';
  }
  const charged = lastRow(run, 'browser_use')?.after.amountChargedCents;
  if (typeof charged === 'number') return 'link';
  return end.liveHandOff && told ? 'takeover' : 'none';
}

function vendorOf(hint: string | null): SignupRunProperties['vendor'] {
  if (hint === 'activenet') return 'activenet';
  if (hint === 'perfectmind') return 'xplor_perfectmind';
  return 'other';
}

const MUNICIPAL_PREFIX = /^(cityof|townof|townshipof|municipalityof)/;

/**
 * The municipality a registration site is for, from the URL alone: a portal Hale knows, a
 * town's own domain, or on a shared platform the town's label in the host or the path.
 */
export function signupCity(registrationUrl: string, host: string): string {
  const portal = SPOT_PORTAL_HOSTS[host];
  if (portal) return portal.municipality;
  const towns = Object.entries(MUNICIPALITY_SOURCE_HOST);
  const own = towns.find(([, domain]) => host === domain || host.endsWith(`.${domain}`));
  if (own) return own[0];
  if (providerHint(host) === null) return 'other';
  for (const label of [...host.split('.'), firstPathLabel(registrationUrl)]) {
    const bare = label.replace(MUNICIPAL_PREFIX, '').replace(/[^a-z]/g, '');
    const town = towns.find(
      ([slug, domain]) => slug.replaceAll('_', '') === bare || domain.split('.')[0] === label,
    );
    if (town) return town[0];
  }
  return 'other';
}

function firstPathLabel(url: string): string {
  try {
    return (new URL(url).pathname.split('/')[1] ?? '').toLowerCase();
  } catch {
    return '';
  }
}

function openToSubmitSeconds(offer: OfferFacts, run: Run): number | null {
  if (run.lane !== 'plan' || offer.planAlreadyOpen === true) return null;
  const submitted = run.rows.find(
    (row) =>
      row.step === 'plan_payment' &&
      (row.after.confirmed === true || typeof row.after.amountChargedCents === 'number'),
  );
  const stated = lastRow(run, 'plan_started')?.after.opensAt;
  const opensAt = typeof stated === 'string' ? new Date(stated) : offer.planOpensAt;
  if (!submitted || !opensAt || Number.isNaN(opensAt.getTime())) return null;
  const seconds = Math.round((submitted.at.getTime() - opensAt.getTime()) / 1000);
  return seconds >= 0 ? seconds : null;
}

function safeHost(host: string): string {
  return HOSTNAME.test(host) && !/\d{7,}/.test(host) ? host : 'redacted';
}

function record(
  offer: OfferFacts,
  run: Run,
  ended: Date,
  finishedByParent: boolean,
): SignupRunRecord {
  const end = ending(offer, run);
  const settled = resultOf(offer, run, end);
  const result =
    settled === 'handed_to_parent' && finishedByParent ? 'finished_by_parent' : settled;
  const told =
    end.told ??
    (offer.lastAskedAt !== null &&
      offer.lastAskedAt.getTime() >= (oneShotReport(run)?.at ?? run.startedAt).getTime());
  const host = safeHost(offer.providerHost);
  const hint = providerHint(host);
  const failing =
    result === 'handed_to_parent' || result === 'finished_by_parent' || result === 'failed';
  const openToSubmit = openToSubmitSeconds(offer, run);
  return {
    key: run.key,
    familyId: offer.familyId,
    endedAt: ended,
    properties: {
      lane: run.lane,
      mode: modeOf(offer, run),
      provider_host: host,
      ...(hint ? { provider_hint: hint } : {}),
      vendor: vendorOf(hint),
      city: signupCity(offer.registrationUrl, host),
      outcome: end.outcome,
      stop_reason: end.detail,
      last_stage: stageOf(run, result, end),
      result,
      ...(failing ? { failure_reason: failureOf(end) } : {}),
      minutes: Math.round((ended.getTime() - run.startedAt.getTime()) / 6_000) / 10,
      ...(end.costUsd === null ? {} : { browser_cost_usd: end.costUsd }),
      payment_path: paymentPathOf(run, end, told),
      parent_told: told,
      ...(openToSubmit === null ? {} : { open_to_submit_seconds: openToSubmit }),
    },
  };
}

async function readRuns(database: Database, since: Date) {
  const offers = schema.authorizedSignupOffers;
  const audit = schema.auditLog;
  const step = sql`${audit.after}->>'step'`;
  const rows = await database
    .select({
      offer: {
        id: offers.id,
        familyId: offers.familyId,
        status: offers.status,
        registrationUrl: offers.registrationUrl,
        providerHost: offers.providerHost,
        planOpensAt: offers.planOpensAt,
        planAlreadyOpen: offers.planAlreadyOpen,
        planResume: offers.planResume,
        planAvailability: offers.planAvailability,
        lastAskedAt: offers.lastAskedAt,
        updatedAt: offers.updatedAt,
      },
      stepId: audit.id,
      after: audit.after,
      at: audit.occurredAt,
    })
    .from(offers)
    .leftJoin(
      audit,
      and(
        eq(audit.familyId, offers.familyId),
        // Every row of the offer, however long ago its run began: a run is keyed on its first
        // row, so that row is read whatever the window. A day of slack for the app's clock.
        sql`${audit.occurredAt} >= ${offers.createdAt} - interval '1 day'`,
        eq(audit.actionTaken, 'authorized_signup_step'),
        eq(audit.targetTable, 'authorized_signup_offers'),
        sql`${audit.targetId} = ${offers.id}::text`,
      ),
    )
    .where(and(ne(offers.status, 'pending'), gte(offers.updatedAt, since)))
    // Rows with one timestamp (a transaction's rows share `now()`) keep a run's order: its start,
    // its steps, its end.
    .orderBy(
      offers.id,
      audit.occurredAt,
      sql`case when ${step} in ('authorized', 'plan_started', 'plan_resumed') then 0 when ${step} in ('plan_finished', 'plan_parked', 'report') then 2 else 1 end`,
    );
  const byOffer = new Map<string, { offer: OfferFacts; steps: Step[] }>();
  for (const row of rows) {
    const entry = byOffer.get(row.offer.id) ?? { offer: row.offer, steps: [] };
    byOffer.set(row.offer.id, entry);
    const after = row.after;
    if (row.stepId === null || row.at === null || !after || typeof after !== 'object') continue;
    const fields = after as Record<string, unknown>;
    if (typeof fields.step !== 'string') continue;
    entry.steps.push({ id: row.stepId, step: fields.step, after: fields, at: row.at });
  }
  return [...byOffer.values()];
}

/** Booking emails each family received since `since`, as hosts and times. */
async function bookingsSince(database: Database, familyIds: readonly string[], since: Date) {
  if (familyIds.length === 0) return [];
  const bookings = schema.activityBookings;
  return database
    .select({
      familyId: bookings.familyId,
      providerHost: bookings.providerHost,
      createdAt: bookings.createdAt,
    })
    .from(bookings)
    .where(and(inArray(bookings.familyId, [...familyIds]), gte(bookings.createdAt, since)));
}

/** Every run that ended inside [since, until), oldest first. */
export async function loadSignupRuns(
  database: Database,
  input: { since: Date; until: Date; now: Date },
): Promise<SignupRunRecord[]> {
  const offers = await readRuns(database, input.since);
  const bookings = await bookingsSince(
    database,
    [...new Set(offers.map(({ offer }) => offer.familyId))],
    new Date(input.since.getTime() - DAY_MS),
  );
  const records: SignupRunRecord[] = [];
  for (const { offer, steps } of offers) {
    for (const run of segment(offer, steps)) {
      const ended = endedAt(offer, run, input.now);
      if (
        !ended ||
        ended.getTime() < input.since.getTime() ||
        ended.getTime() >= input.until.getTime()
      ) {
        continue;
      }
      const finishedByParent = bookings.some(
        (booking) =>
          booking.familyId === offer.familyId &&
          booking.createdAt.getTime() >= run.startedAt.getTime() &&
          sameProviderHost(booking.providerHost, offer.providerHost),
      );
      const built = record(offer, run, ended, finishedByParent);
      const waiting =
        built.properties.result === 'handed_to_parent' &&
        input.now.getTime() - ended.getTime() < PARENT_FINISH_WAIT_MS;
      if (!waiting) records.push(built);
    }
  }
  return records.sort((a, b) => a.endedAt.getTime() - b.endedAt.getTime());
}

/** A UUID derived from the run, so a record sent twice is one event to PostHog. */
export function signupRunEventUuid(key: string): string {
  const hex = createHmac('sha256', posthogIdSalt() ?? '')
    .update(`signup_run_finished:${key}`)
    .digest('hex');
  const variant = ((Number.parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export type SignupRunCapture = (record: SignupRunRecord) => Promise<CaptureOutcome>;

/** The production sender: the hashed family, the run's own uuid, the time it ended. */
export const captureSignupRun: SignupRunCapture = async (record) => {
  try {
    return await captureServerEvent(
      'signup_run_finished',
      hashFamilyId(record.familyId),
      { ...record.properties },
      { uuid: signupRunEventUuid(record.key), timestamp: record.endedAt },
    );
  } catch (err) {
    console.warn('analytics: signup run record failed to send', {
      err: err instanceof Error ? err.name : 'unknown',
    });
    return 'provider_error';
  }
};

export interface SignupRunSweep {
  skipped: 'flag_off' | 'not_configured' | null;
  ended: number;
  emitted: number;
  failed: number;
}

function claimStamp(now: Date): number {
  return Math.floor(now.getTime() / 1000);
}

function claimOf(key: string) {
  return and(
    eq(schema.rateLimits.route, SIGNUP_RUN_FINISHED_ROUTE),
    eq(schema.rateLimits.identifier, key),
    eq(schema.rateLimits.windowStart, CLAIM_EPOCH),
  );
}

/**
 * Takes the run's claim: count 1 is a record PostHog accepted, a unix second is one in flight. A
 * claim in flight for two minutes was a process that died, and is taken over: the event carries
 * the run's own uuid and end time, so a send that did land before it died is the same event.
 */
async function claimRun(database: Database, key: string, stamp: number, now: Date) {
  const inserted = await database
    .insert(schema.rateLimits)
    .values({
      identifier: key,
      route: SIGNUP_RUN_FINISHED_ROUTE,
      windowStart: CLAIM_EPOCH,
      count: stamp,
    })
    .onConflictDoNothing({
      target: [
        schema.rateLimits.identifier,
        schema.rateLimits.route,
        schema.rateLimits.windowStart,
      ],
    })
    .returning({ id: schema.rateLimits.id });
  if (inserted.length > 0) return true;
  const staleBefore = claimStamp(new Date(now.getTime() - STALE_CLAIM_MS));
  const taken = await database
    .update(schema.rateLimits)
    .set({ count: stamp })
    .where(
      and(
        claimOf(key),
        gt(schema.rateLimits.count, POSTED_COUNT),
        lt(schema.rateLimits.count, staleBefore),
      ),
    )
    .returning({ id: schema.rateLimits.id });
  return taken.length > 0;
}

/**
 * One `signup_run_finished` per ended run. A send PostHog did not take releases its claim, and
 * the next sweep sends it again; this sweep stops there, since the next send would meet the same
 * outage. With no PostHog key nothing is claimed, and the runs wait for one.
 */
export async function recordSignupRuns(
  database: Database,
  input: { now: Date },
  deps: { capture: SignupRunCapture },
): Promise<SignupRunSweep> {
  if (!signupRunRecordEnabled()) return { skipped: 'flag_off', ended: 0, emitted: 0, failed: 0 };
  const records = await loadSignupRuns(database, {
    since: new Date(input.now.getTime() - RUN_RECORD_LOOKBACK_MS),
    until: input.now,
    now: input.now,
  });
  const result: SignupRunSweep = { skipped: null, ended: records.length, emitted: 0, failed: 0 };
  if (records.length === 0) return result;
  const claims = await database
    .select({ identifier: schema.rateLimits.identifier, count: schema.rateLimits.count })
    .from(schema.rateLimits)
    .where(
      and(
        eq(schema.rateLimits.route, SIGNUP_RUN_FINISHED_ROUTE),
        eq(schema.rateLimits.windowStart, CLAIM_EPOCH),
        inArray(
          schema.rateLimits.identifier,
          records.map((row) => row.key),
        ),
      ),
    );
  const recorded = new Set(
    claims.filter((claim) => claim.count === POSTED_COUNT).map((claim) => claim.identifier),
  );
  const stamp = claimStamp(input.now);
  for (const run of records.filter((row) => !recorded.has(row.key)).slice(0, RUN_RECORD_MAX)) {
    if (!(await claimRun(database, run.key, stamp, input.now))) continue;
    const outcome = await deps.capture(run);
    const ours = and(claimOf(run.key), eq(schema.rateLimits.count, stamp));
    if (outcome === 'sent') {
      await database.update(schema.rateLimits).set({ count: POSTED_COUNT }).where(ours);
      result.emitted += 1;
      continue;
    }
    await database.delete(schema.rateLimits).where(ours);
    if (outcome === 'not_configured') return { ...result, skipped: 'not_configured' };
    result.failed += 1;
    break;
  }
  return result;
}

/** The last whole week, Monday 00:00 UTC to Monday 00:00 UTC. */
export function signupWeek(now: Date): { start: Date; end: Date } {
  const sinceMonday = (now.getUTCDay() + 6) % 7;
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - sinceMonday);
  return { start: new Date(end - 7 * DAY_MS), end: new Date(end) };
}

function rate(confirmed: number, attempts: number): string {
  const percent = attempts === 0 ? 0 : Math.round((confirmed / attempts) * 100);
  return `${confirmed}/${attempts} (${percent}%)`;
}

function byGroup(
  attempts: readonly SignupRunRecord[],
  group: (row: SignupRunRecord) => string,
): string {
  const counts = new Map<string, { attempts: number; confirmed: number }>();
  for (const row of attempts) {
    const key = group(row);
    const entry = counts.get(key) ?? { attempts: 0, confirmed: 0 };
    entry.attempts += 1;
    if (row.properties.result === 'confirmed') entry.confirmed += 1;
    counts.set(key, entry);
  }
  return [...counts.entries()]
    .sort(([a, x], [b, y]) => y.attempts - x.attempts || a.localeCompare(b))
    .map(([key, entry]) => `${key} ${rate(entry.confirmed, entry.attempts)}`)
    .join(' | ');
}

/** The #ops lines for one week: attempts to confirmed, then by platform, city, vendor and mode. */
export function composeSignupWeek(
  week: { start: Date },
  records: readonly SignupRunRecord[],
): string {
  const head = `Signups (week from ${week.start.toISOString().slice(0, 10)} UTC):`;
  const attempts = records.filter((row) => row.properties.result !== 'cancelled');
  if (records.length === 0) return `${head} no runs`;
  const count = (result: SignupRunResult) =>
    records.filter((row) => row.properties.result === result).length;
  return [
    `${head} ${attempts.length} attempts | ${rate(count('confirmed'), attempts.length)} confirmed | finished by parent ${count('finished_by_parent')} | cancelled ${count('cancelled')}`,
    `By platform: ${byGroup(attempts, (row) => row.properties.provider_hint ?? 'none') || 'none'}`,
    `By city: ${byGroup(attempts, (row) => row.properties.city) || 'none'}`,
    `By vendor: ${byGroup(attempts, (row) => row.properties.vendor) || 'none'}`,
    `By mode: ${byGroup(attempts, (row) => row.properties.mode) || 'none'}`,
  ].join('\n');
}

/** Posts the last week's line once (`postOnce`): the first daily run after the week ended. */
export async function postSignupWeek(
  database: Database,
  deps: { post: (text: string) => Promise<OpsPageOutcome>; now: Date },
): Promise<OpsDailyOutcome | 'flag_off'> {
  if (!signupRunRecordEnabled()) return 'flag_off';
  const week = signupWeek(deps.now);
  const records = await loadSignupRuns(database, {
    since: week.start,
    until: week.end,
    now: deps.now,
  });
  return postOnce(
    database,
    { route: SIGNUP_WEEK_ROUTE, identifier: week.start.toISOString().slice(0, 10) },
    composeSignupWeek(week, records),
    deps,
  );
}
