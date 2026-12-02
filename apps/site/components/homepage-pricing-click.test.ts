// @vitest-environment happy-dom
import { type ReactNode, act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import LandingPage from '~/app/[locale]/page';
import { HomepagePricingClick } from '~/components/homepage-pricing-click';
import type { Locale } from '~/i18n/routing';
import {
  homepagePricingLink,
  reportHomepagePricingClick,
} from '~/lib/analytics/homepage-pricing-click';
import { ANALYTICS_OPT_OUT_COOKIE } from '~/lib/analytics/opt-out';
import { PostHogProvider } from '~/lib/analytics/posthog-provider';
import {
  CONSENT_STORAGE_KEY,
  refuseMeasurementHere,
  resetConsentDocumentState,
} from '~/lib/site/consent';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const posthog = vi.hoisted(() => {
  // Read when the provider is first imported.
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_key';
  process.env.NEXT_PUBLIC_POSTHOG_WEB_ENABLED = 'true';
  return {
    __loaded: true,
    capture: vi.fn(),
    register: vi.fn(),
    has_opted_out_capturing: () => false,
    get_distinct_id: () => 'anon',
    sessionRecordingStarted: () => false,
  };
});
vi.mock('posthog-js', () => ({ default: posthog }));
vi.mock('next/navigation', () => ({ usePathname: () => window.location.pathname }));

const FLAG = 'HOMEPAGE_PRICING_CLICK_EVENT_ENABLED';
const LABEL = 'NEXT_PUBLIC_GOOGLE_ADS_PRICING_CLICK_SEND_TO';
const SEND_TO = 'AW-18412881223/Test_label-1';
const ORIGIN = 'https://site.test';
const LOCALES = ['en', 'fr', 'zh'] as const;
const HOME: Record<Locale, string> = { en: '/', fr: '/fr', zh: '/zh' };
const PRICING: Record<Locale, string> = { en: '/pricing', fr: '/fr/pricing', zh: '/zh/pricing' };

const w = window as unknown as { gtag?: unknown; fbq?: unknown };
const browser = (
  window as unknown as {
    happyDOM: { setURL(url: string): void; settings: { navigation: Record<string, boolean> } };
  }
).happyDOM;
// It follows a link before the click has reached the document, which no browser does.
Object.assign(browser.settings.navigation, {
  disableMainFrameNavigation: true,
  disableFallbackToSetURL: true,
});
const gtag = vi.fn();
const fbq = vi.fn();
let roots: { unmount(): void }[] = [];

function goTo(path: string): void {
  browser.setURL(ORIGIN + path);
}

async function mount(node: ReactNode, locale: Locale = 'en'): Promise<HTMLElement> {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  roots.push(root);
  const props = { locale } as Parameters<typeof PostHogProvider>[0];
  await act(async () => root.render(createElement(PostHogProvider, props, node)));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  posthog.capture.mockClear();
  return container;
}

/** The homepage as the server draws it, with the flag and the offer of that day. */
async function home(locale: Locale): Promise<HTMLElement> {
  goTo(HOME[locale]);
  return mount(await LandingPage({ params: Promise.resolve({ locale }) }), locale);
}

/** A page with the listener and whatever else a test puts beside it. */
async function page(html: string, path = '/', sendTo: string | null = SEND_TO) {
  goTo(path);
  const container = await mount(createElement(HomepagePricingClick, { sendTo }));
  const body = document.body.appendChild(document.createElement('div'));
  body.innerHTML = html;
  return { container, body };
}

/** What a finger hits is the deepest element. Returns whether the browser would follow it. */
async function tap(
  element: Element | null | undefined,
  init: MouseEventInit = {},
  type = 'click',
): Promise<boolean> {
  if (!element) throw new Error('the page has no such element');
  let deepest = element;
  while (deepest.lastElementChild) deepest = deepest.lastElementChild;
  let followed = false;
  const stop = (event: Event) => {
    followed = !event.defaultPrevented;
    event.preventDefault();
  };
  window.addEventListener(type, stop, { once: true });
  await act(async () => {
    deepest.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, ...init }),
    );
  });
  window.removeEventListener(type, stop);
  return followed;
}

const calls = () => ({
  posthog: posthog.capture.mock.calls.filter(([name]) => name === 'homepage_pricing_click'),
  google: gtag.mock.calls,
  meta: fbq.mock.calls,
});

const GOOGLE = ['event', 'conversion', { send_to: SEND_TO }];
const META = ['trackCustom', 'HomepagePricingClick'];
const once = (placement?: string, locale: Locale = 'en') => ({
  posthog: [
    ['homepage_pricing_click', { locale, ...(placement ? { cta_placement: placement } : {}) }],
  ],
  google: [GOOGLE],
  meta: [META],
});
const NOTHING = { posthog: [], google: [], meta: [] };

function clear(): void {
  posthog.capture.mockReset();
  gtag.mockReset();
  fbq.mockReset();
}

beforeEach(() => {
  clear();
  vi.stubGlobal('fetch', async () => Response.json({}));
  // No stylesheet here, so the homepage's animations have no durations to read.
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubEnv(FLAG, 'true');
  vi.stubEnv(LABEL, SEND_TO);
  w.gtag = gtag;
  w.fbq = fbq;
  localStorage.setItem(CONSENT_STORAGE_KEY, 'granted');
});

afterEach(async () => {
  await act(async () => {
    for (const root of roots) root.unmount();
  });
  roots = [];
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  document.cookie = `${ANALYTICS_OPT_OUT_COOKIE}=; Max-Age=0; path=/`;
  document.documentElement.removeAttribute('data-consent');
  document.documentElement.removeAttribute('data-consent-mode');
  document.documentElement.removeAttribute('data-gpc');
  resetConsentDocumentState();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const BLACK_FRIDAY = {
  HOLIDAY_PROMO_ENABLED: 'true',
  STRIPE_PRICE_BF_PLUS_ANNUAL_CAD: 'price_bf_plus_cad',
  STRIPE_PRICE_BF_MAX_ANNUAL_CAD: 'price_bf_max_cad',
};
const DAYS = [
  { day: 'no offer', now: '2026-11-30T12:00:00.000Z', env: {}, bar: 0 },
  { day: 'the one-day price', now: '2026-11-30T12:00:00.000Z', env: BLACK_FRIDAY, bar: 2 },
  {
    day: 'the holiday price',
    now: '2026-12-05T12:00:00.000Z',
    env: { HOLIDAY_PROMO_ENABLED: 'true' },
    bar: 0,
  },
];
const PAGES = LOCALES.flatMap((locale) => DAYS.map((day) => ({ locale, ...day })));

describe.each(PAGES)('the real homepage, $locale, $day', ({ locale, now, env, bar }) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  });

  it('counts every door to pricing, and no other link', async () => {
    const container = await home(locale);
    const links = [...container.querySelectorAll('a')];
    const toPricing = (link: HTMLAnchorElement) =>
      new URL(link.getAttribute('href') ?? '', ORIGIN + HOME[locale]).pathname === PRICING[locale];
    const doors = links.filter(toPricing);
    // The header, the hero's phone link and the footer, and on that day the bar and the sticky card.
    expect(doors).toHaveLength(3 + bar);
    expect(doors.filter((door) => door.dataset.ctaPlacement === 'hero_pricing')).toHaveLength(1);
    expect(
      doors.map((door) => door.className).filter((name) => name.startsWith('bf-')),
    ).toHaveLength(bar);
    for (const door of doors) {
      clear();
      expect(await tap(door)).toBe(true);
      expect(calls()).toEqual(once(door.dataset.ctaPlacement, locale));
    }
    const others = links.filter((link) => !toPricing(link));
    expect(others.length).toBeGreaterThan(10);
    clear();
    for (const link of others) await tap(link);
    for (const button of container.querySelectorAll('button')) await tap(button);
    const sent = calls();
    expect(sent.posthog).toEqual([]);
    expect(sent.google).toEqual([]);
    expect(sent.meta.filter(([method]) => method === 'trackCustom')).toEqual([]);
  });

  it('is the same page, with nothing listening, when the flag is off', async () => {
    goTo(HOME[locale]);
    const draw = async () =>
      renderToStaticMarkup(await LandingPage({ params: Promise.resolve({ locale }) }));
    const on = await draw();
    vi.stubEnv(FLAG, '');
    expect(await draw()).toBe(on);
    const container = await home(locale);
    const door = container.querySelector(`a[href="${PRICING[locale]}"]`);
    expect(await tap(door)).toBe(true);
    expect(calls()).toEqual(NOTHING);
  });
});

describe('what is a tap through to pricing', () => {
  it.each([
    ['/', '/pricing'],
    ['/', '/pricing/'],
    ['/', '/pricing?plan=max'],
    ['/', '/pricing#faq'],
    ['/', '/fr/pricing'],
    ['/fr', '/fr/pricing?x=1#y'],
    ['/fr/', '/fr/pricing/'],
    ['/zh', '/zh/pricing'],
    ['/zh', 'zh/pricing'],
    ['/?x=1#top', 'pricing'],
    ['/', `${ORIGIN}/pricing`],
  ])('on %s, a link to %s is', async (path, href) => {
    const { body } = await page(`<a href="${href}"><span><b>See prices</b></span></a>`, path);
    expect(await tap(body.querySelector('a'))).toBe(true);
    expect(calls()).toEqual(once());
  });

  it.each([
    '/',
    '/faq',
    '/about',
    '#pricing',
    '/pricing-faq',
    '/pricing/plus',
    '/de/pricing',
    '/about/pricing',
    '/faq?next=/pricing',
    '/faq#/pricing',
    '/api/checkout?tier=plus',
    '/founding',
    'https://example.com/pricing',
    'https://sub.site.test/pricing',
    'http://site.test/pricing',
    '//example.com/pricing',
    'mailto:hello@example.com?subject=/pricing',
    'sms:+14165550142',
    'tel:+14165550142',
    'javascript:void(0)',
    'http://[bad/pricing',
    '',
  ])('a link to %j is not', async (href) => {
    const { body } = await page(
      `<a id="it" href="${href}">x</a><a id="control" href="/pricing">x</a>`,
    );
    await tap(body.querySelector('#it'));
    expect(calls()).toEqual(NOTHING);
    await tap(body.querySelector('#control'));
    expect(calls()).toEqual(once());
  });

  it('is nothing but a link: not a button, plain text, or an anchor with no address', async () => {
    const { body } = await page(
      '<button data-cta-placement="p">/pricing</button><p>/pricing</p><a data-href="/pricing">x</a>' +
        '<svg><a href="/pricing"><text>x</text></a></svg>',
    );
    await tap(body.querySelector('button'));
    await tap(body.querySelector('p'));
    await tap(body.querySelector('a[data-href]'));
    expect(calls()).toEqual(NOTHING);
  });

  it.each(['/pricing', '/fr/pricing', '/faq', '/about', '/text', '/fr/faq', '/de'])(
    'is not a tap on %s, which is no homepage',
    async (path) => {
      const { body } = await page('<a href="/pricing">x</a>', path);
      await tap(body.querySelector('a'));
      expect(calls()).toEqual(NOTHING);
      goTo('/');
      await tap(body.querySelector('a'));
      expect(calls()).toEqual(once());
    },
  );

  it('is not an arrival, a navigation by script, or a press and scroll that never clicks', async () => {
    const { body } = await page('<a href="/pricing">x</a>');
    const link = body.querySelector('a');
    window.history.pushState(null, '', '/?x=1');
    for (const type of ['touchstart', 'touchend', 'pointerdown', 'mousedown', 'mouseup']) {
      link?.dispatchEvent(new Event(type, { bubbles: true }));
    }
    expect(calls()).toEqual(NOTHING);
    await tap(link);
    expect(calls()).toEqual(once());
  });

  it('is not a tap the page prevented, in React or out of it', async () => {
    goTo('/');
    const prevent = (event: { preventDefault(): void }) => event.preventDefault();
    const container = await mount([
      createElement('a', { key: 'a', id: 'react', href: '/pricing', onClick: prevent }, 'x'),
      createElement('a', { key: 'b', id: 'plain', href: '/pricing' }, 'x'),
      createElement('a', { key: 'c', id: 'control', href: '/pricing' }, 'x'),
      createElement(HomepagePricingClick, { key: 'd', sendTo: SEND_TO }),
    ]);
    container.querySelector('#plain')?.addEventListener('click', prevent);
    expect(await tap(container.querySelector('#react'))).toBe(false);
    expect(await tap(container.querySelector('#plain'))).toBe(false);
    expect(calls()).toEqual(NOTHING);
    await tap(container.querySelector('#control'));
    expect(calls()).toEqual(once());
  });

  it.each([
    ['the keyboard (Enter is a click with no detail)', { detail: 0 }, 'click'],
    ['Ctrl, a new tab', { ctrlKey: true }, 'click'],
    ['Meta, a new tab', { metaKey: true }, 'click'],
    ['Shift, a new window', { shiftKey: true }, 'click'],
    ['the middle button, a new tab', { button: 1 }, 'auxclick'],
  ])('is one with %s', async (_, init, type) => {
    const { body } = await page('<a href="/pricing">x</a>');
    expect(await tap(body.querySelector('a'), init, type)).toBe(true);
    expect(calls()).toEqual(once());
  });

  it.each([
    [{ button: 2 }, 'auxclick'],
    [{ button: 2 }, 'contextmenu'],
    [{ button: 2 }, 'click'],
    [{ button: 3 }, 'auxclick'],
  ])('is not a right click (%j, %s)', async (init, type) => {
    const { body } = await page('<a href="/pricing">x</a>');
    await tap(body.querySelector('a'), init, type);
    expect(calls()).toEqual(NOTHING);
  });
});

describe('what each sink is sent', () => {
  it('has the placement the link names, and nothing else of the link, the page or the visitor', async () => {
    const { body } = await page(
      '<a id="x1" name="n" href="/pricing?email=a%40example.com&ph_distinct_id=1" data-cta="c" ' +
        'data-cta-placement="hero_prices" aria-label="label">See the prices</a>',
      '/?utm_term=t',
    );
    await tap(body.querySelector('a'));
    expect(calls().google).toEqual([GOOGLE]);
    expect(calls().meta).toEqual([META]);
    expect(calls().posthog).toEqual([
      ['homepage_pricing_click', { locale: 'en', utm_term: 't', cta_placement: 'hero_prices' }],
    ]);
  });

  it('has no placement when the link has an empty one', async () => {
    const { body } = await page('<a href="/pricing" data-cta-placement="">x</a>');
    await tap(body.querySelector('a'));
    expect(calls()).toEqual(once());
  });

  it('is one call for one tap with the listener mounted twice, and after a re-render', async () => {
    const { container, body } = await page('<a href="/pricing">x</a>');
    const link = body.querySelector('a');
    await mount(createElement(HomepagePricingClick, { sendTo: SEND_TO }));
    await tap(link);
    expect(calls()).toEqual(once());
    clear();
    const again = createElement(HomepagePricingClick, { sendTo: SEND_TO });
    const root = createRoot(container.appendChild(document.createElement('div')));
    roots.push(root);
    for (let i = 0; i < 3; i += 1) await act(async () => root.render(again));
    await tap(link);
    expect(calls()).toEqual(once());
    // Two taps are two.
    await tap(link);
    expect(calls().google).toEqual([GOOGLE, GOOGLE]);
  });

  it('stops when the homepage is gone', async () => {
    const { body } = await page('<a href="/pricing">x</a>');
    await tap(body.querySelector('a'));
    expect(calls()).toEqual(once());
    clear();
    await act(async () => roots[0]?.unmount());
    await tap(body.querySelector('a'));
    expect(calls()).toEqual(NOTHING);
  });

  it('goes to the other two with no Google label, and Google hears nothing', async () => {
    const { body } = await page('<a href="/pricing">x</a>', '/', null);
    expect(await tap(body.querySelector('a'))).toBe(true);
    expect(calls()).toEqual({ ...once(), google: [] });
  });

  const SINKS = [
    ['posthog', posthog.capture],
    ['google', gtag],
    ['meta', fbq],
  ] as const;

  it.each(SINKS)('a %s that throws stops neither the tap nor the others', async (name, sink) => {
    const { body } = await page('<a href="/pricing">x</a>');
    sink.mockImplementation(() => {
      throw new Error('the sink is broken');
    });
    expect(await tap(body.querySelector('a'))).toBe(true);
    for (const [other, spy] of SINKS) {
      if (other !== name) expect(spy).toHaveBeenCalledTimes(1);
    }
  });
});

const refuse = () => localStorage.setItem(CONSENT_STORAGE_KEY, 'denied');
const choose = (choice: 'granted' | null, mode: 'opt-in' | 'opt-out', gpc = false) => {
  if (choice) localStorage.setItem(CONSENT_STORAGE_KEY, choice);
  else localStorage.removeItem(CONSENT_STORAGE_KEY);
  document.documentElement.dataset.consentMode = mode;
  if (gpc) document.documentElement.dataset.gpc = '1';
};
const blockStorage = () => {
  const getItem = () => {
    throw new Error('blocked');
  };
  vi.stubGlobal('localStorage', { getItem });
};

const YES: [string, () => void][] = [
  ['not chosen, opt-out region', () => choose(null, 'opt-out')],
  ['accepted, opt-out region', () => choose('granted', 'opt-out')],
  ['accepted, opt-in region', () => choose('granted', 'opt-in')],
  ['accepted, with Global Privacy Control', () => choose('granted', 'opt-out', true)],
];
const NO: [string, () => void][] = [
  [
    'refused, opt-out region',
    () => {
      choose(null, 'opt-out');
      refuse();
    },
  ],
  [
    'refused, opt-in region',
    () => {
      choose(null, 'opt-in');
      refuse();
    },
  ],
  [
    'turned off where storage refuses the choice',
    () => {
      choose(null, 'opt-out');
      refuseMeasurementHere();
    },
  ],
  ['not chosen, opt-in region', () => choose(null, 'opt-in')],
  ['not chosen, Global Privacy Control', () => choose(null, 'opt-out', true)],
  [
    'not chosen, region unknown',
    () => {
      localStorage.removeItem(CONSENT_STORAGE_KEY);
      document.documentElement.removeAttribute('data-consent-mode');
    },
  ],
  ['storage blocked', blockStorage],
  [
    'analytics opt-out cookie',
    () => {
      document.cookie = `${ANALYTICS_OPT_OUT_COOKIE}=1; path=/`;
    },
  ],
  ['analytics opt-out in storage', () => localStorage.setItem(ANALYTICS_OPT_OUT_COOKIE, '1')],
];
const DOOR = '<a href="/pricing">x</a>';

describe('consent, asked at the moment of the tap', () => {
  it.each(YES)('%s: each sink hears the tap once', async (_, state) => {
    state();
    const { body } = await page(DOOR);
    expect(await tap(body.querySelector('a'))).toBe(true);
    expect(calls()).toEqual(once());
  });

  // gtag and fbq are on the page in every row: only the question at the tap stops them.
  it.each(NO)('%s from the start: no sink hears it, and the link still works', async (_, state) => {
    state();
    const { body } = await page(DOOR);
    expect(await tap(body.querySelector('a'))).toBe(true);
    expect(calls()).toEqual(NOTHING);
  });

  it.each(NO)('%s once the tags had loaded: no sink hears it', async (_, state) => {
    choose(null, 'opt-out');
    const { body } = await page(DOOR);
    await tap(body.querySelector('a'));
    expect(calls()).toEqual(once());
    clear();
    state();
    expect(await tap(body.querySelector('a'))).toBe(true);
    expect(calls()).toEqual(NOTHING);
  });

  it('asks again for each sink', async () => {
    const { body } = await page(DOOR);
    // The visitor's refusal lands while the first sink is being told.
    posthog.capture.mockImplementation(refuse);
    await tap(body.querySelector('a'));
    expect(calls()).toEqual({ ...NOTHING, posthog: once().posthog });
  });
});

describe('what became of the tap is named for each sink', () => {
  const link = () => {
    goTo('/');
    const anchor = document.body.appendChild(document.createElement('a'));
    anchor.href = '/pricing';
    return anchor;
  };
  const capture = () => {};

  it('sent', () => {
    expect(reportHomepagePricingClick({ link: link(), sendTo: SEND_TO, capture })).toEqual({
      posthog: 'sent',
      google: 'sent',
      meta: 'sent',
    });
  });

  it('no Google label, no client yet, no tag', () => {
    w.fbq = undefined;
    expect(reportHomepagePricingClick({ link: link(), sendTo: null, capture: null })).toEqual({
      posthog: 'not_loaded',
      google: 'not_configured',
      meta: 'not_loaded',
    });
    w.gtag = undefined;
    expect(reportHomepagePricingClick({ link: link(), sendTo: SEND_TO, capture }).google).toBe(
      'not_loaded',
    );
  });

  it('no consent', () => {
    refuse();
    expect(reportHomepagePricingClick({ link: link(), sendTo: SEND_TO, capture })).toEqual({
      posthog: 'no_consent',
      google: 'no_consent',
      meta: 'no_consent',
    });
  });

  it('a sink that threw', () => {
    gtag.mockImplementation(() => {
      throw new Error('the sink is broken');
    });
    expect(reportHomepagePricingClick({ link: link(), sendTo: SEND_TO, capture })).toEqual({
      posthog: 'sent',
      google: 'failed',
      meta: 'sent',
    });
  });

  it('an event with no element behind it is no tap', () => {
    goTo('/');
    expect(homepagePricingLink(new MouseEvent('click'))).toBeNull();
  });
});
