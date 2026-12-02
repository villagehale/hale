import { createHash } from 'node:crypto';
import { cookies, headers } from 'next/headers';
import { NextRequest } from 'next/server';
import { type ReactElement, type ReactNode, isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import middleware from '../../../../middleware';
import CheckoutSuccessPage, { generateMetadata } from './page.js';

vi.mock('next/headers', () => ({ headers: vi.fn(), cookies: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const ID = 'cs_test_proof_page';
const REF = createHash('sha256').update(ID).digest('hex').slice(0, 32);
const NONCE = 'n'.repeat(43);
const PHONE = '+14165550100';

type Call = { url: string; proof: string | null; body: Record<string, unknown> | null };
let calls: Call[];

/** hale-web, answering as it does now: the phone and the view only for the right nonce. */
function haleWeb(over: Record<string, unknown> = {}, direct = true) {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : null;
    const header = new Headers(init.headers).get('x-hale-checkout-proof');
    calls.push({ url, proof: header, body });
    if (url.includes('/pricing-checkout/open')) {
      if (!direct) return Response.json({ direct: false, status: 'no_payment' }, { status: 400 });
      const proven = body.proof === NONCE;
      return Response.json({
        direct: true,
        bound: false,
        phone: proven ? PHONE : null,
        tier: 'plus',
        status: proven ? 'sent' : 'needs_phone',
      });
    }
    return Response.json({
      transactionId: ID,
      value: 59,
      currency: 'CAD',
      paid: true,
      tier: 'plus',
      ...(direct ? { direct: true } : {}),
      ...(header === NONCE ? { proven: true, ...over } : {}),
    });
  });
}

function cookieJar(value: string): void {
  vi.mocked(cookies).mockResolvedValue({ toString: () => value } as never);
}

beforeEach(() => {
  calls = [];
  vi.stubEnv('CHECKOUT_SUCCESS_STATES_ENABLED', 'true');
  vi.stubEnv('NEXT_PUBLIC_HALE_SMS_NUMBER', '+14165550199');
  vi.stubEnv('CONVERSIONS_API_ENABLED', 'true');
  vi.stubEnv('NEXT_PUBLIC_GOOGLE_ADS_CONVERSION_SEND_TO', 'AW-1/test');
  vi.stubEnv('NEXT_PUBLIC_META_PIXEL_ID', '1111111111111111');
  vi.mocked(headers).mockResolvedValue(new Headers() as never);
  cookieJar('');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function input(search: Record<string, string>) {
  return {
    params: Promise.resolve({ locale: 'en' as const }),
    searchParams: Promise.resolve(search),
  };
}

type Rendered = { name: string; props: Record<string, unknown> };

/** Every element the page renders, with CheckoutState (a server component) expanded. */
function rendered(node: ReactNode): Rendered[] {
  if (Array.isArray(node)) return node.flatMap(rendered);
  if (!isValidElement(node)) return [];
  const { type, props } = node as ReactElement<Record<string, unknown>>;
  const name = typeof type === 'function' ? type.name : String(type);
  const expanded =
    typeof type === 'function' && name === 'CheckoutState'
      ? rendered((type as (p: unknown) => ReactNode)(props))
      : [];
  return [{ name, props }, ...expanded, ...rendered(props.children as ReactNode)];
}

const PURCHASES = ['GooglePurchaseConversion', 'MetaPurchaseConversion'];

/** Every string any element was given, except the purchase id the ad tags report. */
function stringsOutsidePurchases(elements: Rendered[]): string {
  return elements
    .filter(({ name }) => !PURCHASES.includes(name))
    .map(({ props }) => JSON.stringify(props, (key, value) => (key === 'children' ? null : value)))
    .join('\n');
}

function purchaseIds(elements: Rendered[]): unknown[] {
  return elements
    .filter(({ name }) => PURCHASES.includes(name))
    .map(({ props }) => props.transactionId);
}

async function page(search: Record<string, string>) {
  return rendered(await CheckoutSuccessPage(input(search)));
}

describe('the clean success page', () => {
  it('gives the buyer’s own browser today’s page: the number filled in and the code sent', async () => {
    haleWeb();
    cookieJar(`hale_co_${REF}=${ID}.${NONCE}.`);
    const html = renderToStaticMarkup(await CheckoutSuccessPage(input({ checkout_ref: REF })));
    expect(html).toContain('We sent a code to this number.');
    expect(html).toContain(`value="${PHONE}"`);
    expect(html).toContain('Send again');
    expect(calls.filter(({ url }) => url.endsWith('/open'))).toHaveLength(1);
  });

  it.each([
    ['a direct checkout', true, {}],
    ['a family checkout still pending', false, { view: { state: 'pending' } }],
  ])('carries no cs_ and no nonce but the purchase id, on %s', async (_name, direct, over) => {
    haleWeb(over, direct);
    cookieJar(`hale_co_${REF}=${ID}.${NONCE}.`);
    const elements = await page({ checkout_ref: REF });
    const text = stringsOutsidePurchases(elements);
    expect(text).toContain(REF);
    expect(text).not.toContain('cs_');
    expect(text).not.toContain(NONCE);
    expect(purchaseIds(elements)).toEqual([ID, ID]);

    const html = renderToStaticMarkup(await CheckoutSuccessPage(input({ checkout_ref: REF })));
    expect(html).not.toContain('cs_');
    expect(html).not.toContain(NONCE);

    // Positive control: the same check sees an id handed to any other element.
    const leaked = [...elements, { name: 'PricingCheckoutVerify', props: { sessionId: ID } }];
    expect(stringsOutsidePurchases(leaked)).toContain('cs_');
  });

  it('reports the purchase only from a render hale-web proved', async () => {
    haleWeb();
    cookieJar(`hale_co_${REF}=${ID}..`);
    expect(purchaseIds(await page({ checkout_ref: REF }))).toEqual([]);
    cookieJar(`hale_co_${REF}=${ID}.${'x'.repeat(43)}.`);
    expect(purchaseIds(await page({ checkout_ref: REF }))).toEqual([]);
    cookieJar('');
    expect(purchaseIds(await page({ checkout_ref: REF }))).toEqual([]);
    cookieJar(`hale_co_${REF}=${ID}.${NONCE}.`);
    expect(purchaseIds(await page({ checkout_ref: REF }))).toEqual([ID, ID]);
  });

  it('reads the family state with the proof the return URL brought', async () => {
    haleWeb({ view: { state: 'plan_active', checkInDue: false } }, false);
    cookieJar(`hale_co_${REF}=${ID}..${NONCE}`);
    const html = renderToStaticMarkup(await CheckoutSuccessPage(input({ checkout_ref: REF })));
    expect(html).toContain('Keep texting Hale like you do now.');
    expect(calls[0]?.proof).toBe(NONCE);
    expect(calls.map(({ url }) => url).join()).not.toContain(NONCE);

    cookieJar(`hale_co_${REF}=${ID}..`);
    const unproven = renderToStaticMarkup(await CheckoutSuccessPage(input({ checkout_ref: REF })));
    expect(unproven).not.toContain('Keep texting Hale like you do now.');
    expect(unproven).toContain('You’re in.');
  });

  it('asks for the number, with no note and no number shown, when the cookie holds no proof', async () => {
    haleWeb();
    cookieJar(`hale_co_${REF}=${ID}..`);
    const elements = await page({ checkout_ref: REF });
    const form = elements.find(({ name }) => name === 'PricingCheckoutVerify');
    expect(form?.props).toMatchObject({ initialPhone: null, initialStatus: 'needs_phone' });
    const html = renderToStaticMarkup(await CheckoutSuccessPage(input({ checkout_ref: REF })));
    expect(html).toContain('Send a code to this number');
    expect(html).not.toContain('We sent a code to this number.');
    expect(html).not.toContain('send a code just now');
    expect(html).not.toContain(PHONE);
  });

  it('asks for the number from the ref alone in a browser that keeps no cookie', async () => {
    haleWeb();
    const html = renderToStaticMarkup(await CheckoutSuccessPage(input({ checkout_ref: REF })));
    expect(html).toContain('Send a code to this number');
    expect(html).not.toContain(PHONE);
    expect(calls.map(({ body }) => body)).toEqual([{ ref: REF }]);
  });

  it('shows the no-session page when the ref names no direct payment', async () => {
    haleWeb({}, false);
    const html = renderToStaticMarkup(await CheckoutSuccessPage(input({ checkout_ref: REF })));
    expect(html).toContain('We couldn’t find a finished payment here.');
    vi.stubEnv('CHECKOUT_SUCCESS_STATES_ENABLED', undefined);
    const off = renderToStaticMarkup(await CheckoutSuccessPage(input({ checkout_ref: REF })));
    expect(off).toContain('This page confirms a payment after Stripe has taken it.');
  });

  it('ignores a session_id in the query: no facts, no open, the no-session page', async () => {
    haleWeb();
    cookieJar(`hale_co_${REF}=${ID}.${NONCE}.`);
    const html = renderToStaticMarkup(await CheckoutSuccessPage(input({ session_id: ID })));
    expect(html).toContain('We couldn’t find a finished payment here.');
    expect(calls).toEqual([]);
  });

  it('reads the facts for its metadata and never opens the checkout there', async () => {
    haleWeb();
    cookieJar(`hale_co_${REF}=${ID}.${NONCE}.`);
    const meta = await generateMetadata(input({ checkout_ref: REF }));
    expect(meta.title).toBe('You’re in · Hale');
    expect(calls.map(({ url }) => url.includes('/checkout-session?'))).toEqual([true]);
    expect(JSON.stringify(meta)).not.toContain('cs_');
    calls = [];
    cookieJar('');
    await generateMetadata(input({ checkout_ref: REF }));
    expect(calls).toEqual([]);
  });
});

describe('a bot GET of the return URL', () => {
  it.each([
    ['keeps no cookies', false],
    ['keeps cookies', true],
  ])('that %s never shows a proof, so no text can leave', async (_name, keeps) => {
    haleWeb();
    const res = await middleware(
      new NextRequest(`https://www.villagehale.com/checkout/success?session_id=${ID}`),
    );
    const location = new URL(res.headers.get('location') ?? '');
    cookieJar(keeps ? (res.headers.getSetCookie()[0]?.split(';')[0] ?? '') : '');
    const search = Object.fromEntries(location.searchParams);
    await generateMetadata(input(search));
    const html = renderToStaticMarkup(await CheckoutSuccessPage(input(search)));

    expect(html).not.toContain(PHONE);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.proof).toBeNull();
      expect(call.body?.proof ?? null).toBeNull();
      expect(call.body?.phone).toBeUndefined();
      expect(call.url).not.toMatch(/\/pricing-checkout\/(code|verify)/);
    }
  });
});
