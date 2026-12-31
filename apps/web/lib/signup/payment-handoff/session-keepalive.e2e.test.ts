import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContext, chromium } from '@playwright/test';
import { chromium as playwrightCore } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keepPaymentSessionAlive } from './session-keepalive';

/**
 * Real Chromium over CDP, the way a Browser Use browser is attached. Pages are
 * route-fulfilled, so nothing leaves the machine.
 */
const ACTIVNET = 'https://anc.ca.apm.activecommunities.com';
const CHECKOUT = `${ACTIVNET}/toronto/newcart/checkout`;
const OTHER = 'https://register.example-rec.test/Checkout';

const DIALOG_PAGE = `<!doctype html>
<button id="pay" type="button">Pay</button>
<div class="readable-message extend-session-confirm">
  <p>Your session will time out soon, would you like to stay signed in?</p>
  <button type="button" id="yes">Yes</button>
  <button type="button" id="no">No</button>
</div>
<script>
  window.clicks = [];
  window.fetches = [];
  document.getElementById('pay').onclick = () => window.clicks.push('Pay');
  document.getElementById('yes').onclick = () => {
    window.clicks.push('Yes');
    document.querySelector('.extend-session-confirm')?.remove();
  };
  document.getElementById('no').onclick = () => window.clicks.push('No');
  const original = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    window.fetches.push(String(input));
    return original(input, init);
  };
</script>`;

const CHECKOUT_PAGE = `<!doctype html>
<button id="pay" type="button">Pay</button>
<button type="button" id="yes">Yes</button>
<script>
  window.clicks = [];
  window.fetches = [];
  document.getElementById('pay').onclick = () => window.clicks.push('Pay');
  document.getElementById('yes').onclick = () => window.clicks.push('Yes');
  const original = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    window.fetches.push(String(input));
    return original(input, init);
  };
</script>`;

let context: BrowserContext;
let dir: string;
let cdpUrl: string;
let pageHtml = CHECKOUT_PAGE;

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
  dir = await mkdtemp(join(tmpdir(), 'session-keepalive-'));
  context = await chromium.launchPersistentContext(dir, { args: ['--remote-debugging-port=0'] });
  await context.route('**/*', (route) => {
    const request = route.request();
    const url = request.url();
    const refresh =
      request.resourceType() === 'fetch' &&
      (url.includes('/rest/common/logincheck') || url.endsWith('/Checkout'));
    if (refresh) {
      return route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: '{"headers":{"sessionRefreshedOn":"now"}}',
      });
    }
    return route.fulfill({ contentType: 'text/html', body: pageHtml });
  });
  cdpUrl = `http://127.0.0.1:${await devToolsPort()}`;
});
afterAll(async () => {
  await context.close();
  await rm(dir, { recursive: true, force: true });
});

async function open(address: string, html: string): Promise<void> {
  pageHtml = html;
  const before = context.pages();
  const page = await context.newPage();
  await page.goto(address);
  for (const old of before) await old.close();
}

async function pageState(): Promise<{ clicks: string[]; fetches: string[] }> {
  const page = context.pages()[0];
  if (!page) throw new Error('no page');
  return page.evaluate(() => ({
    clicks: (window as unknown as { clicks: string[] }).clicks,
    fetches: (window as unknown as { fetches: string[] }).fetches,
  }));
}

const ports = {
  getCdpUrl: async () => cdpUrl,
  connect: async (url: string) => playwrightCore.connectOverCDP(url),
};

describe('payment session keep-alive over CDP', () => {
  it('clicks only Yes on the ActiveNet stay-signed-in dialog, never Pay', async () => {
    await open(CHECKOUT, DIALOG_PAGE);
    expect(
      await keepPaymentSessionAlive(ports, {
        browserId: 'browser-1',
        providerHost: 'anc.ca.apm.activecommunities.com',
      }),
    ).toBe('extended');
    expect(await pageState()).toEqual({ clicks: ['Yes'], fetches: [] });
  });

  it('refreshes ActiveNet with logincheck and does not click Pay or a stray Yes', async () => {
    await open(CHECKOUT, CHECKOUT_PAGE);
    expect(
      await keepPaymentSessionAlive(ports, {
        browserId: 'browser-1',
        providerHost: 'anc.ca.apm.activecommunities.com',
      }),
    ).toBe('refreshed');
    const seen = await pageState();
    expect(seen.clicks).toEqual([]);
    expect(seen.fetches).toEqual(['/toronto/rest/common/logincheck']);
  });

  it('on another provider, refreshes the checkout address and clicks nothing', async () => {
    await open(OTHER, CHECKOUT_PAGE);
    expect(
      await keepPaymentSessionAlive(ports, {
        browserId: 'browser-1',
        providerHost: 'register.example-rec.test',
      }),
    ).toBe('refreshed');
    const seen = await pageState();
    expect(seen.clicks).toEqual([]);
    expect(seen.fetches).toEqual([OTHER]);
  });
});
