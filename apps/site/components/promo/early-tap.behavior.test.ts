// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { type Root, hydrateRoot } from 'react-dom/client';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ATTRIBUTION_STORAGE_KEY } from '~/lib/analytics/attribution';
import { SOURCE_CODE_STORAGE_KEY, readFirstTouchSourceCode } from '~/lib/analytics/source-code';
import { TAP_READY_ATTRIBUTE } from '~/lib/billing/checkout-client';
import { checkoutTapFromRequest } from '~/lib/billing/checkout-tap';
import { attributionFromCheckoutUrl } from '~/lib/billing/direct-checkout';
import { CONSENT_STORAGE_KEY, resetConsentDocumentState } from '~/lib/site/consent';
import { EarlyTapScript } from './early-tap-script';
import { type FoundingCheckoutLinkProps, pricingCheckoutQuery } from './founding-checkout-button';
import { FoundingCheckoutLink } from './founding-checkout-link';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FLAG = 'CHECKOUT_NEEDS_TAP_ENABLED';
const ORIGIN = 'https://www.villagehale.com';
const NOW = new Date('2026-11-30T18:00:00.000Z');

interface Posted {
  method: string;
  action: string;
  seen: boolean;
  target: string;
  fields: Record<string, string>;
}

let posted: Posted[];
let roots: Root[];
let listeners: Parameters<typeof window.addEventListener>[];

function link(plan: 'plus' | 'max') {
  const props = {
    placement: 'pricing_plus',
    phase: 'holiday',
    currency: 'CAD',
    plan,
    className: 'hs-btn-primary',
  } as FoundingCheckoutLinkProps;
  return createElement(FoundingCheckoutLink, props, createElement('span', null, 'Get it'));
}

/** What a browser runs while it reads the page, before any script file. */
function runHeadScript(): void {
  const html = renderToStaticMarkup(createElement(EarlyTapScript));
  const code = /^<script>([\s\S]+)<\/script>$/.exec(html)?.[1];
  if (!code) throw new Error('the head script is inline');
  const added = vi.spyOn(window, 'addEventListener');
  new Function(code)();
  listeners = [...added.mock.calls];
  added.mockRestore();
}

/** The button as the server drew it. React has not been there. */
function draw(plan: 'plus' | 'max'): { container: HTMLElement; button: HTMLAnchorElement } {
  const container = document.createElement('div');
  container.innerHTML = renderToString(link(plan));
  document.body.appendChild(container);
  const button = container.querySelector('a');
  if (!button) throw new Error('the sale button is an anchor');
  return { container, button };
}

async function hydrate(container: HTMLElement, plan: 'plus' | 'max'): Promise<void> {
  await act(async () => {
    roots.push(hydrateRoot(container, link(plan)));
  });
}

/** True when the browser is left to follow the link, which is a GET. */
async function tap(target: EventTarget): Promise<boolean> {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true });
  let left: boolean | null = null;
  // Read after the page's own handlers, then keep happy-dom from navigating.
  const last = () => {
    left = !event.defaultPrevented;
    event.preventDefault();
  };
  window.addEventListener('click', last);
  await act(async () => {
    target.dispatchEvent(event);
    await Promise.resolve();
  });
  window.removeEventListener('click', last);
  return left ?? !event.defaultPrevented;
}

const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** What the checkout route reads out of that form post. */
function accepted({ action, fields }: Posted) {
  return checkoutTapFromRequest(
    new Request(`${ORIGIN}${action}`, { method: 'POST', body: `${new URLSearchParams(fields)}` }),
  );
}

beforeEach(() => {
  posted = [];
  roots = [];
  listeners = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubEnv(FLAG, 'true');
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (
    this: HTMLFormElement,
  ) {
    const inputs = Array.from(this.querySelectorAll('input'));
    posted.push({
      method: this.method.toLowerCase(),
      action: this.getAttribute('action') ?? '',
      seen: !this.hidden || inputs.some((input) => input.type !== 'hidden'),
      target: this.target,
      fields: Object.fromEntries(inputs.map((input) => [input.name, input.value])),
    });
  });
});

afterEach(async () => {
  for (const args of listeners) window.removeEventListener(...args);
  window.dispatchEvent(new Event('pagehide'));
  await act(async () => {
    for (const root of roots) root.unmount();
  });
  document.body.replaceChildren();
  (window as Window & { fbq?: unknown }).fbq = undefined;
  localStorage.clear();
  sessionStorage.clear();
  window.name = '';
  for (const cookie of document.cookie.split('; ')) {
    document.cookie = `${cookie}; expires=${new Date(0).toUTCString()}`;
  }
  resetConsentDocumentState();
  window.history.replaceState(null, '', '/');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('a tap on a sale button React has not hydrated', () => {
  it('follows the link when nothing answers it', async () => {
    expect(await tap(draw('plus').button)).toBe(true);
    expect(posted).toEqual([]);
  });

  it.each(['plus', 'max'] as const)('is one POST the route takes as a tap (%s)', async (plan) => {
    runHeadScript();
    const { button } = draw(plan);
    expect(await tap(button.firstElementChild as Element)).toBe(false);
    expect(posted).toHaveLength(1);
    const sent = posted[0] as Posted;
    expect(sent).toMatchObject({
      method: 'post',
      action: `/api/checkout?tier=${plan}`,
      seen: false,
      target: '',
    });
    expect(Object.keys(sent.fields)).toEqual(['tap', 'early']);
    expect(await accepted(sent)).toEqual({
      idempotencyKey: `pricing_checkout_${sent.fields.tap}`,
      atMs: NOW.getTime(),
      ids: null,
      early: true,
    });
  });

  it('has an id of its own, for two visitors who tap in the same millisecond too', async () => {
    runHeadScript();
    const { button } = draw('plus');
    const ids = new Set<string | undefined>();
    for (let i = 0; i < 5; i++) {
      await tap(button);
      ids.add(posted.at(-1)?.fields.tap);
      window.dispatchEvent(new Event('pagehide'));
    }
    expect(ids.size).toBe(5);
  });

  it('carries the ad that brought the visitor, the Preview country, and nothing else of the address', async () => {
    window.history.replaceState(
      null,
      '',
      `/pricing?tier=max&utm_source=chatgpt&utm_campaign=${encodeURIComponent('a b&tier=max')}&gclid=Gc-1&fbclid=Fb&msclkid=Ms&country=US&source_code=card-1&s=join-${'a'.repeat(32)}&session_id=cs_live_1&tap=1#faq`,
    );
    runHeadScript();
    await tap(draw('plus').button);
    const url = new URL(posted[0]?.action ?? '', ORIGIN);
    expect([...url.searchParams]).toEqual([
      ['tier', 'plus'],
      ['utm_source', 'chatgpt'],
      ['utm_campaign', 'a b&tier=max'],
      ['gclid', 'Gc-1'],
      ['fbclid', 'Fb'],
      ['msclkid', 'Ms'],
      ['country', 'US'],
    ]);
    expect(attributionFromCheckoutUrl(url)).toEqual({
      utm_source: 'chatgpt',
      utm_campaign: 'a b&tier=max',
      gclid: 'Gc-1',
      fbclid: 'Fb',
      msclkid: 'Ms',
    });
    expect(posted[0]?.action).not.toContain('#');
  });

  it('carries the first-touch ad of a visitor who came to /pricing from the homepage', async () => {
    // The homepage stored the ad; /pricing's own address has none of it.
    sessionStorage.setItem(
      ATTRIBUTION_STORAGE_KEY,
      'utm_source=meta&utm_medium=paid&utm_campaign=cm-hol&utm_content=52587702881183&fbclid=Fb-1',
    );
    window.history.replaceState(null, '', '/pricing?utm_source=later&country=US');
    runHeadScript();
    const { container, button } = draw('max');
    await tap(button);
    window.dispatchEvent(new Event('pagehide'));
    await hydrate(container, 'max');
    await tap(button);
    const [early, hydrated] = posted.map((sent) => new URL(sent.action, ORIGIN));
    expect(attributionFromCheckoutUrl(early as URL)).toEqual({
      utm_source: 'meta',
      utm_medium: 'paid',
      utm_campaign: 'cm-hol',
      utm_content: '52587702881183',
      fbclid: 'Fb-1',
    });
    expect(early?.searchParams.get('country')).toBe('US');
    // The hydrated button credits the same first touch.
    expect(attributionFromCheckoutUrl(hydrated as URL)).toEqual(
      attributionFromCheckoutUrl(early as URL),
    );
  });

  const JOIN_TAG = `join-${'a0'.repeat(16)}`;

  it.each<[address: string, stored: string | null, credited: string | undefined]>([
    ['?s=noahtest', null, 'noahtest'],
    ['?s=CR02', null, 'cr02'],
    ['?code=eemf', null, 'eemf'],
    ['?code=nicole', null, 'nicole'],
    ['?code=familyfun', null, 'familyfun'],
    ['?code=CR02', null, 'cr02'],
    [`?code=${'a'.repeat(20)}`, null, undefined],
    [`?code=${'a'.repeat(36)}`, null, undefined],
    ['?code=constructor', null, undefined],
    ['?code=__proto__', null, undefined],
    ['?utm_source=x&s=earlyon-richmondhill&gclid=G', null, 'earlyon-richmondhill'],
    ['?src=poster-one', null, 'poster-one'],
    ['?src=poster-one&s=card-one', null, 'card-one'],
    ['?s=Not%20A%20Card&src=poster-one', null, 'poster-one'],
    ['?utm_source=poster&utm_campaign=swim-fair', null, 'swim-fair'],
    ['?utm_source=instagram&utm_campaign=swim-fair', null, undefined],
    ['?s=one&s=two', null, 'one'],
    [`?s=${'a'.repeat(48)}`, null, 'a'.repeat(48)],
    [`?s=${'a'.repeat(49)}`, null, undefined],
    ['?s=%20noahtest', null, undefined],
    ['?s=', null, undefined],
    ['', null, undefined],
    ['?source_code=card-one', null, undefined],
    [`?s=${JOIN_TAG}`, null, undefined],
    [`?s=${JOIN_TAG}&src=poster-one`, null, undefined],
    ['', 'first-card', 'first-card'],
    ['?s=second-card', 'first-card', 'first-card'],
    ['?s=second-card', '<b>', 'second-card'],
    ['?s=second-card', JOIN_TAG, undefined],
  ])(
    'credits the card the hydrated button credits (%s, stored %s)',
    async (address, stored, credited) => {
      window.history.replaceState(null, '', `/pricing${address}`);
      if (stored !== null) sessionStorage.setItem(SOURCE_CODE_STORAGE_KEY, stored);
      runHeadScript();
      await tap(draw('max').button);
      const early = new URL(posted[0]?.action ?? '', ORIGIN);
      expect(early.searchParams.getAll('source_code')).toEqual(credited ? [credited] : []);
      expect(attributionFromCheckoutUrl(early).source_code).toBe(credited);

      const hydrated = pricingCheckoutQuery({
        stored: null,
        search: address,
        sourceCode: readFirstTouchSourceCode(address, sessionStorage),
      });
      expect(new URLSearchParams(hydrated).get('source_code') ?? undefined).toBe(credited);
    },
  );

  it('credits the card in the address when the browser refuses storage', async () => {
    window.history.replaceState(null, '', '/pricing?s=noahtest');
    runHeadScript();
    const { button } = draw('plus');
    const storage = vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('refused', 'SecurityError');
    });
    await tap(button);
    storage.mockRestore();
    expect(posted.map(({ action }) => action)).toEqual([
      '/api/checkout?tier=plus&source_code=noahtest',
    ]);
  });

  it('cleans what it carries as the hydrated button does', async () => {
    const search = new URLSearchParams({
      utm_source: '  chatgpt ',
      utm_term: 'https://elsewhere.example/?t=1',
      utm_content: 'someone@example.com',
      utm_campaign: 'x'.repeat(300),
      gclid: '<b>',
    });
    window.history.replaceState(null, '', `/pricing?${search}`);
    runHeadScript();
    const { container, button } = draw('plus');
    await tap(button);
    window.dispatchEvent(new Event('pagehide'));
    await hydrate(container, 'plus');
    await tap(button);
    const [early, hydrated] = posted.map((sent) => new URL(sent.action, ORIGIN).searchParams);
    expect(Object.fromEntries(early ?? [])).toEqual({
      tier: 'plus',
      utm_source: 'chatgpt',
      utm_campaign: 'x'.repeat(200),
    });
    expect([...(early ?? [])]).toEqual([...(hydrated ?? [])]);
  });

  it('sends the same request again when the address has changed meanwhile', async () => {
    window.history.replaceState(null, '', '/pricing?utm_source=chatgpt');
    runHeadScript();
    const { button } = draw('plus');
    await tap(button);
    window.history.replaceState(null, '', '/pricing');
    wait(5_000);
    await tap(button);
    expect(posted).toHaveLength(2);
    expect(posted[1]).toEqual(posted[0]);
  });

  it('is one post when doubled, the same tap after a slow wait, and a new one after leaving', async () => {
    runHeadScript();
    const { button } = draw('plus');
    await tap(button);
    wait(1_999);
    expect(await tap(button)).toBe(false);
    expect(posted).toHaveLength(1);
    wait(1);
    expect(await tap(button)).toBe(false);
    expect(posted).toHaveLength(2);
    wait(1_999);
    expect(await tap(button)).toBe(false);
    expect(posted).toHaveLength(2);
    expect(posted[1]).toEqual(posted[0]);

    window.dispatchEvent(new Event('pagehide'));
    await tap(button);
    expect(posted).toHaveLength(3);
    expect(posted[2]?.fields.tap).not.toBe(posted[0]?.fields.tap);
  });

  it('is the same tap on either button of one plan, and its own on the other plan', async () => {
    runHeadScript();
    const top = draw('max').button;
    const tier = draw('max').button;
    const plus = draw('plus').button;
    await tap(top);
    wait(5_000);
    await tap(tier);
    await tap(plus);
    expect(posted.map((sent) => sent.action)).toEqual([
      '/api/checkout?tier=max',
      '/api/checkout?tier=max',
      '/api/checkout?tier=plus',
    ]);
    expect(posted[1]?.fields.tap).toBe(posted[0]?.fields.tap);
    expect(posted[2]?.fields.tap).not.toBe(posted[0]?.fields.tap);
  });
});

describe('a sale button React has hydrated', () => {
  it('answers its own tap, once', async () => {
    runHeadScript();
    const { container, button } = draw('plus');
    expect(button.hasAttribute(TAP_READY_ATTRIBUTE)).toBe(false);
    await hydrate(container, 'plus');
    expect(button.hasAttribute(TAP_READY_ATTRIBUTE)).toBe(true);
    const script = vi.spyOn(Event.prototype, 'stopImmediatePropagation');
    expect(await tap(button)).toBe(false);
    expect(script).not.toHaveBeenCalled();
    expect(posted).toHaveLength(1);
    expect(await accepted(posted[0] as Posted)).not.toBeNull();
  });

  it('leaves a tap the script already sent to the script', async () => {
    runHeadScript();
    const { container, button } = draw('plus');
    await tap(button);
    await hydrate(container, 'plus');
    wait(500);
    await tap(button);
    expect(posted).toHaveLength(1);
    wait(3_000);
    await tap(button);
    expect(posted).toHaveLength(2);
    expect(posted[1]).toEqual(posted[0]);
  });

  it('leaves the other plan to the script too, so that the last plan tapped is the one that opens', async () => {
    localStorage.setItem(CONSENT_STORAGE_KEY, 'granted');
    const pixel = vi.fn();
    (window as Window & { fbq?: unknown }).fbq = pixel;
    const fetchImpl = vi.fn(async () => Response.json({}));
    vi.stubGlobal('fetch', fetchImpl);
    runHeadScript();
    const plus = draw('plus');
    const max = draw('max');
    await tap(plus.button);
    await hydrate(plus.container, 'plus');
    await hydrate(max.container, 'max');
    await tap(max.button);
    expect(posted.map((sent) => sent.action)).toEqual([
      '/api/checkout?tier=plus',
      '/api/checkout?tier=max',
    ]);
    expect(posted[1]?.fields.tap).not.toBe(posted[0]?.fields.tap);
    // A fetch would not stop the form post that is on its way, and Plus would open.
    expect(fetchImpl).not.toHaveBeenCalled();

    window.dispatchEvent(new Event('pagehide'));
    await tap(max.button);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('the head script', () => {
  it('leaves every other click alone', async () => {
    runHeadScript();
    document.body.innerHTML = '<a id="about" href="/about">About</a><p id="text">x</p>';
    expect(await tap(document.getElementById('about') as Element)).toBe(true);
    expect(await tap(document.getElementById('text') as Element)).toBe(true);
    const errors = vi.fn();
    window.addEventListener('error', errors);
    expect(await tap(document)).toBe(true);
    expect(await tap(window)).toBe(true);
    window.removeEventListener('error', errors);
    expect(errors).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });

  it('writes nothing to the device', async () => {
    const onTheDevice = () => ({
      local: { ...localStorage },
      session: { ...sessionStorage },
      cookie: document.cookie,
      name: window.name,
      address: window.location.href,
      entries: window.history.length,
    });
    const before = onTheDevice();
    runHeadScript();
    await tap(draw('plus').button);
    expect(posted).toHaveLength(1);
    expect(onTheDevice()).toEqual(before);

    // Positive control: each of them would have been seen.
    const writes = [
      () => localStorage.setItem('seen', '1'),
      () => sessionStorage.setItem('seen', '1'),
      () => {
        document.cookie = 'seen=1';
      },
      () => {
        window.name = 'seen';
      },
      () => window.history.replaceState(null, '', '/#seen'),
    ];
    let last = before;
    for (const write of writes) {
      write();
      expect(onTheDevice()).not.toEqual(last);
      last = onTheDevice();
    }
  });

  it.each([undefined, 'TRUE', 'true\n'])(
    'is in the page even while the flag is %j, so a link GET is not the checkout',
    async (value) => {
      vi.stubEnv(FLAG, value);
      expect(renderToStaticMarkup(createElement(EarlyTapScript))).toContain('form.submit');
      const { container, button } = draw('plus');
      await hydrate(container, 'plus');
      expect(button.hasAttribute(TAP_READY_ATTRIBUTE)).toBe(true);
    },
  );

  it('is in the head of every page', () => {
    const layout = readFileSync(join(import.meta.dirname, '../../app/[locale]/layout.tsx'), 'utf8');
    const head = /<head>([\s\S]*)<\/head>/.exec(layout)?.[1]?.replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
    expect(head).toContain('<EarlyTapScript />');
  });
});
