// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PricingHeadline } from '@hale/types';
import { RedesignPricing } from '~/components/redesign/pricing';
import type { Locale } from '~/i18n/routing';
import { resolveBlackFridayOffer } from '~/lib/promo/black-friday';
import { buildHolidayPromo } from '~/lib/promo/holiday';
import { CONSENT_STORAGE_KEY } from '~/lib/site/consent';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROPERTY = '$feature/exp-pricing-headline-holiday-2026';
const KEPT = 'hale.pricing_headline';

vi.mock('next/navigation', () => ({ usePathname: () => '/pricing' }));
// pricing_scroll is tested in funnel-analytics.test.ts. Here happy-dom has no layout, so it
// would report every depth on every open and spend posthog-js's shared client rate-limit
// bucket that these exposure counts rely on.
vi.mock('~/components/landing-scroll-analytics', () => ({ LandingScrollAnalytics: () => null }));

// The real client. Each page load has a new one, as in a browser.
const page = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('posthog-js', () => ({
  get default() {
    return page.client;
  },
}));

// The browser's own evaluation, for an id that dies with the page: here always the other one.
let evaluated: PricingHeadline = 'control';
vi.stubGlobal('fetch', async () =>
  Response.json({
    flags: {
      'exp-pricing-headline-holiday-2026': {
        key: 'exp-pricing-headline-holiday-2026',
        enabled: true,
        variant: evaluated,
        metadata: {},
      },
    },
  }),
);
vi.stubGlobal('XMLHttpRequest', undefined);
// The client sends nothing from a browser that says it is driven by a script.
Object.defineProperty(navigator, 'webdriver', { get: () => false });
Object.defineProperty(navigator, 'sendBeacon', { value: () => true });
const { PostHog } = await vi.importActual<typeof import('posthog-js')>('posthog-js');

const HEADLINES: Record<Locale, Record<'CAD' | 'USD', Record<PricingHeadline, string>>> = {
  en: {
    CAD: {
      control: 'Holiday Sale: Max for $99/yr.',
      mental_load: 'Hale for the mental load. Max is $99/yr.',
    },
    USD: {
      control: 'Holiday Sale: Max for $79/yr.',
      mental_load: 'Hale for the mental load. Max is $79/yr.',
    },
  },
  fr: {
    CAD: {
      control: 'Soldes des Fêtes : Max à 99 $/an.',
      mental_load: 'Hale pour la charge mentale. Max à 99 $/an.',
    },
    USD: {
      control: 'Soldes des Fêtes : Max à 79 $/an.',
      mental_load: 'Hale pour la charge mentale. Max à 79 $/an.',
    },
  },
  zh: {
    CAD: {
      control: '节日特惠：Max 每年 $99。',
      mental_load: '家庭的心力负担，交给 Hale。Max 每年 $99。',
    },
    USD: {
      control: '节日特惠：Max 每年 $79。',
      mental_load: '家庭的心力负担，交给 Hale。Max 每年 $79。',
    },
  },
};

interface Drawn {
  locale?: Locale;
  currency?: 'CAD' | 'USD';
  drew: PricingHeadline | null;
}

const pricing = ({ locale = 'en', currency = 'CAD', drew }: Drawn) =>
  createElement(RedesignPricing, {
    locale,
    smsNumber: '+14165550142',
    prefill: 'Hi Hale',
    promo: buildHolidayPromo('holiday', currency),
    currency,
    headlineTest: drew,
  });

const headingOf = (root: ParentNode) => root.querySelector('h1.sp-h1');

/** The page as the server drew it, before any script ran. */
function drawn(input: Drawn): DocumentFragment {
  return document.createRange().createContextualFragment(renderToString(pricing(input)));
}

/** What a browser does with the drawn page: the inline script, then React, then the client. */
let leave: () => Promise<void> = async () => {};
let captured: { event: string; properties: Record<string, unknown> }[] = [];
let mismatches: unknown[] = [];
/** What the visitor sees until React has taken the page over, and what the tab keeps by then. */
let painted: { line?: string | null; headline?: string | null; kept: string | null };

async function open(
  input: Drawn,
  { broken = false, storageRefused = false } = {},
): Promise<HTMLElement> {
  vi.resetModules();
  captured = [];
  mismatches = [];
  const client = new PostHog();
  client.on('eventCaptured', (event) => captured.push(event));
  page.client = client;
  const { PostHogProvider } = await import('~/lib/analytics/posthog-provider');
  const { RedesignPricing: Page } = await import('~/components/redesign/pricing');
  const element = createElement(
    PostHogProvider,
    { locale: input.locale ?? 'en' } as never,
    createElement(Page, pricing(input).props),
  );
  const container = document.body.appendChild(document.createElement('div'));
  container.innerHTML = renderToString(element);
  const script = container.querySelector('.sp-copy script')?.textContent;
  if (script) new Function(script)();
  painted = {
    line: headingOf(container)?.textContent,
    headline: headingOf(container)?.getAttribute('data-pricing-headline'),
    kept: storageRefused ? null : sessionStorage.getItem(KEPT),
  };
  // Something else changed the page before React took it over.
  if (broken) container.querySelector('.hs-page')?.remove();
  const root = await act(async () =>
    hydrateRoot(container, element, { onRecoverableError: (error) => mismatches.push(error) }),
  );
  leave = async () => {
    await act(async () => root.unmount());
    // A page that was left sends nothing more.
    client.capture = () => undefined;
  };
  return container;
}

/** Once the client has started and evaluated its own flags. */
async function started(): Promise<void> {
  const client = page.client as InstanceType<typeof PostHog>;
  await act(async () => {
    await vi.waitFor(() => expect(client.__loaded).toBe(true), { timeout: 10_000 });
    await vi.waitFor(() =>
      expect(
        client.getFeatureFlag('exp-pricing-headline-holiday-2026', { send_event: false }),
      ).toBe(evaluated),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const named = (name: string) => captured.filter(({ event }) => event === name);

async function tap(container: HTMLElement): Promise<void> {
  window.addEventListener('click', (event) => event.preventDefault(), { once: true });
  await act(async () => {
    container
      .querySelector('[data-cta-placement="pricing_max"]')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  Object.assign((window as unknown as { happyDOM: { settings: object } }).happyDOM.settings, {
    disableJavaScriptFileLoading: true,
    handleDisabledFileLoadingAsSuccess: true,
  });
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test_key');
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_WEB_ENABLED', 'true');
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_REPLAY_ENABLED', '');
  vi.stubEnv('CHECKOUT_NEEDS_TAP_ENABLED', 'true');
  localStorage.setItem(CONSENT_STORAGE_KEY, 'granted');
});

afterEach(async () => {
  window.dispatchEvent(new Event('pagehide'));
  await leave();
  leave = async () => {};
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, '', '/pricing');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const everyPage = (['en', 'fr', 'zh'] as const).flatMap((locale) =>
  (['CAD', 'USD'] as const).map((currency) => ({ locale, currency })),
);

describe.each(everyPage)('the pricing headline, $locale $currency', ({ locale, currency }) => {
  it.each(['control', 'mental_load'] as const)('is the line of %s when it was drawn', (drew) => {
    const heading = headingOf(drawn({ locale, currency, drew }));
    expect(heading?.textContent).toBe(HEADLINES[locale][currency][drew]);
  });

  it('is the sale line, with nothing of the test on the page, when none was drawn', () => {
    const html = renderToString(pricing({ locale, currency, drew: null }));
    const line = HEADLINES[locale][currency].control;
    expect(html).toContain(`<h1 class="sp-h1">${line}</h1><p class="sp-lede">`);
    expect(html).not.toMatch(/data-pricing-headline|hale\.pricing_headline/);
  });

  it('changes no other byte of the page', () => {
    const [off, control, treatment] = ([null, 'control', 'mental_load'] as const).map((drew) => {
      const root = drawn({ locale, currency, drew });
      for (const script of root.querySelectorAll('.sp-copy script')) script.remove();
      const heading = headingOf(root);
      heading?.removeAttribute('data-pricing-headline');
      heading?.replaceChildren();
      const box = document.createElement('div');
      box.append(root);
      return box.innerHTML;
    });
    expect(control).toBe(off);
    expect(treatment).toBe(off);
  });
});

it('is never drawn over the Cyber Monday line', () => {
  const offer = resolveBlackFridayOffer({
    now: new Date('2026-11-30T12:00:00.000Z'),
    country: 'CA',
    env: {
      HOLIDAY_PROMO_ENABLED: 'true',
      STRIPE_PRICE_BF_PLUS_ANNUAL_CAD: 'price_bf_plus_cad',
      STRIPE_PRICE_BF_MAX_ANNUAL_CAD: 'price_bf_max_cad',
    },
  });
  expect(offer?.max).toBeTruthy();
  const html = (drew: PricingHeadline | null) =>
    renderToString(
      createElement(RedesignPricing, { ...pricing({ drew }).props, blackFriday: offer }),
    );
  expect(html('mental_load')).toBe(html(null));
});

describe('a visitor in one tab', () => {
  it('reads the headline they read first, whatever the page drew after it', async () => {
    for (const [locale, drew] of [
      ['en', 'mental_load'],
      ['en', 'control'],
      ['fr', 'control'],
      ['zh', 'mental_load'],
    ] as const) {
      const line = HEADLINES[locale].CAD.mental_load;
      const heading = headingOf(await open({ locale, drew }));
      expect(painted).toEqual({ line, headline: 'mental_load', kept: 'mental_load' });
      expect(heading?.textContent).toBe(line);
      expect(heading?.getAttribute('data-pricing-headline')).toBe('mental_load');
      expect(sessionStorage.getItem(KEPT)).toBe('mental_load');
      expect(mismatches).toEqual([]);
      await leave();
    }
  }, 30_000);

  it('keeps it when React cannot hydrate the page and draws it again', async () => {
    await open({ drew: 'mental_load' });
    await leave();
    const heading = headingOf(await open({ drew: 'control' }, { broken: true }));
    expect(mismatches).not.toEqual([]);
    expect(heading?.textContent).toBe(HEADLINES.en.CAD.mental_load);
    expect(heading?.getAttribute('data-pricing-headline')).toBe('mental_load');
  }, 30_000);

  it('reads the sale line again as soon as the flag is off', async () => {
    await open({ drew: 'mental_load' });
    await leave();
    const heading = headingOf(await open({ drew: null }));
    expect(heading?.textContent).toBe(HEADLINES.en.CAD.control);
  }, 30_000);

  it.each(['treatment', 'constructor', ''])(
    'is not shown a kept %j',
    async (kept) => {
      sessionStorage.setItem(KEPT, kept);
      const heading = headingOf(await open({ drew: 'mental_load' }));
      expect(heading?.textContent).toBe(HEADLINES.en.CAD.mental_load);
      expect(sessionStorage.getItem(KEPT)).toBe('mental_load');
    },
    30_000,
  );

  it('reads what the page drew when the browser refuses storage', async () => {
    const storage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      get() {
        throw new DOMException('refused', 'SecurityError');
      },
    });
    try {
      const container = await open({ drew: 'mental_load' }, { storageRefused: true });
      await started();
      await tap(container);
      expect(headingOf(container)?.textContent).toBe(HEADLINES.en.CAD.mental_load);
      expect(mismatches).toEqual([]);
      for (const name of ['pricing_headline_exposed', 'pricing_tap']) {
        expect(named(name).map(({ properties }) => properties[PROPERTY])).toEqual(['mental_load']);
      }
    } finally {
      Object.defineProperty(globalThis, 'sessionStorage', storage as PropertyDescriptor);
    }
  }, 30_000);
});

describe('what the test measures', () => {
  it.each([
    ['mental_load', 'control'],
    ['control', 'mental_load'],
  ] as const)(
    'is one exposure to %s, and that headline on the tap, while the client evaluates %s',
    async (drew, other) => {
      evaluated = other;
      const container = await open({ drew });
      await started();
      await tap(container);
      expect(
        named('pricing_headline_exposed').map(({ properties }) => properties[PROPERTY]),
      ).toEqual([drew]);
      for (const name of ['pricing_tap', 'promo_cta_click']) {
        expect(named(name).map(({ properties }) => properties[PROPERTY])).toEqual([drew]);
      }
      await leave();

      // Another page in the tab: no second exposure, and still the headline they were shown.
      const again = await open({ drew: other });
      await started();
      await tap(again);
      expect(named('pricing_headline_exposed')).toEqual([]);
      expect(named('pricing_tap').map(({ properties }) => properties[PROPERTY])).toEqual([drew]);
    },
    30_000,
  );

  it('is nothing on a page that drew none, though the client evaluates the flag', async () => {
    evaluated = 'mental_load';
    const container = await open({ drew: null });
    await started();
    await tap(container);
    // Control: the page's events went out.
    expect(named('pricing_tap')).toHaveLength(1);
    expect(named('pricing_headline_exposed')).toEqual([]);
    for (const { properties } of captured) expect(properties).not.toHaveProperty([PROPERTY]);
  }, 30_000);

  it('is nothing for a visitor who refuses measurement', async () => {
    localStorage.setItem(CONSENT_STORAGE_KEY, 'denied');
    const forms: Record<string, string>[] = [];
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (
      this: HTMLFormElement,
    ) {
      const fields = new FormData(this) as unknown as Iterable<[string, string]>;
      forms.push(Object.fromEntries([...fields]));
    });
    const container = await open({ drew: 'mental_load' });
    await tap(container);
    expect(captured).toEqual([]);
    expect(forms.map((fields) => Object.keys(fields))).toEqual([['tap']]);
  }, 30_000);

  it.each([
    ['the pricing page', { drew: 'mental_load' as const }],
    ['a later page of the tab, the homepage included', { drew: null }],
  ])(
    'rides a tap on %s to the checkout, beside the consented ids',
    async (_where, later) => {
      const forms: Record<string, string>[] = [];
      vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (
        this: HTMLFormElement,
      ) {
        const fields = new FormData(this) as unknown as Iterable<[string, string]>;
        forms.push(Object.fromEntries([...fields]));
      });
      evaluated = 'control';
      await open({ drew: 'mental_load' });
      await leave();
      const container = await open(later);
      await started();
      await tap(container);
      expect(forms).toEqual([
        expect.objectContaining({
          ph_distinct_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
          pricing_headline: 'mental_load',
        }),
      ]);
    },
    30_000,
  );
});

describe('a Preview ?pricing_headline= link', () => {
  it('shows that headline even when this tab kept the other one', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview');
    sessionStorage.setItem(KEPT, 'mental_load');
    window.history.replaceState({}, '', '/pricing?pricing_headline=control');
    const heading = headingOf(await open({ drew: 'mental_load' }));
    expect(painted).toEqual({
      line: HEADLINES.en.CAD.control,
      headline: 'control',
      kept: 'control',
    });
    expect(heading?.textContent).toBe(HEADLINES.en.CAD.control);
    expect(heading?.getAttribute('data-pricing-headline')).toBe('control');
    expect(sessionStorage.getItem(KEPT)).toBe('control');
    expect(mismatches).toEqual([]);
  }, 30_000);

  it('is ignored when the build is production', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    sessionStorage.setItem(KEPT, 'mental_load');
    window.history.replaceState({}, '', '/pricing?pricing_headline=control');
    const heading = headingOf(await open({ drew: 'mental_load' }));
    expect(heading?.textContent).toBe(HEADLINES.en.CAD.mental_load);
    expect(sessionStorage.getItem(KEPT)).toBe('mental_load');
  }, 30_000);
});

it('keeps the zh join-by date together in the hero lede, and leaves English and French alone', () => {
  const phrase = '12\u00A0月\u00A031\u00A0日前加入';
  const zh = renderToString(pricing({ locale: 'zh', currency: 'CAD', drew: 'mental_load' }));
  expect(zh).toContain(`<span class="sp-lede-keep">${phrase}</span>`);
  expect(zh.replace(`<span class="sp-lede-keep">${phrase}</span>`, phrase)).toContain(
    `首年 Plus 每年 $59，Max 每年 $99，之后按常规价格续订：Plus 每年 $159，Max 每年 $329。${phrase}。不合适可随时全额退款。`,
  );
  expect(renderToString(pricing({ locale: 'en', currency: 'CAD', drew: 'control' }))).not.toContain(
    'sp-lede-keep',
  );
  expect(renderToString(pricing({ locale: 'fr', currency: 'CAD', drew: 'control' }))).not.toContain(
    'sp-lede-keep',
  );
});
