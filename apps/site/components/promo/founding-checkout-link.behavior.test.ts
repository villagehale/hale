// @vitest-environment happy-dom
import { checkoutEventId } from '@hale/types';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONSENT_STORAGE_KEY, resetConsentDocumentState } from '~/lib/site/consent';
import type { FoundingCheckoutLinkProps } from './founding-checkout-button';
import { FoundingCheckoutLink } from './founding-checkout-link';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FLAG = 'CHECKOUT_NEEDS_TAP_ENABLED';
const STRIPE = 'https://checkout.stripe.com/c/pay/cs_test_1';

interface Posted {
  method: string;
  tier: string | null;
  params: URLSearchParams;
  tap: string | null;
}

let posted: Posted[];
let assigned: string[];
let roots: Array<{ unmount: () => void }>;

function link(plan: 'plus' | 'max') {
  const props = {
    placement: 'pricing_plus',
    phase: 'holiday',
    currency: 'CAD',
    plan,
    className: 'hs-btn-primary',
  } as FoundingCheckoutLinkProps;
  return createElement(FoundingCheckoutLink, props, 'Get it');
}

async function mount(plan: 'plus' | 'max'): Promise<HTMLAnchorElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(link(plan)));
  const anchor = container.querySelector('a');
  if (!anchor) throw new Error('the sale button is an anchor');
  return anchor;
}

/** True when the browser is left to follow the link itself. */
async function tap(anchor: HTMLAnchorElement): Promise<boolean> {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true });
  // Read after React's handler, then stop happy-dom from navigating.
  let followed = true;
  const after = (e: Event) => {
    followed = !e.defaultPrevented;
    e.preventDefault();
  };
  window.addEventListener('click', after, { once: true });
  await act(async () => {
    anchor.dispatchEvent(event);
    await Promise.resolve();
  });
  return followed;
}

function consented() {
  localStorage.setItem(CONSENT_STORAGE_KEY, 'granted');
  const fbq = vi.fn();
  (window as Window & { fbq?: unknown }).fbq = fbq;
  return fbq;
}

const session = (id = 'cs_test_1') =>
  Response.json({
    url: `https://checkout.stripe.com/c/pay/${id}`,
    sessionId: id,
    value: 59,
    currency: 'CAD',
  });

beforeEach(() => {
  posted = [];
  assigned = [];
  roots = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-30T18:00:00.000Z'));
  vi.stubEnv(FLAG, 'true');
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (
    this: HTMLFormElement,
  ) {
    const url = new URL(this.getAttribute('action') ?? '', 'https://www.villagehale.com');
    expect(url.pathname).toBe('/api/checkout');
    posted.push({
      method: this.method.toLowerCase(),
      tier: url.searchParams.get('tier'),
      params: url.searchParams,
      tap: this.querySelector<HTMLInputElement>('input[name="tap"]')?.value ?? null,
    });
  });
  vi.spyOn(window.location, 'assign').mockImplementation((url) => {
    assigned.push(String(url));
  });
});

afterEach(async () => {
  window.dispatchEvent(new Event('pagehide'));
  await act(async () => {
    for (const root of roots) root.unmount();
  });
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.lang = 'en';
  document.body.replaceChildren();
  (window as Window & { fbq?: unknown }).fbq = undefined;
  resetConsentDocumentState();
  window.history.replaceState(null, '', '/');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('the sale button', () => {
  it('renders the same anchor with the flag on and off', () => {
    const on = renderToStaticMarkup(link('plus'));
    vi.stubEnv(FLAG, undefined);
    expect(on).toBe(
      '<a href="/api/checkout?tier=plus" rel="nofollow" class="hs-btn-primary" data-cta="promo_cta_click" data-cta-placement="pricing_plus">Get it</a>',
    );
    expect(renderToStaticMarkup(link('plus'))).toBe(on);
  });

  it('posts a tap without consent, with the attribution and no link followed', async () => {
    window.history.replaceState(null, '', '/pricing?utm_source=meta&fbclid=Face');
    expect(await tap(await mount('plus'))).toBe(false);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ method: 'post', tier: 'plus' });
    expect(posted[0]?.params.get('utm_source')).toBe('meta');
    expect(posted[0]?.params.get('fbclid')).toBe('Face');
    expect(posted[0]?.tap).toMatch(/^\d{13}[0-9a-f]{32}$/);
    expect(assigned).toEqual([]);
  });

  it('posts once for a double tap and shows that checkout is opening', async () => {
    document.documentElement.lang = 'en';
    const anchor = await mount('plus');
    await tap(anchor);
    expect(anchor.getAttribute('aria-busy')).toBe('true');
    expect(anchor.getAttribute('data-opening')).toBe('true');
    expect(anchor.textContent).toContain('Opening checkout…');
    vi.setSystemTime(Date.now() + 400);
    expect(await tap(anchor)).toBe(false);
    expect(posted).toHaveLength(1);
  });

  it('names the wait in the page language', async () => {
    document.documentElement.lang = 'fr';
    const french = await mount('plus');
    await tap(french);
    expect(french.textContent).toContain('On ouvre le paiement…');
    document.documentElement.lang = 'zh';
    vi.setSystemTime(Date.now() + 2_500);
    const chinese = await mount('max');
    await tap(chinese);
    expect(chinese.textContent).toContain('正在打开付款…');
  });

  it('clears the spinner when a restored page comes back, and after eight seconds', async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-30T18:00:00.000Z'));
    const anchor = await mount('plus');
    await tap(anchor);
    expect(anchor.textContent).toContain('Opening checkout…');
    const restored = new Event('pageshow');
    Object.defineProperty(restored, 'persisted', { value: true });
    await act(async () => {
      window.dispatchEvent(restored);
    });
    expect(anchor.textContent).toBe('Get it');
    expect(anchor.hasAttribute('data-opening')).toBe(false);

    await tap(anchor);
    expect(anchor.textContent).toContain('Opening checkout…');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(anchor.textContent).toBe('Get it');
    expect(anchor.hasAttribute('aria-busy')).toBe(false);
  });

  it('posts the same tap again when the visitor taps after a slow wait, and a new one after leaving', async () => {
    const anchor = await mount('plus');
    await tap(anchor);
    vi.setSystemTime(Date.now() + 5_000);
    await tap(anchor);
    expect(posted).toHaveLength(2);
    expect(posted[1]?.tap).toBe(posted[0]?.tap);

    window.dispatchEvent(new Event('pagehide'));
    await tap(anchor);
    expect(posted).toHaveLength(3);
    expect(posted[2]?.tap).not.toBe(posted[0]?.tap);
  });

  it('gives each plan its own tap', async () => {
    await tap(await mount('plus'));
    await tap(await mount('max'));
    expect(posted.map((sent) => sent.tier)).toEqual(['plus', 'max']);
    expect(posted[1]?.tap).not.toBe(posted[0]?.tap);
  });

  it('with consent, posts one JSON request, fires InitiateCheckout with its id, and opens Stripe', async () => {
    const fbq = consented();
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => session());
    vi.stubGlobal('fetch', fetchImpl);
    const anchor = await mount('plus');
    expect(await tap(anchor)).toBe(false);
    await vi.waitFor(() => expect(assigned).toEqual([STRIPE]));
    await tap(anchor);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const init = fetchImpl.mock.calls[0]?.[1];
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('x-hale-checkout')).toBe('json');
    expect(new URLSearchParams(String(init?.body)).get('tap')).toMatch(/^\d{13}[0-9a-f]{32}$/);
    expect(fbq.mock.calls).toEqual([
      [
        'track',
        'InitiateCheckout',
        { value: 59, currency: 'CAD' },
        { eventID: checkoutEventId('cs_test_1') },
      ],
    ]);
    expect(posted).toEqual([]);
  });

  it('asks for no JSON and fires no pixel once measurement is turned off, with fbq still loaded', async () => {
    const fbq = consented();
    localStorage.setItem(CONSENT_STORAGE_KEY, 'denied');
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => session());
    vi.stubGlobal('fetch', fetchImpl);
    await tap(await mount('plus'));
    expect(posted).toHaveLength(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(fbq).not.toHaveBeenCalled();
  });

  it('a second tap on a slow answer drops that answer and posts the same tap', async () => {
    const fbq = consented();
    let answer: (res: Response) => void = () => undefined;
    const fetchImpl = vi.fn(
      (_url: string, _init: RequestInit) =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchImpl);
    const anchor = await mount('plus');
    await tap(anchor);
    const init = fetchImpl.mock.calls[0]?.[1];
    vi.setSystemTime(Date.now() + 3_000);
    await tap(anchor);
    expect(init?.signal?.aborted).toBe(true);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.tap).toBe(new URLSearchParams(String(init?.body)).get('tap'));

    answer(session());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(assigned).toEqual([]);
    expect(fbq).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('a lost response falls back to a post of the same tap', async () => {
    consented();
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit): Promise<Response> => {
      throw new TypeError('Failed to fetch');
    });
    vi.stubGlobal('fetch', fetchImpl);
    await tap(await mount('plus'));
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const sent = new URLSearchParams(String(fetchImpl.mock.calls[0]?.[1].body)).get('tap');
    expect(posted[0]).toMatchObject({ tier: 'plus', tap: sent });
    expect(assigned).toEqual([]);
  });

  it('follows the last plan tapped when the first one is still opening', async () => {
    const fbq = consented();
    let answerPlus: (res: Response) => void = () => undefined;
    const fetchImpl = vi.fn((url: string, _init: RequestInit) =>
      url.includes('tier=plus')
        ? new Promise<Response>((resolve) => {
            answerPlus = resolve;
          })
        : Promise.resolve(session('cs_test_max')),
    );
    vi.stubGlobal('fetch', fetchImpl);
    await tap(await mount('plus'));
    await tap(await mount('max'));
    await vi.waitFor(() => expect(assigned).toHaveLength(1));
    answerPlus(session('cs_test_plus'));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(assigned).toEqual(['https://checkout.stripe.com/c/pay/cs_test_max']);
    expect(fbq).toHaveBeenCalledTimes(1);
    expect(posted).toEqual([]);
  });

  it('posts a Family tap to plan=family, monthly with interval=monthly', async () => {
    const annual = createElement(
      FoundingCheckoutLink,
      {
        placement: 'pricing_family',
        phase: 'holiday',
        currency: 'CAD',
        plan: 'plus',
        family: true,
        interval: 'annual',
        className: 'hs-btn-primary',
      } as FoundingCheckoutLinkProps,
      'Get Family',
    );
    const monthly = createElement(
      FoundingCheckoutLink,
      {
        placement: 'pricing_family',
        phase: 'holiday',
        currency: 'CAD',
        plan: 'plus',
        family: true,
        interval: 'monthly',
        className: 'hs-btn-primary',
      } as FoundingCheckoutLinkProps,
      'Get Family monthly',
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(annual));
    const annualAnchor = container.querySelector('a');
    if (!annualAnchor) throw new Error('the Family button is an anchor');
    expect(annualAnchor.getAttribute('href')).toBe('/api/checkout?plan=family');
    await tap(annualAnchor);
    expect(posted[0]?.params.get('plan')).toBe('family');
    expect(posted[0]?.params.get('tier')).toBeNull();
    expect(posted[0]?.params.get('interval')).toBeNull();

    posted = [];
    await act(async () => root.unmount());
    const monthlyRoot = createRoot(container);
    roots.push(monthlyRoot);
    await act(async () => monthlyRoot.render(monthly));
    const monthlyAnchor = container.querySelector('a');
    if (!monthlyAnchor) throw new Error('the monthly Family button is an anchor');
    expect(monthlyAnchor.getAttribute('href')).toBe('/api/checkout?plan=family&interval=monthly');
    await tap(monthlyAnchor);
    expect(posted[0]?.params.get('plan')).toBe('family');
    expect(posted[0]?.params.get('interval')).toBe('monthly');
    expect(posted[0]?.params.get('tier')).toBeNull();
  });

  it('carries the Preview country so one machine can tap through to both prices', async () => {
    window.history.replaceState(null, '', '/pricing?country=US');
    await tap(await mount('plus'));
    expect(posted[0]?.params.get('country')).toBe('US');
  });

  it.each([undefined, 'TRUE', 'true\n'])(
    'posts a tap while the flag is %j, and does not follow the link',
    async (value) => {
      vi.stubEnv(FLAG, value);
      const anchor = await mount('plus');
      expect(await tap(anchor)).toBe(false);
      expect(posted).toHaveLength(1);
      expect(assigned).toEqual([]);
    },
  );
});
