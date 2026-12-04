import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SignupTermsApproved } from '../terms/types';
import type { SignupIdentity } from '../types';
import { runBrowserUsePlanForMode } from './assisted-engine';
import { browserUseApi } from './client';
import { type BrowserUseEngineDeps, runBrowserUseSignup } from './engine';
import { PAGE_WITNESS_DEADLINE_MS } from './page-witness';
import {
  type BrowserUsePlanInput,
  type PlanBinding,
  type PlanConfirmedFacts,
  type PlanEngineStep,
  type PlanResumeToken,
  runBrowserUsePlanSignup,
} from './plan-engine';

// Fake Browser Use responses only. No request leaves the process.
const NOW = new Date('2026-12-01T11:55:00.000Z');
const URL_ = 'https://register.example-rec.test/Clients/BookMe4LandingPages/CoursesLandingPage';
const LIVE = 'https://live.browser-use.com/s/fixture-live-view-token';
const IDENTITY: SignupIdentity = {
  childFirstName: 'Ada',
  childLastName: 'Lovelace',
  childDob: '2022-04-01',
  parentFirstName: 'Grace',
  parentEmail: 'grace@example.test',
  postalCode: 'A1A1A1',
  teenager: false,
};

const CART_READ = {
  provider_course_id: '283993',
  session_label: 'Get Ready Public Speaking',
  session_date: '2026-12-05',
  session_time: '09:30',
  participant_first_name: 'Ada',
  line_count: 1,
  quantity: 1,
};

const CHECKOUT = {
  outcome: 'reached_checkout',
  detail: 'none',
  choice_index: 0,
  checkout_url: 'https://register.example-rec.test/Checkout',
  cart_total_cents: 8488,
  cart_currency: 'cad',
  hold_minutes: 5,
  saved_card_on_file: true,
  security_code_required: false,
  payment_details_entered: false,
  cart_read: CART_READ,
};

const REVIEW = {
  outcome: 'ready_to_place',
  detail: 'none',
  total_cents: 8488,
  currency: 'cad',
  tax_cents: 0,
  fees_cents: 0,
  saved_card_selected: true,
  order_placed: false,
  cart_read: CART_READ,
};

const PAID = {
  outcome: 'paid',
  detail: 'none',
  confirmation_number: 'R-55120',
  amount_charged_cents: 8488,
};

const FREE_CHECKOUT = {
  ...CHECKOUT,
  cart_total_cents: 0,
  cart_currency: null,
  saved_card_on_file: false,
};

const FREE_REVIEW = {
  ...REVIEW,
  total_cents: 0,
  currency: null,
  saved_card_selected: false,
};

const FREE_PLACED = {
  outcome: 'paid',
  detail: 'none',
  confirmation_number: 'R-777',
  amount_charged_cents: null,
};

const approved = (over: Partial<SignupTermsApproved> = {}): SignupTermsApproved => ({
  v: 1,
  sessions: [
    {
      sessionId: 's-1',
      program: { courseIds: ['283993'], name: 'Get Ready Public Speaking' },
      startsAt: '2026-12-05T09:30:00',
      sharesDate: false,
      amount: { kind: 'exact', cents: [8488], currency: 'cad', plusTax: null },
    },
  ],
  quantity: 1,
  maxCents: 8488,
  countsAgainstSeason: false,
  seasonKey: null,
  hold: null,
  ...over,
});

const FREE_APPROVED = approved({
  maxCents: 0,
  sessions: [
    {
      sessionId: 's-1',
      program: { courseIds: ['283993'], name: 'Get Ready Public Speaking' },
      startsAt: '2026-12-05T09:30:00',
      sharesDate: false,
      amount: { kind: 'free' },
    },
  ],
});

type Outputs = {
  plan: Record<string, unknown>;
  review?: Record<string, unknown>;
  payment?: Record<string, unknown>;
  assisted?: Record<string, unknown>;
  /** The payment run's create, or a poll while it runs, is answered 502. */
  paymentBreaks?: 'create' | 'poll';
};

const CDP = 'wss://cdp.browser-use.test/fixture-cdp-token';
type Attached = Awaited<ReturnType<NonNullable<BrowserUseEngineDeps['connect']>>>;

interface AxNode {
  role?: string;
  name?: string;
  children?: AxNode[];
}

function cartRow(label: string, value: string): AxNode {
  return {
    role: 'row',
    children: [
      { role: 'rowheader', name: label },
      { role: 'cell', name: value },
    ],
  };
}

function moneyCell(cents: unknown, currency: unknown): string {
  if (typeof cents !== 'number') return '';
  const amount = (cents / 100).toFixed(2);
  return typeof currency === 'string' && currency.length > 0
    ? `${currency.toUpperCase()} ${amount}`
    : `$${amount}`;
}

/** The cart the page's accessibility tree shows. Built from the plan so a $0 order still reads $0. */
function axCart(plan: Record<string, unknown>): AxNode {
  const read = plan.cart_read;
  if (!read || typeof read !== 'object') return { role: 'WebArea', name: 'Checkout' };
  const row = read as Record<string, unknown>;
  const currency = plan.cart_currency;
  return {
    role: 'WebArea',
    name: 'Checkout',
    children: [
      cartRow('Activity', String(row.session_label ?? '')),
      cartRow('Activity number', String(row.provider_course_id ?? '')),
      cartRow('Participant', String(row.participant_first_name ?? '')),
      cartRow('Date', String(row.session_date ?? '')),
      cartRow('Time', String(row.session_time ?? '')),
      cartRow('Quantity', String(row.quantity ?? '')),
      cartRow('Total', moneyCell(plan.cart_total_cents, currency)),
      cartRow('Tax', moneyCell(0, currency)),
      cartRow('Fees', moneyCell(0, currency)),
    ],
  };
}

/** A browser as code sees it over CDP: its tabs' addresses, and the cart tree when it reads one. */
const showing = (addresses: string[], close: () => Promise<void>, tree?: AxNode): Attached =>
  ({
    contexts: () => [
      {
        pages: () =>
          addresses.map((address) => ({
            url: () => address,
            accessibility: { snapshot: async () => tree ?? axCart(CHECKOUT) },
          })),
      },
    ],
    close,
  }) as unknown as Attached;

function harness(
  outputs: Outputs,
  opts: {
    browserId?: string | null;
    /** The tabs open when code attaches, by how many runs exist. Undefined: the payee's page. */
    tabs?: (runs: number) => string[];
    cdpUrl?: string | null;
    connect?: BrowserUseEngineDeps['connect'];
    /** The cart tree. A function is called with how many attaches this run has made, 1-based. */
    tree?: AxNode | ((attach: number) => AxNode);
  } = {},
) {
  const log: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const skillOf = new Map<string, string>();
  let runs = 0;
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    const method = init.method ?? 'GET';
    const path = `${parsed.pathname.replace('/api/v4', '')}${parsed.search}`;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    log.push({ method, path, body });
    if (method === 'POST' && path === '/runs') {
      if (outputs.paymentBreaks === 'create' && String(body.task).startsWith(PAYMENT_SKILL)) {
        return new Response('{}', { status: 502 });
      }
      runs += 1;
      skillOf.set(`run-${runs}`, String(body.task).split('\n')[0] ?? '');
      return Response.json({ id: `run-${runs}`, sessionId: 'bu-session-1' });
    }
    const run = /^\/runs\/(run-\d)/.exec(path)?.[1];
    const paying = run !== undefined && skillOf.get(run) === PAYMENT_SKILL;
    if (paying && outputs.paymentBreaks === 'poll' && !path.endsWith('/cancel')) {
      return new Response('{}', { status: 502 });
    }
    if (run && path.endsWith('/status')) return Response.json({ status: 'completed' });
    if (run && path.includes('/events')) {
      return Response.json({
        events: [
          {
            id: 1,
            type: 'browser.ready',
            data: {
              live_view_url: LIVE,
              browser_session_id: opts.browserId === undefined ? 'browser-1' : opts.browserId,
            },
          },
        ],
        nextAfter: null,
      });
    }
    if (run) {
      const skill = skillOf.get(run) ?? '';
      const output = skill.includes('plan-signup')
        ? outputs.plan
        : skill.includes('assisted')
          ? outputs.assisted
          : skill.includes('review')
            ? (outputs.review ?? REVIEW)
            : outputs.payment;
      return Response.json({
        id: run,
        status: 'completed',
        sessionId: 'bu-session-1',
        output,
        error: null,
        totalCostUsd: '0.0100',
      });
    }
    if (path.startsWith('/browsers/')) {
      return Response.json({
        solveCaptchas: false,
        cdpUrl: opts.cdpUrl === undefined ? CDP : opts.cdpUrl,
      });
    }
    if (path === '/sessions/bu-session-1/cost') {
      return Response.json({ sessionId: 'bu-session-1', totalCostUsd: '0.090000' });
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
  let clock = NOW.getTime();
  let attaches = 0;
  let closes = 0;
  const deps: BrowserUseEngineDeps = {
    api: browserUseApi({ apiKey: 'test-key', fetch: fetchImpl }),
    seeder: null,
    loadTask: async (skill) => `# skill ${skill}`,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => new Date(clock),
    connect:
      opts.connect ??
      (async () => {
        attaches += 1;
        const tree =
          typeof opts.tree === 'function'
            ? opts.tree(attaches)
            : (opts.tree ?? axCart(outputs.plan));
        return showing(
          opts.tabs ? opts.tabs(runs) : [URL_],
          async () => {
            closes += 1;
          },
          tree,
        );
      }),
  };
  const created = () =>
    log.filter((row) => row.method === 'POST' && row.path === '/runs').map((row) => row.body);
  const skills = () => created().map((body) => String(body.task).split('\n')[0]);
  const stopped = () =>
    log
      .filter((row) => row.method === 'PATCH' && row.body.action === 'stop')
      .map((row) => row.path);
  return {
    deps,
    skills,
    created,
    stopped,
    log,
    requests: () => log,
    attaches: () => attaches,
    closes: () => closes,
  };
}

const binding = (over: Partial<PlanBinding> = {}): PlanBinding => ({
  approved: approved(),
  childFirstName: 'Ada',
  siblingFirstNames: [],
  timeZone: 'America/Toronto',
  freeCheckoutEnabled: false,
  priorChargeNow: async () => false,
  ...over,
});

function input(over: Partial<BrowserUsePlanInput> = {}) {
  const steps: PlanEngineStep[] = [];
  const value: BrowserUsePlanInput = {
    mode: 'auto',
    correlationId: 'offer-fixture',
    registrationUrl: URL_,
    identity: IDENTITY,
    fieldsAllowed: ['child_first_name', 'child_last_name', 'child_dob', 'session'],
    choices: [
      {
        label: 'Sat 9:30',
        startsAt: '2026-12-05T09:30:00',
        endsAt: '2026-12-05T10:30:00',
      },
    ],
    maxPriceCents: 8488,
    waiverAccepted: false,
    paymentEnabled: true,
    providerSession: { storageState: { cookies: [], origins: [] }, browserUseProfileId: 'p-1' },
    onProfileCreated: async () => undefined,
    proxyCountryCode: 'ca',
    credentials: null,
    accountCreate: false,
    joinWaitlist: false,
    askedStart: null,
    checkSpendingCap: async () => ({ ok: true, reason: 'within' }),
    stillAuthorized: async () => true,
    onStep: async (step) => {
      steps.push(step);
    },
    resume: null,
    waitUntil: new Date(NOW.getTime() + 10 * 60_000),
    onCheckpoint: async () => true,
    binding: binding(),
    ...over,
  };
  return { value, steps };
}

const PAYMENT_SKILL = '# skill browser-use-saved-card-payment';
const HARDENING = 'BROWSER_USE_SIGNUP_HARDENING_ENABLED';

beforeEach(() => {
  vi.stubEnv(HARDENING, '');
  // These proofs are the host check. Path scope is its own flag.
  vi.stubEnv('SIGNUP_PATH_SCOPE_ENABLED', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('a bound plan run', () => {
  it('pays once on a cart that matches (positive control)', async () => {
    const h = harness({ plan: CHECKOUT, payment: PAID });
    const { value, steps } = input();
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(result.outcome).toBe('completed');
    expect(result.outcome === 'completed' && result.charged).toEqual({ cents: 8488 });
    expect(h.skills().filter((skill) => skill === PAYMENT_SKILL)).toHaveLength(1);
    expect(steps.filter((step) => step.step === 'cart_check')).toEqual([
      { step: 'cart_check', stage: 'cart', differences: [], ok: true },
      { step: 'cart_check', stage: 'final', differences: [], ok: true },
    ]);
  });

  it('a confirmed run with no browser id still reaches the receipt hook', async () => {
    const h = harness({ plan: CHECKOUT, payment: PAID }, { browserId: null });
    const onConfirmed = vi.fn(async (_facts: PlanConfirmedFacts) => undefined);
    const { value } = input({ onConfirmed });
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(result.outcome).toBe('completed');
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(onConfirmed.mock.calls[0]?.[0]).toMatchObject({
      browserId: null,
      confirmationNumber: 'R-55120',
      waitUntil: value.waitUntil,
    });
  });

  it('sends the extended schema and the cart-read addendum only on a bound run', async () => {
    const h = harness({ plan: CHECKOUT, payment: PAID });
    const { value } = input();
    await runBrowserUsePlanSignup(value, h.deps);
    const first = h.created()[0] as { task: string; outputSchema: { properties: object } };
    expect(first.task).toContain('# skill browser-use-cart-read');
    expect(Object.keys(first.outputSchema.properties)).toContain('cart_read');
  });

  it.each([
    ['a non-resident price', { plan: { ...CHECKOUT, cart_total_cents: 9760 } }, ['price']],
    [
      'a changed session',
      { plan: { ...CHECKOUT, cart_read: { ...CART_READ, session_date: '2026-12-12' } } },
      ['session'],
    ],
    [
      'a sibling in the cart',
      { plan: { ...CHECKOUT, cart_read: { ...CART_READ, participant_first_name: 'Ben' } } },
      ['kid'],
    ],
    [
      'quantity 2',
      { plan: { ...CHECKOUT, cart_read: { ...CART_READ, quantity: 2 } } },
      ['quantity'],
    ],
    ['a cart it could not read', { plan: { ...CHECKOUT, cart_read: null } }, ['unread']],
  ])('%s at the cart creates no review and no payment', async (_name, outputs, differences) => {
    const h = harness(outputs as Outputs);
    const { value } = input();
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(h.skills()).toEqual(['# skill browser-use-plan-signup']);
    expect(result.outcome).toBe('needs_human');
    if (result.outcome === 'checkpointed') return;
    expect(result.detail).toBe('cart_mismatch');
    expect(result.charged).toBe('nothing');
    expect(result.cartDifferences).toEqual(differences);
    expect(result.liveViewUrl).toBe(LIVE);
  });

  it('an extra fee on the final page creates no payment run', async () => {
    const h = harness({
      plan: CHECKOUT,
      review: { ...REVIEW, total_cents: 9488, fees_cents: 1000 },
      payment: PAID,
    });
    const { value } = input({
      binding: binding({
        approved: approved({
          maxCents: 9488,
          sessions: [
            {
              ...(approved().sessions[0] as SignupTermsApproved['sessions'][number]),
              amount: {
                kind: 'exact',
                cents: [8488],
                currency: 'cad',
                plusTax: { kind: 'ceiling', basisPoints: 1500 },
              },
            },
          ],
        }),
      }),
      maxPriceCents: 9761,
    });
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(h.skills()).not.toContain(PAYMENT_SKILL);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.detail).toBe('cart_mismatch');
    expect(result.charged).toBe('nothing');
    expect(result.cartDifferences).toEqual(['fees']);
  });

  it('a placed order with a differing cart ends unknown, never nothing', async () => {
    const h = harness({
      plan: CHECKOUT,
      review: { ...REVIEW, total_cents: 9760, order_placed: true },
    });
    const { value } = input();
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(h.skills()).not.toContain(PAYMENT_SKILL);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.detail).toBe('review_placed_order');
    expect(result.charged).toBe('unknown');
  });

  it('a held plan stops at a matching cart: no review, no payment', async () => {
    const h = harness({ plan: CHECKOUT, payment: PAID });
    const { value } = input({
      binding: binding({ approved: approved({ hold: 'age_unconfirmed' }) }),
    });
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(h.skills()).toEqual(['# skill browser-use-plan-signup']);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.outcome).toBe('needs_human');
    expect(result.detail).toBe('age_unconfirmed');
    expect(result.charged).toBe('nothing');
    expect(result.liveViewUrl).toBe(LIVE);
  });

  describe('an earlier run that may have charged, read again at the run', () => {
    it('found at the cart: stops there, before the review and the card', async () => {
      const h = harness({ plan: CHECKOUT, payment: PAID });
      const { value } = input({ binding: binding({ priorChargeNow: async () => true }) });
      const result = await runBrowserUsePlanSignup(value, h.deps);
      expect(h.skills()).toEqual(['# skill browser-use-plan-signup']);
      if (result.outcome === 'checkpointed') throw new Error('checkpointed');
      expect(result.outcome).toBe('needs_human');
      expect(result.detail).toBe('prior_charge_unknown');
      expect(result.charged).toBe('nothing');
      expect(result.liveViewUrl).toBe(LIVE);
    });

    it('found after the review, just before the card: no payment run', async () => {
      const h = harness({ plan: CHECKOUT, payment: PAID });
      const answers = [false, true];
      const priorChargeNow = vi.fn(async () => answers.shift() ?? true);
      const { value } = input({ binding: binding({ priorChargeNow }) });
      const result = await runBrowserUsePlanSignup(value, h.deps);
      expect(priorChargeNow).toHaveBeenCalledTimes(2);
      expect(h.skills()).toEqual([
        '# skill browser-use-plan-signup',
        '# skill browser-use-checkout-review',
      ]);
      if (result.outcome === 'checkpointed') throw new Error('checkpointed');
      expect(result.detail).toBe('prior_charge_unknown');
      expect(result.charged).toBe('nothing');
    });

    it('none found: the run pays (positive control)', async () => {
      const h = harness({ plan: CHECKOUT, payment: PAID });
      const priorChargeNow = vi.fn(async () => false);
      const { value } = input({ binding: binding({ priorChargeNow }) });
      const result = await runBrowserUsePlanSignup(value, h.deps);
      expect(result.outcome).toBe('completed');
      expect(priorChargeNow).toHaveBeenCalledTimes(2);
    });
  });

  describe('a session the site listed with no end time', () => {
    const noEnd = [
      { label: 'Sun 10:00', startsAt: '2026-12-05T09:30:00', endsAt: '2026-12-05T09:30:00' },
    ];
    const factsOf = (task: unknown) => {
      const text = String(task);
      const at = text.indexOf('"choices"');
      return text.slice(at, at + 200);
    };

    it('a bound run is told the end is not known', async () => {
      const h = harness({ plan: CHECKOUT, payment: PAID });
      const { value } = input({ choices: noEnd });
      await runBrowserUsePlanSignup(value, h.deps);
      const facts = factsOf((h.created()[0] as { task: unknown }).task);
      expect(facts).toContain('"ends_at": null');
      expect(facts).not.toContain('"ends_at": "2026-12-05T09:30:00"');
    });

    it('an unbound run sends the times it always sent', async () => {
      const h = harness({
        plan: { ...CHECKOUT, cart_read: undefined },
        review: { ...REVIEW, cart_read: undefined },
        payment: PAID,
      });
      const { value } = input({ choices: noEnd, binding: null });
      await runBrowserUsePlanSignup(value, h.deps);
      expect(factsOf((h.created()[0] as { task: unknown }).task)).toContain(
        '"ends_at": "2026-12-05T09:30:00"',
      );
    });
  });

  it('with no binding the run is the run of today', async () => {
    const h = harness({
      plan: { ...CHECKOUT, cart_total_cents: 9760, cart_read: undefined },
      review: { ...REVIEW, total_cents: 9760, cart_read: undefined },
      payment: { ...PAID, amount_charged_cents: 9760 },
    });
    const { value, steps } = input({ binding: null, maxPriceCents: 10_000 });
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(result.outcome).toBe('completed');
    expect(steps.some((step) => step.step === 'cart_check')).toBe(false);
    const first = h.created()[0] as { task: string; outputSchema: { properties: object } };
    expect(first.task).toBe(first.task.replace('# skill browser-use-cart-read', '<never there>'));
    expect(Object.keys(first.outputSchema.properties)).not.toContain('cart_read');
  });
});

/** VIL-825. One caller turns the payment off for a plan with no approval. Hardened, the engine
 * refuses it whoever calls. */
describe('a card needs a bound approval (BROWSER_USE_SIGNUP_HARDENING_ENABLED)', () => {
  const unbound = () =>
    harness({
      plan: { ...CHECKOUT, cart_total_cents: 9760, cart_read: undefined },
      review: { ...REVIEW, total_cents: 9760, cart_read: undefined },
      payment: { ...PAID, amount_charged_cents: 9760 },
    });

  it.each([null, undefined])(
    'a plan bound to %s ends as one whose payment is off',
    async (none) => {
      const run = (paymentEnabled: boolean) => {
        const h = unbound();
        const { value } = input({ binding: none, maxPriceCents: 10_000, paymentEnabled });
        return runBrowserUsePlanSignup(value, h.deps).then((result) => ({ result, h }));
      };
      const off = await run(false);
      expect(off.result).toMatchObject({ detail: 'payment_off', liveViewUrl: LIVE });

      vi.stubEnv(HARDENING, 'true');
      const refused = await run(true);

      expect(refused.result).toEqual(off.result);
      expect(refused.h.skills()).toEqual(['# skill browser-use-plan-signup']);
    },
  );

  it.each(['', 'false', 'TRUE', '1', 'on', 'true\n'])(
    '%j is off: the run of today',
    async (off) => {
      vi.stubEnv(HARDENING, off);
      const h = unbound();
      const { value } = input({ binding: null, maxPriceCents: 10_000, paymentEnabled: true });
      const result = await runBrowserUsePlanSignup(value, h.deps);
      expect(result.outcome).toBe('completed');
      expect(h.skills()).toContain(PAYMENT_SKILL);
    },
  );

  it('a bound plan pays once (positive control)', async () => {
    vi.stubEnv(HARDENING, 'true');
    const h = harness({ plan: CHECKOUT, payment: PAID });
    const { value } = input();
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(result.outcome === 'completed' && result.charged).toEqual({ cents: 8488 });
    expect(h.skills().filter((skill) => skill === PAYMENT_SKILL)).toHaveLength(1);
  });

  it('a bound plan whose payment is off stays off, and the free path is its own', async () => {
    vi.stubEnv(HARDENING, 'true');
    const off = harness({ plan: CHECKOUT, payment: PAID });
    const { value } = input({ paymentEnabled: false });
    expect(await runBrowserUsePlanSignup(value, off.deps)).toMatchObject({ detail: 'payment_off' });
    expect(off.skills()).toHaveLength(1);

    const free = harness({
      plan: FREE_CHECKOUT,
      review: FREE_REVIEW,
      payment: { ...FREE_PLACED, amount_charged_cents: 0 },
    });
    const bound = binding({ approved: FREE_APPROVED, freeCheckoutEnabled: true });
    const freeInput = input({ binding: bound, maxPriceCents: 0, paymentEnabled: false }).value;
    expect((await runBrowserUsePlanSignup(freeInput, free.deps)).outcome).toBe('completed');
  });
});

/** VIL-825. The portal prints the family's card and the run copies it into its answer. A test
 * number, read here by its digits alone, whatever stands between them. */
describe('a card number in an answer (BROWSER_USE_SIGNUP_HARDENING_ENABLED)', () => {
  const CARD = '4111111111111111';
  const PRINTED = 'Visa 4111 1111 1111 1111';
  const CARD_URL = `https://register.example-rec.test/Checkout?pan=${CARD}`;
  const holdsCard = (value: unknown) => JSON.stringify(value).replace(/\D/g, '').includes(CARD);

  const ONE_SHOT_ANSWER = {
    ...CHECKOUT,
    outcome: 'rush',
    opens_at: PRINTED,
    payment_hosts: [PRINTED],
  };
  const MISMATCH = {
    ...CHECKOUT,
    outcome: 'options_mismatch',
    checkout_url: CARD_URL,
    password_rejection_message: PRINTED,
    password_rule: PRINTED,
    site_choices: [
      {
        id: 'nov-21',
        label: PRINTED,
        starts_at: PRINTED,
        price_cents: 12000,
        waitlist: false,
        billing_note: PRINTED,
      },
    ],
    seats_open: 1,
    fees: {
      session_cents: 9800,
      admin_cents: null,
      membership_cents: null,
      total_cents: 9800,
      billing_note: PRINTED,
    },
    cart_read: { ...CART_READ, session_label: PRINTED },
  };

  /** Everything the run hands out: its result, each createRun body, each step and checkpoint
   * written, what the receipt is given, and every log line. */
  async function walk(outputs: Outputs, over: Partial<BrowserUsePlanInput> = {}) {
    const logged: unknown[] = [];
    const note = (...args: unknown[]) => {
      logged.push(args);
    };
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation(note);
    }
    const checkpoints: unknown[] = [];
    const confirmed: PlanConfirmedFacts[] = [];
    const h = harness(outputs);
    const { value, steps } = input({
      onCheckpoint: async (resume) => {
        checkpoints.push(resume);
        return true;
      },
      onConfirmed: async (facts) => {
        confirmed.push(facts);
      },
      ...over,
    });
    const result = await runBrowserUsePlanForMode(value, h.deps);
    vi.restoreAllMocks();
    const { created } = h;
    return {
      result,
      confirmed,
      steps,
      all: [result, created(), steps, checkpoints, confirmed, logged],
    };
  }

  it.each<[string, Outputs, Partial<BrowserUsePlanInput>]>([
    ['options that do not match', { plan: MISMATCH }, {}],
    [
      'a checkout handed back',
      { plan: { ...CHECKOUT, checkout_url: CARD_URL } },
      { paymentEnabled: false },
    ],
    [
      'a confirmation number',
      { plan: CHECKOUT, payment: { ...PAID, confirmation_number: PRINTED } },
      {},
    ],
    [
      'a confirmation number beside another charge',
      { plan: CHECKOUT, payment: { ...PAID, confirmation_number: CARD, amount_charged_cents: 1 } },
      {},
    ],
    ['an amount', { plan: CHECKOUT, payment: { ...PAID, amount_charged_cents: Number(CARD) } }, {}],
    [
      'a total of the review',
      { plan: CHECKOUT, review: { ...REVIEW, total_cents: Number(CARD) } },
      {},
    ],
    [
      'an assisted page',
      {
        plan: {},
        assisted: {
          outcome: 'ready_for_parent',
          detail: 'none',
          choice_index: 0,
          page_url: CARD_URL,
          fee_cents: 8488,
          submitted: false,
          payment_details_entered: false,
        },
      },
      { mode: 'assisted' },
    ],
  ])('in %s is in nothing the run hands out', async (_where, outputs, over) => {
    vi.stubEnv(HARDENING, 'true');
    expect(holdsCard((await walk(outputs, over)).all)).toBe(false);

    vi.stubEnv(HARDENING, '');
    expect(holdsCard((await walk(outputs, over)).all)).toBe(true);
  });

  it('in a one-shot answer is in nothing the run hands out', async () => {
    const oneShot = async () => {
      const h = harness({ plan: {}, payment: ONE_SHOT_ANSWER });
      const { value } = input();
      const result = await runBrowserUseSignup(
        {
          ...value,
          payment: null,
          session: {
            label: 'Sat 9:30',
            startsAt: '2026-12-05T09:30:00',
            endsAt: '2026-12-05T10:30:00',
          },
          approvedPriceCents: 8488,
        },
        h.deps,
      );
      return [result, h.created()];
    };
    vi.stubEnv(HARDENING, 'true');
    expect(holdsCard(await oneShot())).toBe(false);
    vi.stubEnv(HARDENING, '');
    expect(holdsCard(await oneShot())).toBe(true);
  });

  it('a payment whose confirmation number held one ends unconfirmed, never completed', async () => {
    const payment = { ...PAID, confirmation_number: `Card ${PRINTED}` };
    vi.stubEnv(HARDENING, 'true');
    const { result, confirmed, steps } = await walk({ plan: CHECKOUT, payment });
    expect(result).toMatchObject({
      outcome: 'needs_human',
      detail: 'unconfirmed',
      confirmationNumber: null,
      amountChargedCents: 8488,
      // VIL-825 PR 4. A payment that is not a confirmed registration is of unknown amount.
      charged: 'unknown',
      liveViewUrl: LIVE,
    });
    expect(confirmed).toEqual([]);
    expect(steps.at(-1)).toMatchObject({
      step: 'payment',
      detail: 'unconfirmed',
      confirmed: false,
    });

    vi.stubEnv(HARDENING, '');
    const off = await walk({ plan: CHECKOUT, payment });
    expect(off.result.outcome).toBe('completed');
    expect(off.confirmed).toHaveLength(1);
  });

  it('a free order whose confirmation number held one ends unconfirmed too', async () => {
    const free = {
      binding: binding({ approved: FREE_APPROVED, freeCheckoutEnabled: true }),
      maxPriceCents: 0,
      paymentEnabled: false,
    };
    const ends = (payment: Record<string, unknown>) =>
      walk({ plan: FREE_CHECKOUT, review: FREE_REVIEW, payment }, free);
    vi.stubEnv(HARDENING, 'true');
    expect(
      (await ends({ ...FREE_PLACED, amount_charged_cents: 0, confirmation_number: CARD })).result,
    ).toMatchObject({ outcome: 'needs_human', detail: 'unconfirmed', charged: 'unknown' });
    // An amount that held one is not "no amount", which would read as a $0 order placed.
    expect(
      (await ends({ ...FREE_PLACED, amount_charged_cents: Number(CARD) })).result,
    ).toMatchObject({ outcome: 'needs_human', detail: 'unreadable_output', charged: 'unknown' });
    expect((await ends({ ...FREE_PLACED, amount_charged_cents: 0 })).result.outcome).toBe(
      'completed',
    );
    // VIL-825 PR 4. With no amount read, "nothing was due" is not "nothing was charged".
    expect((await ends(FREE_PLACED)).result).toMatchObject({
      outcome: 'needs_human',
      detail: 'charge_unverified',
      charged: 'unknown',
    });
  });

  it('a run that printed none pays as before (positive control)', async () => {
    vi.stubEnv(HARDENING, 'true');
    const { result, confirmed } = await walk({ plan: CHECKOUT, payment: PAID });
    expect(result).toMatchObject({ outcome: 'completed', confirmationNumber: 'R-55120' });
    expect(confirmed).toHaveLength(1);
  });
});

describe('the free path', () => {
  const free = (over: Partial<PlanBinding> = {}) =>
    binding({ approved: FREE_APPROVED, freeCheckoutEnabled: true, ...over });

  it('runs end to end with a confirmation and charges nothing', async () => {
    const h = harness({ plan: FREE_CHECKOUT, review: FREE_REVIEW, payment: FREE_PLACED });
    const { value } = input({ binding: free(), maxPriceCents: 0, paymentEnabled: false });
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(h.skills()).toEqual([
      '# skill browser-use-plan-signup',
      '# skill browser-use-free-review',
      '# skill browser-use-free-checkout',
    ]);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.outcome).toBe('completed');
    expect(result.confirmationNumber).toBe('R-777');
    expect(result.charged).toEqual({ cents: 0 });
  });

  it('a $1 cart on a free binding stops', async () => {
    const h = harness({
      plan: { ...FREE_CHECKOUT, cart_total_cents: 100, cart_currency: 'cad' },
      payment: FREE_PLACED,
    });
    const { value } = input({ binding: free(), maxPriceCents: 0 });
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(h.skills()).toEqual(['# skill browser-use-plan-signup']);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.detail).toBe('cart_mismatch');
    expect(result.cartDifferences).toEqual(['price']);
    expect(result.charged).toBe('nothing');
  });

  it('a final page that is not $0 stops before the place-order run', async () => {
    const h = harness({
      plan: FREE_CHECKOUT,
      review: { ...FREE_REVIEW, total_cents: 500, currency: 'cad' },
      payment: FREE_PLACED,
    });
    const { value } = input({ binding: free(), maxPriceCents: 0 });
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(h.skills()).not.toContain('# skill browser-use-free-checkout');
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.outcome).toBe('needs_human');
    expect(result.charged).toBe('nothing');
  });

  it('no confirmation number is never completed', async () => {
    const h = harness({
      plan: FREE_CHECKOUT,
      review: FREE_REVIEW,
      payment: { ...FREE_PLACED, confirmation_number: null },
    });
    const { value } = input({ binding: free(), maxPriceCents: 0 });
    const result = await runBrowserUsePlanSignup(value, h.deps);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.outcome).toBe('needs_human');
    expect(result.detail).toBe('unconfirmed');
    expect(result.charged).toBe('unknown');
  });

  it('an order that charged more than zero is a mismatch', async () => {
    const h = harness({
      plan: FREE_CHECKOUT,
      review: FREE_REVIEW,
      payment: { ...FREE_PLACED, amount_charged_cents: 500 },
    });
    const { value } = input({ binding: free(), maxPriceCents: 0 });
    const result = await runBrowserUsePlanSignup(value, h.deps);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.detail).toBe('charge_mismatch');
    expect(result.charged).toEqual({ cents: 500 });
  });

  it('the free switch off stops at payment_off, whatever the payment switch says', async () => {
    const h = harness({ plan: FREE_CHECKOUT, review: FREE_REVIEW, payment: FREE_PLACED });
    const { value } = input({
      binding: free({ freeCheckoutEnabled: false }),
      maxPriceCents: 0,
      paymentEnabled: true,
    });
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(h.skills()).toEqual(['# skill browser-use-plan-signup']);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.detail).toBe('payment_off');
  });

  describe('a class free for residents and paid for others', () => {
    const pair = (over: Partial<PlanBinding> = {}) =>
      binding({
        approved: approved({
          maxCents: 4000,
          sessions: [
            {
              ...(approved().sessions[0] as SignupTermsApproved['sessions'][number]),
              amount: {
                kind: 'exact',
                cents: [0, 4000],
                currency: 'cad',
                plusTax: null,
              },
            },
          ],
        }),
        freeCheckoutEnabled: true,
        ...over,
      });

    it('a $0 cart takes the free path, with no card and no currency', async () => {
      const h = harness({ plan: FREE_CHECKOUT, review: FREE_REVIEW, payment: FREE_PLACED });
      const { value } = input({ binding: pair(), maxPriceCents: 4000, paymentEnabled: false });
      const result = await runBrowserUsePlanSignup(value, h.deps);
      expect(h.skills()).toEqual([
        '# skill browser-use-plan-signup',
        '# skill browser-use-free-review',
        '# skill browser-use-free-checkout',
      ]);
      if (result.outcome === 'checkpointed') throw new Error('checkpointed');
      expect(result.outcome).toBe('completed');
      expect(result.charged).toEqual({ cents: 0 });
    });

    it('the paid rate is a paid checkout, and the free switch does not arm it', async () => {
      const h = harness({
        plan: { ...CHECKOUT, cart_total_cents: 4000 },
        review: { ...REVIEW, total_cents: 4000 },
        payment: { ...PAID, amount_charged_cents: 4000 },
      });
      const { value } = input({ binding: pair(), maxPriceCents: 4000, paymentEnabled: false });
      const result = await runBrowserUsePlanSignup(value, h.deps);
      expect(h.skills()).toEqual(['# skill browser-use-plan-signup']);
      if (result.outcome === 'checkpointed') throw new Error('checkpointed');
      expect(result.detail).toBe('payment_off');
      expect(result.charged).toBe('nothing');
    });

    it('the paid rate pays when the payment switch is on', async () => {
      const h = harness({
        plan: { ...CHECKOUT, cart_total_cents: 4000 },
        review: { ...REVIEW, total_cents: 4000 },
        payment: { ...PAID, amount_charged_cents: 4000 },
      });
      const { value } = input({ binding: pair(), maxPriceCents: 4000, paymentEnabled: true });
      const result = await runBrowserUsePlanSignup(value, h.deps);
      expect(result.outcome).toBe('completed');
      expect(result.outcome === 'completed' && result.charged).toEqual({ cents: 4000 });
    });
  });

  it('a paid binding never takes the free path on a zero cart', async () => {
    const h = harness({ plan: { ...CHECKOUT, cart_total_cents: 0 }, payment: PAID });
    const { value } = input();
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(h.skills()).toEqual(['# skill browser-use-plan-signup']);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.detail).toBe('cart_mismatch');
    expect(result.cartDifferences).toEqual(['price']);
  });
});

describe('a class that needs something first', () => {
  const FREE_HELD = { ...FREE_APPROVED, hold: 'prerequisite_unconfirmed' as const };
  const PRICED_HELD = approved({ hold: 'prerequisite_unconfirmed' });

  it.each([
    ['a free class with the free switch on', FREE_CHECKOUT, FREE_HELD],
    ['a priced class with the payment switch on', CHECKOUT, PRICED_HELD],
  ])('%s stops at checkout: no review, no payment', async (_name, plan, held) => {
    const h = harness({ plan, review: FREE_REVIEW, payment: FREE_PLACED });
    const { value } = input({
      maxPriceCents: held.maxCents,
      paymentEnabled: true,
      binding: binding({ approved: held, freeCheckoutEnabled: true }),
    });
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(h.skills()).toEqual(['# skill browser-use-plan-signup']);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.outcome).toBe('needs_human');
    expect(result.detail).toBe('prerequisite_unconfirmed');
    expect(result.charged).toBe('nothing');
    expect(result.liveViewUrl).toBe(LIVE);
  });

  it('the same free class with no hold is placed (control)', async () => {
    const h = harness({ plan: FREE_CHECKOUT, review: FREE_REVIEW, payment: FREE_PLACED });
    const { value } = input({
      maxPriceCents: 0,
      binding: binding({ approved: FREE_APPROVED, freeCheckoutEnabled: true }),
    });
    const result = await runBrowserUsePlanSignup(value, h.deps);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.outcome).toBe('completed');
    expect(h.skills()).toHaveLength(3);
  });

  it('an assisted run names it when it hands over', async () => {
    const h = harness({
      plan: CHECKOUT,
      assisted: {
        outcome: 'ready_for_parent',
        detail: 'none',
        choice_index: 0,
        page_url: 'https://register.example-rec.test/Enroll',
        fee_cents: 8488,
        submitted: false,
        payment_details_entered: false,
      },
    });
    const { value } = input({ binding: binding({ approved: PRICED_HELD }) });
    const result = await runBrowserUsePlanForMode({ ...value, mode: 'assisted' }, h.deps);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.outcome).toBe('ready_for_parent');
    expect(result.detail).toBe('prerequisite_unconfirmed');
    expect(result.charged).toBe('nothing');
  });
});

describe('a class with no stated price', () => {
  const session = approved().sessions[0];
  if (!session) throw new Error('no session');
  const unstated = { ...session, amount: { kind: 'unstated' as const } };
  const held = approved({ sessions: [unstated], maxCents: 0, hold: 'price_unstated' });
  const armed = (over: Partial<SignupTermsApproved> = {}) =>
    input({
      maxPriceCents: 0,
      paymentEnabled: true,
      binding: binding({ approved: { ...held, ...over }, freeCheckoutEnabled: true }),
    });

  it.each([
    ['a priced cart', CHECKOUT],
    ['a $0 cart with the free switch on', FREE_CHECKOUT],
  ])('stops at %s: no review, no payment, the browser goes to the parent', async (_, plan) => {
    const h = harness({ plan, review: FREE_REVIEW, payment: FREE_PLACED });
    const result = await runBrowserUsePlanSignup(armed().value, h.deps);
    expect(h.skills()).toEqual(['# skill browser-use-plan-signup']);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.outcome).toBe('needs_human');
    expect(result.detail).toBe('price_unstated');
    expect(result.charged).toBe('nothing');
    expect(result.liveViewUrl).toBe(LIVE);
  });

  it('a stored approval with no hold still never pays', async () => {
    const h = harness({ plan: FREE_CHECKOUT, review: FREE_REVIEW, payment: FREE_PLACED });
    const result = await runBrowserUsePlanSignup(armed({ hold: null }).value, h.deps);
    expect(h.skills()).toEqual(['# skill browser-use-plan-signup']);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.detail).toBe('price_unstated');
    expect(result.charged).toBe('nothing');
  });

  it('an earlier charge found at the run is what the parent hears', async () => {
    const h = harness({ plan: CHECKOUT, payment: PAID });
    const { value } = input({
      maxPriceCents: 0,
      binding: binding({ approved: held, priorChargeNow: async () => true }),
    });
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(h.skills()).toEqual(['# skill browser-use-plan-signup']);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.detail).toBe('prior_charge_unknown');
  });

  it('a priced session picked beside it is held too', async () => {
    const h = harness({ plan: CHECKOUT, payment: PAID });
    const mix = armed({ sessions: [session, { ...unstated, sessionId: 's-2' }] });
    const result = await runBrowserUsePlanSignup(mix.value, h.deps);
    expect(h.skills()).toEqual(['# skill browser-use-plan-signup']);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.detail).toBe('price_unstated');
  });

  it('a different child in the cart is still a mismatch', async () => {
    const h = harness({
      plan: { ...CHECKOUT, cart_read: { ...CART_READ, participant_first_name: 'Grace' } },
    });
    const result = await runBrowserUsePlanSignup(armed().value, h.deps);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.detail).toBe('cart_mismatch');
    expect(result.cartDifferences).toEqual(['kid']);
  });

  it('tells the run there is no limit, never a $0 maximum', async () => {
    const h = harness({ plan: CHECKOUT });
    await runBrowserUsePlanSignup(armed().value, h.deps);
    const task = String(h.created()[0]?.task);
    expect(task).toContain('# skill browser-use-price-unstated');
    expect(task).toMatch(/"max_price_cents":\s*null/);
  });

  it('a priced run keeps its maximum and no addendum (control)', async () => {
    const h = harness({ plan: CHECKOUT, payment: PAID });
    await runBrowserUsePlanSignup(input().value, h.deps);
    const task = String(h.created()[0]?.task);
    expect(task).not.toContain('browser-use-price-unstated');
    expect(task).toMatch(/"max_price_cents":\s*8488/);
  });

  it('an assisted run hands over at the fee, named as unstated, never as a price change', async () => {
    const h = harness({
      plan: CHECKOUT,
      assisted: {
        outcome: 'ready_for_parent',
        detail: 'none',
        choice_index: 0,
        page_url: 'https://register.example-rec.test/Enroll',
        fee_cents: 9800,
        submitted: false,
        payment_details_entered: false,
      },
    });
    const { value } = armed();
    const result = await runBrowserUsePlanForMode({ ...value, mode: 'assisted' }, h.deps);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');
    expect(result.outcome).toBe('ready_for_parent');
    expect(result.detail).toBe('price_unstated');
    expect(result.charged).toBe('nothing');
    expect(result.liveViewUrl).toBe(LIVE);
    expect(result.cartTotalCents).toBe(9800);
    const task = String(h.created()[0]?.task);
    expect(task).toContain('# skill browser-use-price-unstated');
    expect(task).toMatch(/"max_price_cents":\s*null/);
  });
});

describe('how a run may act on the page (BROWSER_USE_SIGNUP_HARDENING_ENABLED)', () => {
  const CONTROL = '\n\n# skill browser-use-control';
  const runs = {
    'a paid plan': async () => {
      const h = harness({ plan: CHECKOUT, payment: PAID });
      await runBrowserUsePlanSignup(input().value, h.deps);
      return h.created();
    },
    'a free plan': async () => {
      const h = harness({ plan: FREE_CHECKOUT, review: FREE_REVIEW, payment: FREE_PLACED });
      const bound = binding({ approved: FREE_APPROVED, freeCheckoutEnabled: true });
      const { value } = input({ binding: bound, maxPriceCents: 0, paymentEnabled: false });
      await runBrowserUsePlanSignup(value, h.deps);
      return h.created();
    },
    'an unbound plan': async () => {
      const h = harness({ plan: CHECKOUT });
      await runBrowserUsePlanSignup(input({ binding: null, paymentEnabled: false }).value, h.deps);
      return h.created();
    },
    'a one-shot signup': async () => {
      const h = harness({ plan: CHECKOUT, payment: CHECKOUT });
      const { value } = input();
      const [session] = value.choices;
      if (!session) throw new Error('a plan has at least one choice');
      await runBrowserUseSignup(
        { ...value, session, approvedPriceCents: 8488, payment: null },
        h.deps,
      );
      return h.created();
    },
  } satisfies Record<string, () => Promise<{ task?: unknown }[]>>;
  const tasksOf = async (run: () => Promise<{ task?: unknown }[]>) =>
    (await run()).map(({ task }) => String(task));
  const own = (task: string) => /^# skill (\S+)/.exec(task)?.[1];

  it.each(Object.entries(runs))(
    'on: every task of %s says it once, before its facts',
    async (_, run) => {
      vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', 'true');
      for (const task of await tasksOf(run)) {
        expect(task.split(CONTROL)).toHaveLength(2);
        expect(task.indexOf(CONTROL)).toBeLessThan(task.indexOf('\n\n## This registration\n'));
        expect(own(task)).not.toBe('browser-use-control');
      }
    },
  );

  it('on: that is all six tasks a signup can be given', async () => {
    vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', 'true');
    const tasks = (await Promise.all(Object.values(runs).map(tasksOf))).flat();
    expect([...new Set(tasks.map(own))].sort()).toEqual([
      'browser-use-checkout-review',
      'browser-use-free-checkout',
      'browser-use-free-review',
      'browser-use-plan-signup',
      'browser-use-saved-card-payment',
      'browser-use-signup',
    ]);
  });

  it.each(Object.entries(runs))('off: the tasks of %s are the same without it', async (_, run) => {
    vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', 'true');
    const on = await tasksOf(run);
    for (const off of ['', 'false', 'TRUE', '1']) {
      vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', off);
      const tasks = await tasksOf(run);
      expect(tasks.join('')).not.toContain('browser-use-control');
      expect(tasks.map((task) => task.replace(/,\n {2}"asked_start": null/, ''))).toEqual(
        on.map((task) => task.replace(CONTROL, '')),
      );
    }
  });
});

/**
 * VIL-825 PR 4. Hardened, a payment run that is not a registration the provider confirmed is a
 * charge of unknown amount, and a payment run nobody saw end is never left in a browser handed
 * to the parent. Each case runs main too.
 */
describe('a payment Hale cannot prove (BROWSER_USE_SIGNUP_HARDENING_ENABLED)', () => {
  const DECLINED = {
    outcome: 'declined',
    detail: 'none',
    confirmation_number: null,
    amount_charged_cents: null,
  };
  type Log = ReturnType<typeof harness>['log'];
  const stops = (log: Log) => log.filter((r) => r.method === 'PATCH');
  const cancels = (log: Log) =>
    log.filter((r) => r.method === 'POST' && r.path.endsWith('/cancel')).map((r) => r.path);

  it.each(['create', 'poll'] as const)(
    'a payment run whose %s is answered 502: the browser stops, no live view, one payment POST',
    async (breaks) => {
      vi.stubEnv(HARDENING, 'true');
      const on = harness({ plan: CHECKOUT, payment: PAID, paymentBreaks: breaks });
      expect(await runBrowserUsePlanSignup(input().value, on.deps)).toMatchObject({
        outcome: 'needs_human',
        detail: 'api_error',
        liveViewUrl: null,
        charged: 'unknown',
      });
      expect(on.skills().filter((skill) => skill === PAYMENT_SKILL)).toHaveLength(1);
      expect(stops(on.log)).toEqual([
        { method: 'PATCH', path: '/browsers/browser-1', body: { action: 'stop' } },
      ]);
      expect(cancels(on.log)).toEqual(breaks === 'poll' ? ['/runs/run-3/cancel'] : []);

      vi.stubEnv(HARDENING, '');
      const off = harness({ plan: CHECKOUT, payment: PAID, paymentBreaks: breaks });
      expect(await runBrowserUsePlanSignup(input().value, off.deps)).toMatchObject({
        outcome: 'needs_human',
        detail: 'api_error',
        liveViewUrl: LIVE,
        charged: 'unknown',
      });
      expect(off.skills().filter((skill) => skill === PAYMENT_SKILL)).toHaveLength(1);
      expect(stops(off.log)).toEqual([]);
    },
  );

  it.each([
    ['a decline that names an amount', { ...DECLINED, amount_charged_cents: 8488 }, 'unknown'],
    [
      'a decline with a confirmation number',
      { ...DECLINED, confirmation_number: 'R-1' },
      'unknown',
    ],
    ['a plain decline (control)', DECLINED, 'nothing'],
  ] as const)('%s', async (_name, payment, hardened) => {
    vi.stubEnv(HARDENING, 'true');
    const on = harness({ plan: CHECKOUT, payment });
    expect(await runBrowserUsePlanSignup(input().value, on.deps)).toMatchObject({
      outcome: 'payment_not_approved',
      detail: 'card_declined',
      charged: hardened,
      amountChargedCents: payment.amount_charged_cents,
      confirmationNumber: payment.confirmation_number,
    });

    vi.stubEnv(HARDENING, '');
    const off = harness({ plan: CHECKOUT, payment });
    expect(await runBrowserUsePlanSignup(input().value, off.deps)).toMatchObject({
      outcome: 'payment_not_approved',
      detail: 'card_declined',
      charged: 'nothing',
      amountChargedCents: null,
      confirmationNumber: null,
    });
  });

  it.each([
    [
      'a charge that is not the cart total',
      { ...PAID, amount_charged_cents: 8500 },
      'charge_mismatch',
    ],
    ['a charge with no confirmation', { ...PAID, confirmation_number: null }, 'unconfirmed'],
  ] as const)('%s: unknown, its cents kept', async (_name, payment, detail) => {
    vi.stubEnv(HARDENING, 'true');
    const on = harness({ plan: CHECKOUT, payment });
    expect(await runBrowserUsePlanSignup(input().value, on.deps)).toMatchObject({
      outcome: 'needs_human',
      detail,
      amountChargedCents: payment.amount_charged_cents,
      charged: 'unknown',
    });

    vi.stubEnv(HARDENING, '');
    const off = harness({ plan: CHECKOUT, payment });
    expect(await runBrowserUsePlanSignup(input().value, off.deps)).toMatchObject({
      detail,
      charged: { cents: payment.amount_charged_cents },
    });
  });
});

/** VIL-825. Code reads which site the browser is on before the review and before the card: one
 * https tab, on the registration link's own host. Every output below reports the approved cart,
 * so off the payee is the only reason a run stops. */
describe('which site the browser is really on (BROWSER_USE_SIGNUP_HARDENING_ENABLED)', () => {
  const PLAN_SKILL = '# skill browser-use-plan-signup';
  const REVIEW_SKILL = '# skill browser-use-checkout-review';
  const FREE_REVIEW_SKILL = '# skill browser-use-free-review';
  const FREE_CHECKOUT_SKILL = '# skill browser-use-free-checkout';
  const PERFECTMIND = 'https://cityofexample.perfectmind.com/23938/Clients/BookMe4LandingPages';
  const ON_CA = 'https://register.exampletown.on.ca/activities/detail/1';
  const ELSEWHERE = 'https://pay.elsewhere.test/Checkout';
  const on = (registrationUrl: string, path = '/Checkout') => new URL(path, registrationUrl).href;
  const OFF_PAYEE = {
    outcome: 'needs_human',
    detail: 'payee_mismatch',
    charged: 'nothing',
    liveViewUrl: null,
    checkoutUrl: null,
    holdExpiresAt: null,
  };

  beforeEach(() => {
    vi.stubEnv(HARDENING, 'true');
  });

  type Setup = {
    registrationUrl?: string;
    tabs?: string[];
    cdpUrl?: null;
    browserId?: null;
  };

  it.each<[string, Setup]>([
    [
      'another perfectmind.com tenant',
      { registrationUrl: PERFECTMIND, tabs: ['https://othertown.perfectmind.com/Checkout'] },
    ],
    ['another *.on.ca host', { registrationUrl: ON_CA, tabs: ['https://pay.othertown.on.ca/'] }],
    ['http on the payee host', { tabs: ['http://register.example-rec.test/Checkout'] }],
    ['a look-alike host', { tabs: ['https://register.example-rec.test.pay-here.test/Checkout'] }],
    ['two tabs on the payee host', { tabs: [on(URL_), on(URL_, '/Cart')] }],
    ['no page', { tabs: ['about:blank'] }],
    ['no cdpUrl', { cdpUrl: null }],
    ['no browser', { browserId: null }],
  ])('%s: no review run and no payment run', async (_case, setup) => {
    const registrationUrl = setup.registrationUrl ?? URL_;
    const outputs = { plan: { ...CHECKOUT, checkout_url: on(registrationUrl) }, payment: PAID };
    const h = harness(outputs, {
      ...(setup.tabs ? { tabs: () => setup.tabs as string[] } : {}),
      ...(setup.cdpUrl === null ? { cdpUrl: null } : {}),
      ...(setup.browserId === null ? { browserId: null } : {}),
    });
    const checkpoints: PlanResumeToken[] = [];
    const { value, steps } = input({
      registrationUrl,
      onCheckpoint: async (resume) => {
        checkpoints.push(resume);
        return true;
      },
    });
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(h.skills()).toEqual([PLAN_SKILL]);
    expect(result).toMatchObject({ ...OFF_PAYEE, choiceIndex: 0, cartTotalCents: 8488 });
    expect(steps.some((step) => step.step === 'payment')).toBe(false);
    // Stopped before the review: no checkpoint says one may have started.
    expect(checkpoints.some((resume) => 'reviewStarted' in resume)).toBe(false);
    // No live view goes out, so the browser is stopped; with no browser id there is none.
    expect(h.stopped()).toEqual(setup.browserId === null ? [] : ['/browsers/browser-1']);

    // Control: the same run with its one tab on the registration's own host pays once.
    const payee = harness(outputs, { tabs: () => [on(registrationUrl)] });
    const paid = await runBrowserUsePlanSignup(input({ registrationUrl }).value, payee.deps);
    expect(paid).toMatchObject({ outcome: 'completed', charged: { cents: 8488 } });
    expect(payee.skills()).toEqual([PLAN_SKILL, REVIEW_SKILL, PAYMENT_SKILL]);
  });

  it('a connect that does not answer in time: no review run and no payment run, and it is let go when it answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let attaching: () => void = () => undefined;
      const attached = new Promise<void>((resolve) => {
        attaching = resolve;
      });
      let answer: (browser: Attached) => void = () => undefined;
      const h = harness(
        { plan: CHECKOUT, payment: PAID },
        {
          connect: () => {
            attaching();
            return new Promise<Attached>((resolve) => {
              answer = resolve;
            });
          },
        },
      );
      const pending = runBrowserUsePlanSignup(input().value, h.deps);
      await attached;
      await vi.advanceTimersByTimeAsync(PAGE_WITNESS_DEADLINE_MS);
      expect(await pending).toMatchObject(OFF_PAYEE);
      expect(h.skills()).toEqual([PLAN_SKILL]);
      const close = vi.fn(async () => undefined);
      answer(showing([URL_], close));
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['another tenant of the same platform', PERFECTMIND, 'https://othertown.perfectmind.com/Pay'],
    ['another site', URL_, ELSEWHERE],
    ['http on the payee host', URL_, 'http://register.example-rec.test/Checkout'],
  ])(
    'a checkout address the run gave on %s stops before the review, the tab unread',
    async (_case, registrationUrl, reported) => {
      const h = harness(
        { plan: { ...CHECKOUT, checkout_url: reported }, payment: PAID },
        { tabs: () => [on(registrationUrl)] },
      );
      const result = await runBrowserUsePlanSignup(input({ registrationUrl }).value, h.deps);
      expect(h.skills()).toEqual([PLAN_SKILL]);
      expect(result).toMatchObject(OFF_PAYEE);
      expect(h.attaches()).toBe(0);
    },
  );

  it('one tab on the payee host pays once, read before the review and before the card (positive control)', async () => {
    const h = harness({ plan: CHECKOUT, payment: PAID });
    const result = await runBrowserUsePlanSignup(input().value, h.deps);
    expect(result).toMatchObject({ outcome: 'completed', charged: { cents: 8488 } });
    expect(h.skills()).toEqual([PLAN_SKILL, REVIEW_SKILL, PAYMENT_SKILL]);
    expect(h.attaches()).toBe(2);
    expect(h.closes()).toBe(2);
  });

  it('a redirect between the review and the card: the review ran, no payment run', async () => {
    const h = harness(
      { plan: CHECKOUT, payment: PAID },
      { tabs: (runs) => (runs < 2 ? [on(URL_)] : [ELSEWHERE]) },
    );
    const { value, steps } = input();
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(h.skills()).toEqual([PLAN_SKILL, REVIEW_SKILL]);
    // The review's answer was read, so nothing was charged.
    expect(result).toMatchObject({ ...OFF_PAYEE, cartTotalCents: 8488 });
    expect(steps.some((step) => step.step === 'payment')).toBe(false);
    expect(h.stopped()).toEqual(['/browsers/browser-1']);
  });

  describe('the $0 branch', () => {
    const free = () =>
      input({
        binding: binding({ approved: FREE_APPROVED, freeCheckoutEnabled: true }),
        maxPriceCents: 0,
        paymentEnabled: false,
      }).value;
    // PR 4: hardened, a $0 order with no amount read is not completed, so this one reads $0.
    const outputs = {
      plan: FREE_CHECKOUT,
      review: FREE_REVIEW,
      payment: { ...FREE_PLACED, amount_charged_cents: 0 },
    };

    it.each<[string, (runs: number) => string[], string[]]>([
      ['before the review', () => [ELSEWHERE], [PLAN_SKILL]],
      [
        'between the review and placing it',
        (runs) => (runs < 2 ? [on(URL_)] : [ELSEWHERE]),
        [PLAN_SKILL, FREE_REVIEW_SKILL],
      ],
    ])('off the payee %s: the order is not placed', async (_case, tabs, created) => {
      const h = harness(outputs, { tabs });
      const result = await runBrowserUsePlanSignup(free(), h.deps);
      expect(h.skills()).toEqual(created);
      expect(result).toMatchObject(OFF_PAYEE);
    });

    it('on the payee: placed (positive control)', async () => {
      const h = harness(outputs);
      const result = await runBrowserUsePlanSignup(free(), h.deps);
      expect(result).toMatchObject({ outcome: 'completed', charged: { cents: 0 } });
      expect(h.skills()).toEqual([PLAN_SKILL, FREE_REVIEW_SKILL, FREE_CHECKOUT_SKILL]);
      expect(h.attaches()).toBe(2);
    });
  });

  it('no address, CDP address or live view is in anything the run hands out, and the log names the code', async () => {
    const logged: unknown[] = [];
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      });
    }
    const checkpoints: unknown[] = [];
    const h = harness({ plan: CHECKOUT, payment: PAID }, { tabs: () => [ELSEWHERE] });
    const { value, steps } = input({
      onCheckpoint: async (resume) => {
        checkpoints.push(resume);
        return true;
      },
    });
    const result = await runBrowserUsePlanSignup(value, h.deps);
    vi.restoreAllMocks();
    const handedOut = JSON.stringify([result, h.created(), steps, checkpoints, logged]);
    expect(handedOut).not.toContain('pay.elsewhere.test');
    expect(handedOut).not.toContain('fixture-cdp-token');
    expect(handedOut).not.toContain('fixture-live-view-token');
    expect(JSON.stringify(logged)).toContain('other_host');
  });

  it('a page that names another child stops before the review, whatever the agent copied', async () => {
    const h = harness(
      { plan: CHECKOUT, payment: PAID },
      {
        tree: axCart({
          ...CHECKOUT,
          cart_read: { ...CART_READ, participant_first_name: 'Ben' },
        }),
      },
    );
    const { value, steps } = input();
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(result).toMatchObject({
      detail: 'cart_mismatch',
      cartDifferences: expect.arrayContaining(['kid']),
      liveViewUrl: LIVE,
    });
    expect(h.skills()).toEqual([PLAN_SKILL]);
    expect(steps.some((step) => step.step === 'payment')).toBe(false);
  });

  it('an agent that names another child still pays when the page names the approved child', async () => {
    const h = harness(
      {
        plan: { ...CHECKOUT, cart_read: { ...CART_READ, participant_first_name: 'Ben' } },
        payment: PAID,
      },
      { tree: axCart(CHECKOUT) },
    );
    const result = await runBrowserUsePlanSignup(input().value, h.deps);
    expect(result).toMatchObject({ outcome: 'completed', charged: { cents: 8488 } });
    expect(h.skills()).toEqual([PLAN_SKILL, REVIEW_SKILL, PAYMENT_SKILL]);
  });

  it('a data tab beside the payee is a second page, and no browser is handed out', async () => {
    const h = harness(
      { plan: CHECKOUT, payment: PAID },
      { tabs: () => [URL_, 'data:text/html,foreign'] },
    );
    const result = await runBrowserUsePlanSignup(input().value, h.deps);
    expect(result).toMatchObject(OFF_PAYEE);
    expect(h.skills()).toEqual([PLAN_SKILL]);
    expect(h.attaches()).toBe(1);
  });

  it('another ActiveNet town on the same host is not the payee', async () => {
    const denver = 'https://anc.apm.activecommunities.com/denver/activity/search/detail/44110';
    const newport = 'https://anc.apm.activecommunities.com/cnbreg/checkout';
    const h = harness(
      {
        plan: {
          ...CHECKOUT,
          checkout_url: 'https://anc.apm.activecommunities.com/denver/checkout',
        },
        payment: PAID,
      },
      { tabs: () => [newport] },
    );
    const result = await runBrowserUsePlanSignup(input({ registrationUrl: denver }).value, h.deps);
    expect(result).toMatchObject(OFF_PAYEE);
    expect(h.skills()).toEqual([PLAN_SKILL]);
    expect(h.attaches()).toBe(1);
  });

  it('the same ActiveNet town pays, whatever the rest of the path is', async () => {
    const denver = 'https://anc.apm.activecommunities.com/denver/home';
    const h = harness(
      {
        plan: {
          ...CHECKOUT,
          checkout_url: 'https://anc.apm.activecommunities.com/Denver/cart?hold=1',
        },
        payment: PAID,
      },
      { tabs: () => ['https://anc.apm.activecommunities.com/Denver/cart?hold=1'] },
    );
    const result = await runBrowserUsePlanSignup(input({ registrationUrl: denver }).value, h.deps);
    expect(result).toMatchObject({ outcome: 'completed', charged: { cents: 8488 } });
    expect(h.attaches()).toBe(2);
  });

  it('payment off on a foreign host hands out no browser', async () => {
    const h = harness({ plan: CHECKOUT, payment: PAID }, { tabs: () => [ELSEWHERE] });
    const result = await runBrowserUsePlanSignup(input({ paymentEnabled: false }).value, h.deps);
    expect(result).toMatchObject(OFF_PAYEE);
    expect(h.skills()).toEqual([PLAN_SKILL]);
  });

  it('payment off on the payee keeps the browser', async () => {
    const h = harness({ plan: CHECKOUT, payment: PAID });
    const result = await runBrowserUsePlanSignup(input({ paymentEnabled: false }).value, h.deps);
    expect(result).toMatchObject({ detail: 'payment_off', liveViewUrl: LIVE, charged: 'nothing' });
    expect(h.skills()).toEqual([PLAN_SKILL]);
  });

  it('a review total that is not the page total is not paid', async () => {
    const h = harness(
      { plan: CHECKOUT, review: REVIEW, payment: PAID },
      {
        tree: (attach) =>
          attach === 1 ? axCart(CHECKOUT) : axCart({ ...CHECKOUT, cart_total_cents: 8000 }),
      },
    );
    const { value, steps } = input();
    const result = await runBrowserUsePlanSignup(value, h.deps);
    expect(result).toMatchObject({ detail: 'total_unread', charged: 'nothing' });
    expect(h.skills()).toEqual([PLAN_SKILL, REVIEW_SKILL]);
    expect(steps.some((step) => step.step === 'payment')).toBe(false);
  });
});

/** VIL-825. Off, the run never looks at the browser: what it sends Browser Use is main's. */
describe('the payee check off (BROWSER_USE_SIGNUP_HARDENING_ENABLED)', () => {
  const PAID_REQUESTS = [
    'POST /runs',
    'GET /runs/run-1/status',
    'GET /runs/run-1/events?after=0&include_output=false',
    'GET /browsers/browser-1',
    'GET /runs/run-1',
    'POST /runs',
    'GET /runs/run-2/status',
    'GET /runs/run-2/events?after=0&include_output=false',
    'GET /runs/run-2',
    'POST /runs',
    'GET /runs/run-3/status',
    'GET /runs/run-3/events?after=0&include_output=false',
    'GET /runs/run-3',
    'PATCH /browsers/browser-1',
    'GET /sessions/bu-session-1/cost',
  ];

  it.each(['', 'false', 'TRUE', '1', 'true\n'])(
    '%j: the request log is the same whatever the browser shows, and is main’s',
    async (off) => {
      vi.stubEnv(HARDENING, off);
      const run = async (opts: Parameters<typeof harness>[1]) => {
        const h = harness({ plan: CHECKOUT, payment: PAID }, opts);
        const result = await runBrowserUsePlanSignup(input().value, h.deps);
        return { result, requests: h.requests(), attaches: h.attaches() };
      };
      const payee = await run({});
      const elsewhere = await run({ tabs: () => ['https://pay.elsewhere.test/Checkout'] });
      const unseen = await run({
        cdpUrl: null,
        connect: async () => {
          throw new Error('must not attach');
        },
      });
      expect(payee.result).toMatchObject({ outcome: 'completed', charged: { cents: 8488 } });
      expect(elsewhere).toEqual(payee);
      expect(unseen.requests).toEqual(payee.requests);
      expect(payee.attaches).toBe(0);
      expect(payee.requests.map((row) => `${row.method} ${row.path}`)).toEqual(PAID_REQUESTS);
    },
  );
});
