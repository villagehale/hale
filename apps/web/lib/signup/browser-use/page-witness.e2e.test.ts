import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContext, chromium } from '@playwright/test';
import { chromium as playwrightCore } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type PageWitnessPorts, witnessPage } from './page-witness';

/**
 * A real Chromium, attached over real CDP with playwright-core the way a Browser Use browser is.
 * Every address is route-fulfilled inside the browser, so nothing leaves the machine, and an
 * https host is an https tab (a local http server's page would be http).
 */
const PAYEE = 'https://register.example-rec.test';
const REGISTRATION = `${PAYEE}/Clients/BookMe4LandingPages/CoursesLandingPage`;

let context: BrowserContext;
let dir: string;
let cdpUrl: string;

/** Chromium writes the port it chose to this file once its DevTools endpoint listens. */
async function devToolsPort(): Promise<string> {
  for (let tries = 0; tries < 50; tries += 1) {
    const [port] = (await readFile(join(dir, 'DevToolsActivePort'), 'utf8').catch(() => '')).split(
      '\n',
    );
    if (port) return port;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Chromium wrote no DevTools port');
}

beforeAll(async () => {
  vi.stubEnv('SIGNUP_PATH_SCOPE_ENABLED', '');
  dir = await mkdtemp(join(tmpdir(), 'page-witness-'));
  context = await chromium.launchPersistentContext(dir, { args: ['--remote-debugging-port=0'] });
  await context.route('**/*', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><p>A page</p>' }),
  );
  cdpUrl = `http://127.0.0.1:${await devToolsPort()}`;
});
afterAll(async () => {
  await context.close();
  await rm(dir, { recursive: true, force: true });
});

/** Leaves exactly these tabs open. `about:blank` is a tab with no web address. */
async function tabs(...addresses: string[]): Promise<void> {
  const before = context.pages();
  for (const address of addresses) {
    const page = await context.newPage();
    if (address !== 'about:blank') await page.goto(address);
  }
  for (const page of before) await page.close();
}

const real: PageWitnessPorts = { getCdpUrl: async () => cdpUrl };

const seen = (registrationUrl = REGISTRATION, ports = real) =>
  witnessPage(ports, { browserId: 'browser-1', registrationUrl, reported: null });

describe('which site the browser is on, read over CDP', () => {
  it('one https tab on the registration host is the payee (positive control)', async () => {
    await tabs(`${PAYEE}/Checkout`);
    expect(await seen()).toBe('payee_host');
  });

  it.each([
    [
      'another perfectmind.com tenant',
      'https://cityofexample.perfectmind.com/23938/Clients/BookMe4',
      'https://othertown.perfectmind.com/Checkout',
    ],
    [
      'another *.on.ca host',
      'https://register.exampletown.on.ca/activities',
      'https://pay.othertown.on.ca/Checkout',
    ],
    ['a host that ends with the payee', REGISTRATION, `${PAYEE}.pay-here.test/Checkout`],
    ['a host one letter off', REGISTRATION, 'https://register.examp1e-rec.test/Checkout'],
    ['the payee as a user name', REGISTRATION, 'https://register.example-rec.test@evil.test/'],
    ['a www. in front', REGISTRATION, 'https://www.register.example-rec.test/Checkout'],
    ['a trailing dot', REGISTRATION, 'https://register.example-rec.test./Checkout'],
  ])('%s is another host', async (_case, registrationUrl, open) => {
    await tabs(open);
    expect(await seen(registrationUrl)).toBe('other_host');
    // The same browser on the registration's own host passes: only the host differs.
    await tabs(`https://${new URL(registrationUrl).hostname}/Checkout`);
    expect(await seen(registrationUrl)).toBe('payee_host');
  });

  it('http on the payee host is not https', async () => {
    await tabs('http://register.example-rec.test/Checkout');
    expect(await seen()).toBe('not_https');
  });

  it.each([
    ['two tabs on the payee host', [`${PAYEE}/Checkout`, `${PAYEE}/Cart`]],
    ['the payee beside another host', [`${PAYEE}/Checkout`, 'https://pay.elsewhere.test/']],
  ])('%s is more than one page', async (_case, open) => {
    await tabs(...open);
    expect(await seen()).toBe('many_pages');
  });

  it('a tab in a browser context another client opened is counted too', async () => {
    await tabs(`${PAYEE}/Checkout`);
    const other = await playwrightCore.connectOverCDP(cdpUrl);
    try {
      const context = await other.newContext();
      await context.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '' }));
      await (await context.newPage()).goto('https://pay.elsewhere.test/Checkout');
      expect(await seen()).toBe('many_pages');
    } finally {
      await other.close();
    }
    expect(await seen()).toBe('payee_host');
  });

  it('a browser with no web page open has no page', async () => {
    await tabs('about:blank');
    expect(await seen()).toBe('no_page');
    // A blank tab beside the payee's is not counted.
    await tabs('about:blank', `${PAYEE}/Checkout`);
    expect(await seen()).toBe('payee_host');
  });

  it('leaves every tab as it found it: attaching only disconnects', async () => {
    await tabs(`${PAYEE}/Checkout`, 'about:blank');
    const before = context.pages().map((page) => page.url());
    expect(await seen()).toBe('payee_host');
    expect(context.pages().map((page) => page.url())).toEqual(before);
    expect(await seen()).toBe('payee_host');
  });

  it('returns a code and nothing else, and logs nothing', async () => {
    const levels = (['log', 'info', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(console, level),
    );
    await tabs('https://pay.elsewhere.test/Checkout?session=fixture-token');
    expect(await seen()).toBe('other_host');
    for (const level of levels) expect(level).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe('what is no pass before anything is read', () => {
  it('a checkout address the run gave on another host attaches to nothing', async () => {
    const getCdpUrl = vi.fn(real.getCdpUrl);
    await tabs(`${PAYEE}/Checkout`);
    for (const reported of [
      'https://othertown.perfectmind.com/Checkout',
      'http://register.example-rec.test/Checkout',
      'not an address',
    ]) {
      expect(
        await witnessPage(
          { getCdpUrl },
          { browserId: 'browser-1', registrationUrl: REGISTRATION, reported },
        ),
      ).toBe('reported_elsewhere');
    }
    expect(getCdpUrl).not.toHaveBeenCalled();
    // Positive control: a checkout address on the payee host is read on to the tabs.
    expect(
      await witnessPage(
        { getCdpUrl },
        { browserId: 'browser-1', registrationUrl: REGISTRATION, reported: `${PAYEE}/Checkout` },
      ),
    ).toBe('payee_host');
  });

  it('no browser id, no CDP address, or one that cannot be read', async () => {
    const getCdpUrl = vi.fn(real.getCdpUrl);
    expect(
      await witnessPage(
        { getCdpUrl },
        { browserId: null, registrationUrl: REGISTRATION, reported: null },
      ),
    ).toBe('no_browser');
    expect(getCdpUrl).not.toHaveBeenCalled();
    expect(await seen(REGISTRATION, { getCdpUrl: async () => null })).toBe('no_cdp');
    expect(
      await seen(REGISTRATION, {
        getCdpUrl: async () => {
          throw new Error('not found');
        },
      }),
    ).toBe('no_cdp');
  });

  it('a CDP address nothing answers on cannot be attached', async () => {
    expect(await seen(REGISTRATION, { getCdpUrl: async () => 'http://127.0.0.1:9' })).toBe(
      'attach_failed',
    );
  });

  it('a browser whose tabs cannot be read is no pass, and is let go', async () => {
    const close = vi.fn(async () => undefined);
    const unreadable = {
      contexts: () => {
        throw new Error('target closed');
      },
      close,
    } as unknown as Awaited<ReturnType<NonNullable<PageWitnessPorts['connect']>>>;
    expect(
      await seen(REGISTRATION, { getCdpUrl: real.getCdpUrl, connect: async () => unreadable }),
    ).toBe('attach_failed');
    expect(close).toHaveBeenCalledTimes(1);
  });
});
