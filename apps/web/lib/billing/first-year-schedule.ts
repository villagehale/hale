import { firstYearRenewal } from './prices.js';

/**
 * Sale prices are first-year prices (Barton, 2026-12-01 2:53 PM ET).
 *
 * Stripe Checkout cannot open a subscription with a schedule, so the checkout
 * buys the promo (or Black Friday) yearly price and this module attaches a
 * subscription schedule afterwards:
 *
 *   phase 1  the sale price, from the subscription's start to the end of its
 *            first paid year (the current period end)
 *   phase 2  that tier's regular annual price, for one year
 *   then     the schedule releases, and the subscription keeps renewing on the
 *            regular price like any other subscription
 *
 * Idempotent and resumable. A subscription whose schedule already carries
 * `metadata[first_year]` is left alone. A subscription with a bare schedule
 * (created by an earlier run whose phase update failed) gets the phases now.
 * Any subscription that is not on a sale price is skipped without a write.
 *
 * Never throws into the webhook: a failure is logged and paged, and the next
 * subscription event for the same subscription tries again.
 */

export const FIRST_YEAR_SCHEDULE_TAG = 'holiday-2026';

const LIVE_STATUSES = new Set(['active', 'trialing', 'past_due']);

export interface FirstYearSubscription {
  readonly id: string;
  readonly status: string | null;
  readonly scheduleId: string | null;
  readonly itemCount: number;
  readonly priceId: string | null;
  readonly quantity: number;
  readonly periodStart: number | null;
  readonly periodEnd: number | null;
}

export type FirstYearPlan =
  | {
      readonly action: 'skip';
      readonly reason: 'not_sale_price' | 'not_live' | 'multiple_items' | 'no_period';
    }
  | {
      readonly action: 'missing_regular_price';
      readonly salePriceId: string;
      readonly envVar: string;
    }
  | {
      readonly action: 'schedule';
      readonly salePriceId: string;
      readonly regularPriceId: string;
      readonly quantity: number;
      readonly firstYearEnds: number;
    };

/** Reads the fields this module needs from a Stripe subscription object. */
export function readFirstYearSubscription(value: unknown): FirstYearSubscription | null {
  if (!isRecord(value) || readString(value.object) !== 'subscription') return null;
  const id = readString(value.id);
  if (!id) return null;
  const items = isRecord(value.items) && Array.isArray(value.items.data) ? value.items.data : [];
  const first = isRecord(items[0]) ? items[0] : null;
  const price = first && isRecord(first.price) ? readString(first.price.id) : null;
  const quantity = first && typeof first.quantity === 'number' ? first.quantity : 1;
  // API 2025-03-31 and later keep the period on the item. Older shapes keep it on
  // the subscription.
  const periodStart =
    readNumber(first?.current_period_start) ?? readNumber(value.current_period_start);
  const periodEnd = readNumber(first?.current_period_end) ?? readNumber(value.current_period_end);
  return {
    id,
    status: readString(value.status),
    scheduleId: readId(value.schedule),
    itemCount: items.length,
    priceId: price,
    quantity,
    periodStart,
    periodEnd,
  };
}

/** Pure decision: does this subscription need a first-year schedule, and with what. */
export function planFirstYearSchedule(
  subscription: FirstYearSubscription,
  env: Record<string, string | undefined> = process.env,
): FirstYearPlan {
  if (!subscription.priceId) return { action: 'skip', reason: 'not_sale_price' };
  const renewal = firstYearRenewal(subscription.priceId, env);
  if (renewal.kind === 'unchanged') return { action: 'skip', reason: 'not_sale_price' };
  if (!subscription.status || !LIVE_STATUSES.has(subscription.status)) {
    return { action: 'skip', reason: 'not_live' };
  }
  if (subscription.itemCount !== 1) return { action: 'skip', reason: 'multiple_items' };
  if (subscription.periodEnd === null) return { action: 'skip', reason: 'no_period' };
  if (renewal.kind === 'missing_regular_price') {
    return {
      action: 'missing_regular_price',
      salePriceId: subscription.priceId,
      envVar: renewal.envVar,
    };
  }
  return {
    action: 'schedule',
    salePriceId: subscription.priceId,
    regularPriceId: renewal.priceId,
    quantity: subscription.quantity,
    firstYearEnds: subscription.periodEnd,
  };
}

/**
 * The form body that sets the two phases on a schedule. `phaseStart` is the
 * schedule's own first phase start (Stripe refuses a changed start on a phase
 * that has begun).
 */
export function firstYearPhasesForm(input: {
  phaseStart: number;
  salePriceId: string;
  regularPriceId: string;
  quantity: number;
  firstYearEnds: number;
}): URLSearchParams {
  const quantity = String(input.quantity);
  return new URLSearchParams({
    end_behavior: 'release',
    'metadata[first_year]': FIRST_YEAR_SCHEDULE_TAG,
    'metadata[sale_price]': input.salePriceId,
    'metadata[regular_price]': input.regularPriceId,
    'phases[0][items][0][price]': input.salePriceId,
    'phases[0][items][0][quantity]': quantity,
    'phases[0][start_date]': String(input.phaseStart),
    'phases[0][end_date]': String(input.firstYearEnds),
    'phases[0][proration_behavior]': 'none',
    'phases[1][items][0][price]': input.regularPriceId,
    'phases[1][items][0][quantity]': quantity,
    'phases[1][duration][interval]': 'year',
    'phases[1][duration][interval_count]': '1',
    'phases[1][proration_behavior]': 'none',
  });
}

export type FirstYearOutcome =
  | { status: 'skipped'; reason: string }
  | { status: 'already_scheduled'; scheduleId: string }
  | { status: 'scheduled'; scheduleId: string; regularPriceId: string }
  | { status: 'missing_regular_price'; envVar: string }
  | { status: 'failed'; reason: string };

export interface FirstYearDeps {
  readonly secret: string;
  readonly env?: Record<string, string | undefined>;
  readonly fetchImpl?: typeof fetch;
}

/** Reads the subscription from Stripe and attaches the first-year schedule when it needs one. */
export async function ensureFirstYearSchedule(
  subscriptionId: string,
  deps: FirstYearDeps,
): Promise<FirstYearOutcome> {
  const env = deps.env ?? process.env;
  const call = stripeCaller(deps.secret, deps.fetchImpl ?? fetch);
  const subscription = readFirstYearSubscription(
    await call('GET', `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`),
  );
  if (!subscription) return { status: 'failed', reason: 'subscription_unreadable' };
  const plan = planFirstYearSchedule(subscription, env);
  if (plan.action === 'skip') return { status: 'skipped', reason: plan.reason };
  if (plan.action === 'missing_regular_price') {
    return { status: 'missing_regular_price', envVar: plan.envVar };
  }

  let schedule: Record<string, unknown>;
  if (subscription.scheduleId) {
    schedule = await call(
      'GET',
      `/v1/subscription_schedules/${encodeURIComponent(subscription.scheduleId)}`,
    );
    const metadata = isRecord(schedule.metadata) ? schedule.metadata : {};
    if (readString(metadata.first_year)) {
      return { status: 'already_scheduled', scheduleId: subscription.scheduleId };
    }
  } else {
    schedule = await call(
      'POST',
      '/v1/subscription_schedules',
      new URLSearchParams({ from_subscription: subscription.id }),
      `first-year-from-${subscription.id}`,
    );
  }
  const scheduleId = readString(schedule.id);
  const phases = Array.isArray(schedule.phases) ? schedule.phases : [];
  const phaseStart = isRecord(phases[0]) ? readNumber(phases[0].start_date) : null;
  if (!scheduleId || phaseStart === null)
    return { status: 'failed', reason: 'schedule_unreadable' };

  await call(
    'POST',
    `/v1/subscription_schedules/${encodeURIComponent(scheduleId)}`,
    firstYearPhasesForm({
      phaseStart,
      salePriceId: plan.salePriceId,
      regularPriceId: plan.regularPriceId,
      quantity: plan.quantity,
      firstYearEnds: plan.firstYearEnds,
    }),
    `first-year-phases-${scheduleId}`,
  );
  return { status: 'scheduled', scheduleId, regularPriceId: plan.regularPriceId };
}

/**
 * The subscription a webhook event is about, when it might need a first-year
 * schedule. Only customer.subscription.created / .updated: every Checkout
 * subscription sends .created, and .updated is the retry for one that failed.
 * Cheap: an event on a non-sale price returns null without a Stripe call.
 */
export function firstYearSubscriptionIdFromEvent(
  payload: unknown,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (!isRecord(payload)) return null;
  const type = readString(payload.type);
  const object = isRecord(payload.data) ? payload.data.object : null;
  if (!isRecord(object)) return null;
  if (type === 'customer.subscription.created' || type === 'customer.subscription.updated') {
    const subscription = readFirstYearSubscription(object);
    if (!subscription?.priceId) return null;
    if (firstYearRenewal(subscription.priceId, env).kind === 'unchanged') return null;
    if (subscription.scheduleId) {
      const schedule = object.schedule;
      // An expanded schedule that already carries the tag needs nothing.
      if (isRecord(schedule) && isRecord(schedule.metadata) && schedule.metadata.first_year) {
        return null;
      }
    }
    return subscription.id;
  }
  return null;
}

export type FirstYearPageReason = 'missing_regular_price' | 'stripe_failed';

/**
 * Webhook entry. Never throws: the billing grant must not depend on Stripe
 * accepting the schedule. A failure or a missing regular price is logged with
 * the subscription id and paged through `page` (the route passes pageOps).
 */
export async function ensureFirstYearScheduleForEvent(
  payload: unknown,
  deps: {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    page?: (reason: FirstYearPageReason) => Promise<unknown>;
    retryDelayMs?: number;
  } = {},
): Promise<FirstYearOutcome | null> {
  const env = deps.env ?? process.env;
  const subscriptionId = firstYearSubscriptionIdFromEvent(payload, env);
  if (!subscriptionId) return null;
  const secret = env.STRIPE_SECRET_KEY?.trim();
  if (!secret) return { status: 'skipped', reason: 'stripe_not_configured' };
  const attempt = async (): Promise<FirstYearOutcome> => {
    try {
      return await ensureFirstYearSchedule(subscriptionId, {
        secret,
        env,
        fetchImpl: deps.fetchImpl,
      });
    } catch (err) {
      return { status: 'failed', reason: err instanceof Error ? err.message : 'unknown' };
    }
  };
  let outcome = await attempt();
  if (outcome.status === 'failed') {
    // .created and .updated can land together. The second one re-reads and finds
    // the schedule the first one made.
    await new Promise((resolve) => setTimeout(resolve, deps.retryDelayMs ?? 1500));
    outcome = await attempt();
  }
  if (outcome.status === 'failed' || outcome.status === 'missing_regular_price') {
    console.error('stripe billing: first-year schedule not set', { subscriptionId, outcome });
    try {
      await deps.page?.(outcome.status === 'failed' ? 'stripe_failed' : 'missing_regular_price');
    } catch {
      // The log line above is the record.
    }
  } else if (outcome.status === 'scheduled') {
    console.info('stripe billing: first-year schedule set', {
      subscriptionId,
      scheduleId: outcome.scheduleId,
      regularPriceId: outcome.regularPriceId,
    });
  }
  return outcome;
}

type StripeCall = (
  method: 'GET' | 'POST',
  path: string,
  body?: URLSearchParams,
  idempotencyKey?: string,
) => Promise<Record<string, unknown>>;

function stripeCaller(secret: string, fetchImpl: typeof fetch): StripeCall {
  return async (method, path, body, idempotencyKey) => {
    const headers: Record<string, string> = { authorization: `Bearer ${secret}` };
    if (body) headers['content-type'] = 'application/x-www-form-urlencoded';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const res = await fetchImpl(`https://api.stripe.com${path}`, {
      method,
      headers,
      body: body?.toString(),
    });
    if (!res.ok) {
      let code = '';
      try {
        const json = (await res.json()) as { error?: { code?: unknown } };
        code = typeof json.error?.code === 'string' ? ` ${json.error.code}` : '';
      } catch {
        // No body to read.
      }
      throw new Error(`stripe ${method} ${path.split('?')[0]} failed: ${res.status}${code}`);
    }
    const json = (await res.json()) as unknown;
    if (!isRecord(json)) throw new Error('stripe returned a non-object');
    return json;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readId(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  if (isRecord(value)) return readString(value.id);
  return null;
}
