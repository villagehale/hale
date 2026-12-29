import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { compareCart } from '../terms/cart';
import type { SignupTermsApprovedSession } from '../terms/types';
import { witnessCart } from './cart-witness';
import { PAGE_WITNESS_DEADLINE_MS } from './page-witness';
import type { PageWitnessPorts } from './page-witness';

const FIXTURE = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/run1-cart.json', import.meta.url)), 'utf8'),
) as {
  checkout_url: string;
  approved: {
    session: string;
    startsAt: string;
    program: string;
    courseIds: string[];
    amountCents: number;
    child: string;
  };
  transaction: unknown;
  order_summary_checkout: unknown;
  activity_detail: unknown;
  meeting_and_registration_dates: unknown;
  configurations_subset: Record<string, unknown>;
};

const REGISTRATION =
  'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/205038';
const CHECKOUT = FIXTURE.checkout_url;
const who = { childFirstName: 'Ada', siblingFirstNames: [], timeZone: 'America/Toronto' };

const approved: SignupTermsApprovedSession = {
  sessionId: FIXTURE.approved.session,
  program: { courseIds: FIXTURE.approved.courseIds, name: FIXTURE.approved.program },
  startsAt: FIXTURE.approved.startsAt,
  sharesDate: false,
  amount: { kind: 'exact', cents: [FIXTURE.approved.amountCents], currency: 'cad', plusTax: null },
};

type Docs = {
  transaction: unknown;
  order_summary_checkout: unknown;
  activity_detail: unknown;
  meeting_and_registration_dates: unknown;
  configurations_subset: Record<string, unknown>;
};

function cloneDocs(over: Partial<Docs> = {}): Docs {
  return {
    transaction: structuredClone(over.transaction ?? FIXTURE.transaction),
    order_summary_checkout: structuredClone(
      over.order_summary_checkout ?? FIXTURE.order_summary_checkout,
    ),
    activity_detail: structuredClone(over.activity_detail ?? FIXTURE.activity_detail),
    meeting_and_registration_dates: structuredClone(
      over.meeting_and_registration_dates ?? FIXTURE.meeting_and_registration_dates,
    ),
    configurations_subset: structuredClone(
      over.configurations_subset ?? FIXTURE.configurations_subset,
    ),
  };
}

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  };
}

function attached(page: {
  url(): string;
  evaluate?: (fn: () => unknown) => Promise<unknown>;
  accessibility?: { snapshot(): Promise<null> };
}): PageWitnessPorts {
  return {
    getCdpUrl: async () => 'ws://127.0.0.1/cdp',
    connect: async () =>
      ({
        contexts: () => [{ pages: () => [page] }],
        close: async () => undefined,
      }) as Awaited<ReturnType<NonNullable<PageWitnessPorts['connect']>>>,
  };
}

function activeNetPage(docs: Docs, hang = false) {
  const fetched: string[] = [];
  const page = {
    url: () => CHECKOUT,
    evaluate: async (fn: () => unknown) => {
      if (hang) return new Promise(() => undefined);
      const g = globalThis as unknown as {
        location: unknown;
        window: unknown;
        fetch: unknown;
      };
      const prev = { location: g.location, window: g.window, fetch: g.fetch };
      g.location = new URL(CHECKOUT);
      g.window = { __reduxInitialState: { configurations: docs.configurations_subset } };
      g.fetch = async (input: RequestInfo | URL) => {
        const href = String(input);
        fetched.push(href);
        if (href.includes('/rest/transaction')) return jsonResponse(docs.transaction);
        if (href.includes('/rest/order/summary')) return jsonResponse(docs.order_summary_checkout);
        if (href.includes('/rest/activity/detail/meetingandregistrationdates/')) {
          return jsonResponse(docs.meeting_and_registration_dates);
        }
        if (href.includes('/rest/activity/detail/')) return jsonResponse(docs.activity_detail);
        throw new Error(`unexpected fetch ${href}`);
      };
      try {
        return await fn();
      } finally {
        g.location = prev.location;
        g.window = prev.window;
        g.fetch = prev.fetch;
      }
    },
  };
  return { page, fetched };
}

async function readCart(docs: Docs = cloneDocs()) {
  const { page, fetched } = activeNetPage(docs);
  const seen = await witnessCart(attached(page), {
    browserId: 'browser-1',
    registrationUrl: REGISTRATION,
    reported: CHECKOUT,
  });
  return { seen, fetched };
}

function compared(seen: Awaited<ReturnType<typeof witnessCart>>) {
  return compareCart(
    approved,
    {
      provider_course_id: seen.cart?.provider_course_id ?? null,
      session_label: seen.cart?.session_label ?? null,
      session_date: seen.cart?.session_date ?? null,
      session_time: seen.cart?.session_time ?? null,
      participant_first_name: seen.cart?.participant_first_name ?? null,
      line_count: seen.cart?.line_count ?? null,
      quantity: seen.cart?.quantity ?? null,
      totalCents: seen.totalCents,
      taxCents: seen.taxCents,
      feesCents: seen.feesCents,
      currency: seen.currency,
    },
    who,
    'final',
  );
}

describe('ActiveNet cart witness', () => {
  it('reads the checkout cart from same-origin REST and matches the approved session', async () => {
    const { seen, fetched } = await readCart();
    expect(seen.host).toBe('payee_host');
    expect(seen.treeRead).toBe(true);
    expect(seen.cart).toEqual({
      provider_course_id: '205038',
      session_label: 'Gymnastics - Beginner',
      session_date: '2027-01-05',
      session_time: '18:45',
      participant_first_name: 'Ada',
      line_count: 1,
      quantity: 1,
    });
    expect(seen.totalCents).toBe(6210);
    expect(seen.taxCents).toBe(0);
    expect(seen.feesCents).toBe(0);
    expect(seen.currency).toBe('cad');
    expect(compared(seen)).toEqual([]);
    expect(fetched.some((href) => href.includes('/toronto/rest/transaction'))).toBe(true);
    expect(fetched.some((href) => href.includes('/toronto/rest/order/summary'))).toBe(true);
    expect(fetched.some((href) => href.includes('/rest/activity/detail/205038'))).toBe(true);
    expect(JSON.stringify(seen)).not.toMatch(/Broadview|416555|aloha\+|villagehale|newcart/i);
  });

  it('stops a wrong course', async () => {
    const docs = cloneDocs();
    const tx = docs.transaction as {
      body: { participants: Array<{ transactions: Array<{ item_id: number }> }> };
    };
    const line = tx.body.participants[0]?.transactions[0];
    if (!line) throw new Error('fixture cart line');
    line.item_id = 999001;
    const named = docs.transaction as {
      body: {
        participants: Array<{ transactions: Array<{ item_name: string; description: string }> }>;
      };
    };
    const namedLine = named.body.participants[0]?.transactions[0];
    if (!namedLine) throw new Error('fixture cart line');
    namedLine.item_name = 'Chess - Beginner';
    namedLine.description = 'Chess - Beginner - 999002';
    const detail = docs.activity_detail as {
      body: { detail: { activity_id: number; activity_number: string; activity_name: string } };
    };
    detail.body.detail.activity_id = 999001;
    detail.body.detail.activity_number = '999002';
    detail.body.detail.activity_name = 'Chess - Beginner';
    const meeting = docs.meeting_and_registration_dates as {
      body: { meeting_and_registration_dates: { activity_id: number } };
    };
    meeting.body.meeting_and_registration_dates.activity_id = 999001;
    const { seen } = await readCart(docs);
    expect(compared(seen)).toContain('session');
  });

  it('stops a wrong date', async () => {
    const docs = cloneDocs();
    const meeting = docs.meeting_and_registration_dates as {
      body: {
        meeting_and_registration_dates: {
          activity_patterns: Array<{ beginning_date: string; ending_date: string }>;
        };
      };
    };
    const pattern = meeting.body.meeting_and_registration_dates.activity_patterns[0];
    if (!pattern) throw new Error('fixture meeting pattern');
    pattern.beginning_date = '2027-01-12';
    pattern.ending_date = '2027-03-09';
    const { seen } = await readCart(docs);
    expect(compared(seen)).toContain('session');
  });

  it('stops a wrong child', async () => {
    const docs = cloneDocs();
    const tx = docs.transaction as { body: { participants: Array<{ first_name: string }> } };
    const participant = tx.body.participants[0];
    if (!participant) throw new Error('fixture participant');
    participant.first_name = 'Grace';
    const { seen } = await readCart(docs);
    expect(compared(seen)).toContain('kid');
  });

  it('stops a wrong total', async () => {
    const docs = cloneDocs();
    const summary = docs.order_summary_checkout as {
      body: { order_summary: { total_charges: number; due_now: number } };
    };
    summary.body.order_summary.total_charges = 99;
    summary.body.order_summary.due_now = 99;
    const { seen } = await readCart(docs);
    expect(compared(seen)).toContain('price');
  });

  it('stops two cart lines', async () => {
    const docs = cloneDocs();
    const tx = docs.transaction as {
      body: { participants: Array<{ transactions: unknown[] }> };
    };
    const participant = tx.body.participants[0];
    if (!participant?.transactions[0]) throw new Error('fixture cart line');
    participant.transactions.push(structuredClone(participant.transactions[0]));
    const summary = docs.order_summary_checkout as {
      body: { order_summary: { cart_count: number } };
    };
    summary.body.order_summary.cart_count = 2;
    const { seen } = await readCart(docs);
    expect(compared(seen).length).toBeGreaterThan(0);
  });

  it('stops a timed-out session', async () => {
    vi.useFakeTimers();
    try {
      const { page } = activeNetPage(cloneDocs(), true);
      const pending = witnessCart(attached(page), {
        browserId: 'browser-1',
        registrationUrl: REGISTRATION,
        reported: CHECKOUT,
      });
      await vi.advanceTimersByTimeAsync(PAGE_WITNESS_DEADLINE_MS);
      const seen = await pending;
      expect(seen.host).toBe('timeout');
      expect(seen.cart).toBeNull();
      expect(compared(seen)).toEqual(['unread']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves date and time unread when the activity has several meeting patterns', async () => {
    const docs = cloneDocs();
    const meeting = docs.meeting_and_registration_dates as {
      body: {
        meeting_and_registration_dates: {
          activity_patterns: unknown[];
        };
      };
    };
    meeting.body.meeting_and_registration_dates.activity_patterns.push({
      beginning_date: '2027-01-06',
      ending_date: '2027-03-03',
      exception_dates: [],
      pattern_dates: [{ weekdays: 'Wed', starting_time: '17:00:00', ending_time: '18:00:00' }],
    });
    const { seen } = await readCart(docs);
    expect(seen.cart?.session_date).toBeNull();
    expect(seen.cart?.session_time).toBeNull();
    expect(compared(seen)).toContain('unread');
  });

  it('keeps the accessibility-tree reader for a non-ActiveNet host', async () => {
    const seen = await witnessCart(
      attached({
        url: () => 'https://register.example-rec.test/class',
        evaluate: async () => {
          throw new Error('evaluate must not run off ActiveNet');
        },
        accessibility: { snapshot: async () => null },
      }),
      {
        browserId: 'browser-1',
        registrationUrl: 'https://register.example-rec.test/class',
        reported: null,
      },
    );
    expect(seen).toMatchObject({ host: 'payee_host', treeRead: true, cart: null });
  });
});
