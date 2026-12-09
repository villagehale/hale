// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedesignPricing } from '~/components/redesign/pricing';
import type { Locale } from '~/i18n/routing';
import { PostHogProvider } from '~/lib/analytics/posthog-provider';
import { blackFridayPlanButton, resolveBlackFridayOffer } from '~/lib/promo/black-friday';
import { buildHolidayPromo } from '~/lib/promo/holiday';
import { promoTextStart } from '~/lib/promo/promo-copy';
import { CONSENT_STORAGE_KEY } from '~/lib/site/consent';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const posthog = vi.hoisted(() => {
  // Read when the provider is first imported.
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_key';
  process.env.NEXT_PUBLIC_POSTHOG_WEB_ENABLED = 'true';
  return {
    __loaded: true,
    capture: vi.fn(),
    register: vi.fn(),
    get_distinct_id: () => 'anon',
    sessionRecordingStarted: () => false,
  };
});
vi.mock('posthog-js', () => ({ default: posthog }));
vi.mock('next/navigation', () => ({ usePathname: () => '/pricing' }));

const offer = resolveBlackFridayOffer({
  now: new Date('2026-11-30T12:00:00.000Z'),
  country: 'CA',
  env: {
    HOLIDAY_PROMO_ENABLED: 'true',
    STRIPE_PRICE_BF_PLUS_ANNUAL_CAD: 'price_bf_plus_cad',
    STRIPE_PRICE_BF_MAX_ANNUAL_CAD: 'price_bf_max_cad',
  },
});
const promo = buildHolidayPromo('black_friday', 'CAD');
const plusLabel = (locale: Locale) =>
  blackFridayPlanButton(locale, 'plus', offer?.plus?.saleLabel ?? '');

let unmount: () => void;

async function visit(locale: Locale, consent: 'granted' | 'denied' = 'granted') {
  window.localStorage.setItem(CONSENT_STORAGE_KEY, consent);
  const page = createElement(RedesignPricing, {
    locale,
    smsNumber: '+14165550142',
    prefill: 'Hi Hale',
    promo,
    blackFriday: offer,
  });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  unmount = () => root.unmount();
  const props = { locale } as Parameters<typeof PostHogProvider>[0];
  await act(async () => root.render(createElement(PostHogProvider, props, page)));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  posthog.capture.mockClear();
  return container;
}

/** A tap on the deepest element, which is what a finger hits. Nothing navigates. */
async function tap(element: Element | null | undefined) {
  if (!element) throw new Error('the page has no such element');
  let deepest = element;
  while (deepest.lastElementChild) deepest = deepest.lastElementChild;
  window.addEventListener('click', (event) => event.preventDefault(), { once: true });
  await act(async () => {
    deepest.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

const taps = () =>
  posthog.capture.mock.calls.filter(([name]) => name === 'pricing_tap').map(([, props]) => props);

beforeEach(() => {
  vi.stubGlobal('fetch', async () => Response.json({}));
});

afterEach(async () => {
  await act(async () => unmount());
  document.body.innerHTML = '';
  window.localStorage.clear();
  posthog.capture.mockClear();
  vi.unstubAllGlobals();
});

describe.each(['en', 'fr', 'zh'] as const)('a tap on /pricing, %s', (locale) => {
  it('names a buy button with its words', async () => {
    const page = await visit(locale);
    await tap(page.querySelector('[data-cta-placement="pricing_plus"]'));
    expect(taps()).toEqual([
      {
        tap: 'promo_cta_click',
        cta_placement: 'pricing_plus',
        cta_label: plusLabel(locale).replace(/\s+/g, ' '),
        locale,
      },
    ]);
    // Its own event still goes out, once.
    expect(posthog.capture.mock.calls.filter(([name]) => name === 'promo_cta_click')).toHaveLength(
      1,
    );
  });

  it('names the Text Hale door with its words', async () => {
    const page = await visit(locale);
    await tap(page.querySelector('.promo-lockin'));
    expect(taps()).toEqual([
      expect.objectContaining({ cta_label: promoTextStart(locale), locale }),
    ]);
    expect(taps()[0]?.tap).toMatch(/^cta_(text|message)_click$/);
  });

  it('names an FAQ row, and whether the tap opens or closes it', async () => {
    const page = await visit(locale);
    const summary = page.querySelector('details.hs-acc > summary');
    const row = summary?.parentElement as HTMLDetailsElement;
    const question = summary?.querySelector('h3')?.textContent;
    expect(question).toBeTruthy();
    row.open = false;
    await tap(summary);
    row.open = true;
    await tap(summary);
    const named = { tap: 'faq', cta_label: question, faq_id: row.id, locale };
    expect(taps()).toEqual([
      { ...named, opens: true },
      { ...named, opens: false },
    ]);
  });

  it('says nothing about a tap anywhere else', async () => {
    const page = await visit(locale);
    await tap(page.querySelector('h1'));
    await tap(page.querySelector('.hs-checks li'));
    await tap(page.querySelector('.v4-navlink'));
    expect(taps()).toEqual([]);
  });

  it('says nothing for a visitor who did not consent', async () => {
    const page = await visit(locale, 'denied');
    await tap(page.querySelector('[data-cta-placement="pricing_plus"]'));
    expect(posthog.capture).not.toHaveBeenCalled();
  });
});
