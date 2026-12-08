// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConsentBanner } from '~/components/consent-banner';
import {
  CONSENT_STORAGE_KEY,
  measurementStartedHere,
  resetConsentDocumentState,
} from '~/lib/site/consent';
import { installGoogleAds } from './google-ads-client';
import { installMetaPixel } from './meta-pixel-client';
import { SOURCE_CODE_STORAGE_KEY, readFirstTouchSourceCode } from './source-code';
import { hasSecretQuery, pageHoldsSecret, redactSecretEvent } from './url-secrets';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * VIL-857. Two addresses of this site are keys: a paid checkout's, whose id can claim the
 * purchase, and a co-parent join link's, whose tag seats whoever redeems it. A tag reports
 * the address of its page, the page before it, and the links that are clicked.
 */
const TAG = `join-${'0a'.repeat(16)}`;
const PAID = '/checkout/success?session_id=cs_test_1';
const JOIN = `/text?s=${TAG}`;
const KEYS = [PAID, `/fr${PAID}`, JOIN, `/zh${JOIN}`];
const PIXEL = '1111111111111111';

interface TagWindow extends Window {
  gtag?: unknown;
  dataLayer?: unknown;
  __haleAds?: boolean;
  fbq?: unknown;
  _fbq?: unknown;
  __haleMetaPixel?: boolean;
}
const w = window as TagWindow;

function at(path: string, referrer = ''): void {
  window.history.replaceState(null, '', path);
  Object.defineProperty(document, 'referrer', { configurable: true, value: referrer });
}

const loaded = () => ({ google: typeof w.gtag === 'function', meta: typeof w.fbq === 'function' });
const LOADED = { google: true, meta: true };
const NONE = { google: false, meta: false };

function clear(): void {
  for (const node of document.head.querySelectorAll('script')) node.remove();
  for (const name of ['gtag', 'dataLayer', '__haleAds', 'fbq', '_fbq', '__haleMetaPixel'] as const)
    w[name] = undefined;
}

/** Every way a tag starts: its own installer, and the banner of a page drawn after consent. */
async function start(): Promise<ReturnType<typeof loaded>> {
  installGoogleAds();
  installMetaPixel(PIXEL);
  const own = loaded();
  clear();
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const text = { text: 't', notice: 'n', privacyLabel: 'p', rejectLabel: 'r', turnOffLabel: 'o' };
  const labels = { ...text, acceptLabel: 'a', regionLabel: 'c', privacyHref: '/privacy' };
  await act(async () =>
    root.render(
      createElement(ConsentBanner, { ...labels, mode: 'opt-out', gpc: false, pixelId: PIXEL }),
    ),
  );
  const banner = loaded();
  const says = container.querySelector('button.is-reject')?.textContent;
  await act(async () => root.unmount());
  expect(banner).toEqual(own);
  expect(measurementStartedHere()).toBe(own.google);
  expect(says).toBe(own.google ? text.turnOffLabel : text.rejectLabel);
  return own;
}

beforeEach(() => {
  const happy = (
    window as Window & {
      happyDOM?: { settings: { handleDisabledFileLoadingAsSuccess: boolean } };
    }
  ).happyDOM;
  if (happy) happy.settings.handleDisabledFileLoadingAsSuccess = true;
  localStorage.setItem(CONSENT_STORAGE_KEY, 'granted');
});

afterEach(() => {
  clear();
  at('/');
  localStorage.clear();
  sessionStorage.clear();
  document.body.replaceChildren();
  document.documentElement.removeAttribute('data-consent-mode');
  resetConsentDocumentState();
  vi.restoreAllMocks();
});

describe('hasSecretQuery', () => {
  it.each([
    '?session_id=cs_test_1',
    '?utm_source=meta&session_id=cs_test_1',
    `?s=${TAG}`,
    `?s=${TAG.toUpperCase()}`,
    `?src=${TAG}`,
    `?utm_source=poster&utm_campaign=${TAG}`,
    `?s=join%2D${'0a'.repeat(16)}`,
    `?next=${encodeURIComponent(`/text?s=${TAG}`)}`,
    `#${TAG}`,
    `#s=${TAG}`,
    `?code=${'4/0AeaYSHauthorizationcodevalue-longer-than-a-partner-code'}`,
    '?code=a1b2c3d4e5f6g7h8i9j0',
    `?code=${'a1b2c3d4e5f6'.repeat(3)}`,
    '?code=constructor',
    '?code=__proto__',
  ])('%s is a key', (search) => {
    expect(hasSecretQuery(search)).toBe(true);
  });

  it.each([
    '',
    '?s=earlyon-aurora',
    '?s=join-the-fun',
    `?s=join-${'0a'.repeat(15)}`,
    '?utm_source=chatgpt&gclid=Cj0KCQ',
    '?promo_phase=holiday',
    '#pricing',
    '?s=CR02',
    '?code=eemf',
    '?code=nicole',
    '?code=familyfun',
    '?code=CR02',
  ])('%s is not', (search) => {
    expect(hasSecretQuery(search)).toBe(false);
  });
});

describe('a short authorization code', () => {
  it.each([
    ['20', 'a1b2c3d4e5f6g7h8i9j0'],
    ['36', 'a1b2c3d4e5f6'.repeat(3)],
  ])(
    'a %s-character ?code= keeps Google and Meta off and is not a first touch',
    async (length, code) => {
      expect(code).toHaveLength(Number(length));
      at(`/?code=${code}`);
      expect(await start()).toEqual(NONE);
      expect(readFirstTouchSourceCode(window.location.search, sessionStorage)).toBeNull();
      expect(sessionStorage.getItem(SOURCE_CODE_STORAGE_KEY)).toBeNull();
    },
  );

  it.each(['constructor', '__proto__'])(
    '?code=%s is a secret and is not a first touch',
    async (code) => {
      at(`/?code=${code}`);
      expect(await start()).toEqual(NONE);
      expect(readFirstTouchSourceCode(window.location.search, sessionStorage)).toBeNull();
      expect(sessionStorage.getItem(SOURCE_CODE_STORAGE_KEY)).toBeNull();
    },
  );
});

describe('a tag does not load', () => {
  it.each(KEYS)('on %s', async (key) => {
    at(key);
    expect(await start()).toEqual(NONE);
  });

  it.each([`/#${TAG}`, `/fr/text#s=${TAG}`])('on %s', async (key) => {
    at(key);
    expect(await start()).toEqual(NONE);
  });

  it.each(KEYS)('on the page reached from %s', async (key) => {
    at('/pricing', `${location.origin}${key}`);
    expect(await start()).toEqual(NONE);
  });

  it('anywhere in a tab that a join link opened', async () => {
    readFirstTouchSourceCode(`?s=${TAG}`, sessionStorage);
    expect(sessionStorage.getItem(SOURCE_CODE_STORAGE_KEY)).toBe(TAG);
    at('/faq');
    expect(await start()).toEqual(NONE);
  });

  it('when the visitor accepts on a page that holds one', async () => {
    localStorage.removeItem(CONSENT_STORAGE_KEY);
    at(JOIN);
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const text = { text: 't', notice: 'n', privacyLabel: 'p', rejectLabel: 'r', turnOffLabel: 'o' };
    const labels = { ...text, acceptLabel: 'Accept', regionLabel: 'c', privacyHref: '/privacy' };
    await act(async () =>
      root.render(
        createElement(ConsentBanner, { ...labels, mode: 'opt-in', gpc: false, pixelId: PIXEL }),
      ),
    );
    const accept = container.querySelector<HTMLButtonElement>('button.is-accept');
    const press = () => act(async () => accept?.click());
    await press();
    expect(localStorage.getItem(CONSENT_STORAGE_KEY)).toBe('granted');
    expect(loaded()).toEqual(NONE);

    // The same press on a page that holds none.
    localStorage.removeItem(CONSENT_STORAGE_KEY);
    at('/');
    await press();
    expect(loaded()).toEqual(LOADED);
    await act(async () => root.unmount());
  });
});

describe('a tag loads', () => {
  it.each([
    ['/', ''],
    ['/pricing?utm_source=chatgpt&gclid=Cj0KCQ', 'https://chatgpt.com/'],
    ['/pricing', 'https://l.facebook.com/l.php?u=https%3A%2F%2Fwww.villagehale.com%2F&t=1'],
    ['/pricing', 'https://mail.example/?session_id=abc&code=1&state=2'],
    ['/text?s=earlyon-aurora', ''],
    ['/pricing', 'PRICING'],
  ])('on %s from %s', async (path, referrer) => {
    at(path, referrer === 'PRICING' ? `${location.origin}/?s=earlyon-aurora` : referrer);
    expect(await start()).toEqual(LOADED);
  });

  it('in a tab that a card opened, and where storage is refused', async () => {
    readFirstTouchSourceCode('?s=earlyon-aurora', sessionStorage);
    expect(await start()).toEqual(LOADED);
    clear();
    const refused = vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    expect(() => window.sessionStorage).toThrow('denied');
    expect(pageHoldsSecret()).toBe(false);
    refused.mockRestore();
  });
});

describe('an event of PostHog', () => {
  it('holds no join tag, in any string or key', () => {
    const out = redactSecretEvent({
      uuid: 'u',
      event: '$pageview',
      properties: {
        $current_url: `https://www.villagehale.com/text?s=${TAG}&x=1`,
        $referrer: `https://www.villagehale.com/fr/text?s=${TAG.toUpperCase()}`,
        encoded: `%3Fs%3Djoin%2D${'0a'.repeat(16)}`,
        list: [{ [`href ${TAG}`]: `sms:+1?&body=Hi%20(via%20${TAG})` }],
        card: 'https://www.villagehale.com/text?s=earlyon-aurora',
      },
      $set_once: { $initial_current_url: `/text?s=${TAG}` },
    });
    expect(JSON.stringify(out).toLowerCase()).not.toContain('0a0a');
    expect(out?.properties).toEqual({
      $current_url: 'https://www.villagehale.com/text?s=join-[redacted]&x=1',
      $referrer: 'https://www.villagehale.com/fr/text?s=JOIN-[redacted]',
      encoded: '%3Fs%3Djoin%2D[redacted]',
      list: [{ 'href join-[redacted]': 'sms:+1?&body=Hi%20(via%20join-[redacted])' }],
      card: 'https://www.villagehale.com/text?s=earlyon-aurora',
    });
    expect(out?.$set_once).toEqual({ $initial_current_url: '/text?s=join-[redacted]' });
  });
});
