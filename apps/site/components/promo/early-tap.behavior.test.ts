// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { type Root, hydrateRoot } from 'react-dom/client';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TAP_READY_ATTRIBUTE } from '~/lib/billing/checkout-client';
import { checkoutTapFromRequest } from '~/lib/billing/checkout-tap';
import { attributionFromCheckoutUrl } from '~/lib/billing/direct-checkout';
import { EarlyTapScript } from './early-tap-script';
import type { FoundingCheckoutLinkProps } from './founding-checkout-button';
import { FoundingCheckoutLink } from './founding-checkout-link';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FLAG = 'CHECKOUT_NEEDS_TAP_ENABLED';
const ORIGIN = 'https://www.villagehale.com';
const NOW = new Date('2026-11-30T18:00:00.000Z');

interface Posted {
  method: string;
  action: string;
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
  window.history.replaceState(null, '', '/');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
    expect(sent).toMatchObject({ method: 'post', action: `/api/checkout?tier=${plan}` });
    expect(await accepted(sent)).toEqual({
      idempotencyKey: `pricing_checkout_${sent.fields.tap}`,
      atMs: NOW.getTime(),
      ids: null,
    });
  });

  it('carries the ad that brought the visitor, the Preview country, and nothing else of the address', async () => {
    window.history.replaceState(
      null,
      '',
      `/pricing?tier=max&utm_source=chatgpt&utm_campaign=${encodeURIComponent('a b&tier=max')}&gclid=Gc-1&fbclid=Fb&msclkid=Ms&country=US&source_code=card-1&s=join-${'a'.repeat(32)}&session_id=cs_live_1&tap=1`,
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
    expect(Object.keys(posted[0]?.fields ?? {})).toEqual(['tap']);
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

  it('takes the other plan, and takes this one again once the visitor has left', async () => {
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
    window.dispatchEvent(new Event('pagehide'));
    const script = vi.spyOn(Event.prototype, 'stopImmediatePropagation');
    await tap(plus.button);
    expect(script).not.toHaveBeenCalled();
    expect(new Set(posted.map((sent) => sent.fields.tap)).size).toBe(3);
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
    const written = vi.spyOn(Storage.prototype, 'setItem');
    const cookie = vi.spyOn(document, 'cookie', 'set');
    const history = [
      vi.spyOn(window.history, 'pushState'),
      vi.spyOn(window.history, 'replaceState'),
    ];
    runHeadScript();
    await tap(draw('plus').button);
    expect(posted).toHaveLength(1);
    expect(written).not.toHaveBeenCalled();
    expect(cookie).not.toHaveBeenCalled();
    for (const spy of history) expect(spy).not.toHaveBeenCalled();
  });

  it.each([undefined, 'TRUE', 'true\n'])('is not there while the flag is %j', async (value) => {
    vi.stubEnv(FLAG, value);
    expect(renderToStaticMarkup(createElement(EarlyTapScript))).toBe('');
    const { container, button } = draw('plus');
    await hydrate(container, 'plus');
    expect(button.hasAttribute(TAP_READY_ATTRIBUTE)).toBe(false);
  });

  it('is in the head of every page', () => {
    const layout = readFileSync(join(import.meta.dirname, '../../app/[locale]/layout.tsx'), 'utf8');
    expect(/<head>([\s\S]*)<\/head>/.exec(layout)?.[1]).toContain('<EarlyTapScript />');
  });
});
