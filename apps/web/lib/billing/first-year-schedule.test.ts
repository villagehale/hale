import { describe, expect, it, vi } from 'vitest';
import {
  FIRST_YEAR_SCHEDULE_TAG,
  ensureFirstYearSchedule,
  ensureFirstYearScheduleForEvent,
  firstYearPhasesForm,
  firstYearSubscriptionIdFromEvent,
  planFirstYearSchedule,
  readFirstYearSubscription,
} from './first-year-schedule.js';

const ENV = {
  STRIPE_SECRET_KEY: 'sk_test_fake',
  STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: 'price_promo_plus_cad',
  STRIPE_PRICE_PROMO_MAX_ANNUAL_USD: 'price_promo_max_usd',
  STRIPE_PRICE_BF_PLUS_ANNUAL_USD: 'price_bf_plus_usd',
  STRIPE_PRICE_PLUS_ANNUAL: 'price_plus_list_cad',
  STRIPE_PRICE_PLUS_ANNUAL_USD: 'price_plus_list_usd',
  STRIPE_PRICE_MAX_ANNUAL_USD: 'price_max_list_usd',
};

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('missing');
  return value;
}

const START = 1_796_155_103;
const END = 1_827_691_103;

function subscription(overrides: Record<string, unknown> = {}, price = 'price_promo_plus_cad') {
  return {
    id: 'sub_1',
    object: 'subscription',
    status: 'active',
    schedule: null,
    items: {
      data: [
        {
          price: { id: price },
          quantity: 1,
          current_period_start: START,
          current_period_end: END,
        },
      ],
    },
    ...overrides,
  };
}

/** A tiny Stripe: one subscription, schedules created from it, phase updates recorded. */
function fakeStripe(sub: Record<string, unknown>) {
  const schedules = new Map<string, Record<string, unknown>>();
  const calls: Array<{ method: string; path: string; body: URLSearchParams; key: string | null }> =
    [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const method = init?.method ?? 'GET';
    const body = new URLSearchParams(String(init?.body ?? ''));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ method, path, body, key: headers['Idempotency-Key'] ?? null });
    if (method === 'GET' && path === `/v1/subscriptions/${sub.id}`) return Response.json(sub);
    if (method === 'POST' && path === '/v1/subscription_schedules') {
      const id = 'sub_sched_1';
      const schedule = {
        id,
        metadata: {},
        phases: [{ start_date: START, end_date: END }],
      };
      schedules.set(id, schedule);
      sub.schedule = id;
      return Response.json(schedule);
    }
    const scheduleId = path.match(/^\/v1\/subscription_schedules\/([^/]+)$/)?.[1];
    if (scheduleId) {
      const schedule = schedules.get(scheduleId);
      if (!schedule) return Response.json({ error: { code: 'resource_missing' } }, { status: 404 });
      if (method === 'POST') {
        schedule.metadata = { first_year: body.get('metadata[first_year]') };
      }
      return Response.json(schedule);
    }
    return Response.json({ error: { code: 'unexpected' } }, { status: 400 });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls, schedules };
}

describe('planFirstYearSchedule', () => {
  it('schedules a promo Plus CAD subscription onto the regular Plus CAD price', () => {
    const sub = must(readFirstYearSubscription(subscription()));
    expect(planFirstYearSchedule(sub, ENV)).toEqual({
      action: 'schedule',
      salePriceId: 'price_promo_plus_cad',
      regularPriceId: 'price_plus_list_cad',
      quantity: 1,
      firstYearEnds: END,
    });
  });

  it('schedules Max USD and a Black Friday price the same way', () => {
    const max = must(readFirstYearSubscription(subscription({}, 'price_promo_max_usd')));
    expect(planFirstYearSchedule(max, ENV)).toMatchObject({ regularPriceId: 'price_max_list_usd' });
    const bf = must(readFirstYearSubscription(subscription({}, 'price_bf_plus_usd')));
    expect(planFirstYearSchedule(bf, ENV)).toMatchObject({ regularPriceId: 'price_plus_list_usd' });
  });

  it('leaves a regular-price subscription alone', () => {
    const sub = must(readFirstYearSubscription(subscription({}, 'price_plus_list_cad')));
    expect(planFirstYearSchedule(sub, ENV)).toEqual({ action: 'skip', reason: 'not_sale_price' });
  });

  it('skips a canceled or incomplete subscription', () => {
    for (const status of ['canceled', 'incomplete', 'incomplete_expired']) {
      const sub = must(readFirstYearSubscription(subscription({ status })));
      expect(planFirstYearSchedule(sub, ENV)).toEqual({ action: 'skip', reason: 'not_live' });
    }
  });

  it('names the missing regular price env var', () => {
    const { STRIPE_PRICE_PLUS_ANNUAL: _gone, ...env } = ENV;
    const sub = must(readFirstYearSubscription(subscription()));
    expect(planFirstYearSchedule(sub, env)).toEqual({
      action: 'missing_regular_price',
      salePriceId: 'price_promo_plus_cad',
      envVar: 'STRIPE_PRICE_PLUS_ANNUAL',
    });
  });

  it('reads the period from the subscription on an older API shape', () => {
    const old = subscription({ current_period_start: 1, current_period_end: 2 });
    (old.items.data[0] as Record<string, unknown>).current_period_end = undefined;
    (old.items.data[0] as Record<string, unknown>).current_period_start = undefined;
    expect(readFirstYearSubscription(old)).toMatchObject({ periodStart: 1, periodEnd: 2 });
  });
});

describe('firstYearPhasesForm', () => {
  it('is the sale price for year one, the regular price for one year, then release', () => {
    const form = firstYearPhasesForm({
      phaseStart: START,
      salePriceId: 'price_promo_plus_cad',
      regularPriceId: 'price_plus_list_cad',
      quantity: 1,
      firstYearEnds: END,
    });
    expect(Object.fromEntries(form)).toEqual({
      end_behavior: 'release',
      'metadata[first_year]': FIRST_YEAR_SCHEDULE_TAG,
      'metadata[sale_price]': 'price_promo_plus_cad',
      'metadata[regular_price]': 'price_plus_list_cad',
      'phases[0][items][0][price]': 'price_promo_plus_cad',
      'phases[0][items][0][quantity]': '1',
      'phases[0][start_date]': String(START),
      'phases[0][end_date]': String(END),
      'phases[0][proration_behavior]': 'none',
      'phases[1][items][0][price]': 'price_plus_list_cad',
      'phases[1][items][0][quantity]': '1',
      'phases[1][duration][interval]': 'year',
      'phases[1][duration][interval_count]': '1',
      'phases[1][proration_behavior]': 'none',
    });
  });
});

describe('ensureFirstYearSchedule', () => {
  it('creates the schedule from the subscription and sets both phases', async () => {
    const stripe = fakeStripe(subscription());
    const outcome = await ensureFirstYearSchedule('sub_1', {
      secret: 'sk_test_fake',
      env: ENV,
      fetchImpl: stripe.fetchImpl,
    });
    expect(outcome).toEqual({
      status: 'scheduled',
      scheduleId: 'sub_sched_1',
      regularPriceId: 'price_plus_list_cad',
    });
    const writes = stripe.calls.filter((call) => call.method === 'POST');
    expect(writes.map((call) => call.path)).toEqual([
      '/v1/subscription_schedules',
      '/v1/subscription_schedules/sub_sched_1',
    ]);
    expect(writes[0]?.body.get('from_subscription')).toBe('sub_1');
    expect(writes[0]?.key).toBe('first-year-from-sub_1');
    expect(writes[1]?.body.get('phases[1][items][0][price]')).toBe('price_plus_list_cad');
    expect(writes[1]?.body.get('phases[0][end_date]')).toBe(String(END));
  });

  it('is idempotent: a second run reads the tagged schedule and writes nothing', async () => {
    const stripe = fakeStripe(subscription());
    const deps = { secret: 'sk_test_fake', env: ENV, fetchImpl: stripe.fetchImpl };
    await ensureFirstYearSchedule('sub_1', deps);
    const before = stripe.calls.filter((call) => call.method === 'POST').length;
    expect(await ensureFirstYearSchedule('sub_1', deps)).toEqual({
      status: 'already_scheduled',
      scheduleId: 'sub_sched_1',
    });
    expect(stripe.calls.filter((call) => call.method === 'POST').length).toBe(before);
  });

  it('finishes a bare schedule left by an earlier run', async () => {
    const stripe = fakeStripe(subscription());
    stripe.schedules.set('sub_sched_1', {
      id: 'sub_sched_1',
      metadata: {},
      phases: [{ start_date: START, end_date: END }],
    });
    const sub = subscription({ schedule: 'sub_sched_1' });
    const again = fakeStripe(sub);
    again.schedules.set('sub_sched_1', must(stripe.schedules.get('sub_sched_1')));
    const outcome = await ensureFirstYearSchedule('sub_1', {
      secret: 'sk_test_fake',
      env: ENV,
      fetchImpl: again.fetchImpl,
    });
    expect(outcome).toMatchObject({ status: 'scheduled', scheduleId: 'sub_sched_1' });
    expect(again.calls.filter((call) => call.method === 'POST').map((call) => call.path)).toEqual([
      '/v1/subscription_schedules/sub_sched_1',
    ]);
  });

  it('writes nothing for a regular-price subscription', async () => {
    const stripe = fakeStripe(subscription({}, 'price_plus_list_usd'));
    expect(
      await ensureFirstYearSchedule('sub_1', {
        secret: 'sk_test_fake',
        env: ENV,
        fetchImpl: stripe.fetchImpl,
      }),
    ).toEqual({ status: 'skipped', reason: 'not_sale_price' });
    expect(stripe.calls.every((call) => call.method === 'GET')).toBe(true);
  });
});

describe('ensureFirstYearScheduleForEvent', () => {
  const created = (sub: Record<string, unknown>) => ({
    id: 'evt_1',
    type: 'customer.subscription.created',
    data: { object: sub },
  });

  it('only looks at subscription events on a sale price', () => {
    expect(firstYearSubscriptionIdFromEvent(created(subscription()), ENV)).toBe('sub_1');
    expect(
      firstYearSubscriptionIdFromEvent(
        { ...created(subscription()), type: 'customer.subscription.updated' },
        ENV,
      ),
    ).toBe('sub_1');
    expect(
      firstYearSubscriptionIdFromEvent(created(subscription({}, 'price_plus_list_cad')), ENV),
    ).toBeNull();
    expect(
      firstYearSubscriptionIdFromEvent(
        { type: 'checkout.session.completed', data: { object: { subscription: 'sub_1' } } },
        ENV,
      ),
    ).toBeNull();
    expect(firstYearSubscriptionIdFromEvent({ type: 'invoice.paid' }, ENV)).toBeNull();
  });

  it('makes no Stripe call for an event it does not need', async () => {
    const fetchImpl = vi.fn();
    expect(
      await ensureFirstYearScheduleForEvent(created(subscription({}, 'price_plus_list_cad')), {
        env: ENV,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('schedules from the created event', async () => {
    const stripe = fakeStripe(subscription());
    const page = vi.fn();
    expect(
      await ensureFirstYearScheduleForEvent(created(subscription()), {
        env: ENV,
        fetchImpl: stripe.fetchImpl,
        page,
      }),
    ).toMatchObject({ status: 'scheduled' });
    expect(page).not.toHaveBeenCalled();
  });

  it('pages #ops and does not throw when the regular price is missing', async () => {
    const { STRIPE_PRICE_PLUS_ANNUAL: _gone, ...env } = ENV;
    const stripe = fakeStripe(subscription());
    const page = vi.fn(async () => 'sent');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(
      await ensureFirstYearScheduleForEvent(created(subscription()), {
        env,
        fetchImpl: stripe.fetchImpl,
        page,
      }),
    ).toEqual({ status: 'missing_regular_price', envVar: 'STRIPE_PRICE_PLUS_ANNUAL' });
    expect(page).toHaveBeenCalledTimes(1);
    expect(page).toHaveBeenCalledWith('missing_regular_price');
    expect(stripe.calls.every((call) => call.method === 'GET')).toBe(true);
    error.mockRestore();
  });

  it('retries once, then pages, when Stripe refuses', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ error: { code: 'x' } }, { status: 500 }));
    const page = vi.fn(async () => 'sent');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const outcome = await ensureFirstYearScheduleForEvent(created(subscription()), {
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      page,
      retryDelayMs: 0,
    });
    expect(outcome).toMatchObject({ status: 'failed' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(page).toHaveBeenCalledWith('stripe_failed');
    error.mockRestore();
  });

  it('does nothing without a Stripe key', async () => {
    const { STRIPE_SECRET_KEY: _key, ...env } = ENV;
    expect(await ensureFirstYearScheduleForEvent(created(subscription()), { env })).toEqual({
      status: 'skipped',
      reason: 'stripe_not_configured',
    });
  });
});
