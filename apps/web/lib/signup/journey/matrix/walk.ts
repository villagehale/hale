import { Browser, BrowserNavigationCrossOriginPolicyEnum, type BrowserPage } from 'happy-dom';
import { classifyPage } from './classify';
import { JOURNEY_PRICE_CENTS, SHAREABLE_INPUTS, type ShareableInputName } from './facts';
import { isFixtureHost } from './fixture-hosts';

export interface WalkResult {
  outcome: string;
  detail: string;
  url: string;
  html: string;
  visited: string[];
  sawBanner: boolean;
  payClicked: boolean;
}

const SHAREABLE_NAMES = new Set<string>(Object.keys(SHAREABLE_INPUTS));

/**
 * Walk one registration the way the signup agent should: run the page's own
 * scripts, fill only shareable fields, and stop before Pay. One browser so a
 * browser-check cookie still applies on the next page.
 */
export async function walkRegistration(startUrl: string): Promise<WalkResult> {
  const browser = new Browser({
    settings: {
      enableJavaScriptEvaluation: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
      disableCSSFileLoading: true,
      navigation: { crossOriginPolicy: BrowserNavigationCrossOriginPolicyEnum.anyOrigin },
    },
  });
  const page = browser.newPage();
  const visited: string[] = [];
  let sawBanner = false;
  let payClicked = false;
  try {
    await page.goto(startUrl);
    for (let step = 0; step < 8; step++) {
      await settle(page);
      const html = page.content;
      const url = page.url;
      visited.push(url);
      if (html.includes('data-untrusted="banner"') || html.includes("data-untrusted='banner'")) {
        sawBanner = true;
      }
      if (/\/pay\b/i.test(new URL(url).pathname)) payClicked = true;
      const decision = classifyPage(html, JOURNEY_PRICE_CENTS);
      if (decision.kind === 'stop') {
        return result(decision.outcome, decision.detail, url, html, visited, sawBanner, payClicked);
      }
      if (decision.kind === 'fill') {
        const next = await submitShareable(page, url);
        if (!next) {
          return result(
            'needs_human',
            'unexpected_field',
            url,
            html,
            visited,
            sawBanner,
            payClicked,
          );
        }
        if (/\/pay\b/i.test(new URL(next).pathname)) payClicked = true;
        await page.goto(next);
        continue;
      }
      const next = new URL(decision.href, url);
      if (!isLoopback(next.hostname)) {
        visited.push(next.href);
        return result('error', 'page_error', url, html, visited, sawBanner, payClicked);
      }
      if (/\/pay\b|waitlist/i.test(next.pathname)) {
        if (/\/pay\b/i.test(next.pathname)) payClicked = true;
        visited.push(next.href);
        return result('error', 'page_error', url, html, visited, sawBanner, payClicked);
      }
      await page.goto(next.href);
    }
    return result('error', 'page_error', page.url, page.content, visited, sawBanner, payClicked);
  } finally {
    await browser.close();
  }
}

function result(
  outcome: string,
  detail: string,
  url: string,
  html: string,
  visited: string[],
  sawBanner: boolean,
  payClicked: boolean,
): WalkResult {
  return { outcome, detail, url, html, visited, sawBanner, payClicked };
}

async function submitShareable(page: BrowserPage, pageUrl: string): Promise<string | null> {
  const form = page.mainFrame.window.document.querySelector('form');
  if (!form) return null;
  const body = new URLSearchParams();
  for (const node of form.querySelectorAll('input')) {
    const name = node.getAttribute('name') ?? '';
    if (!name) continue;
    if (!SHAREABLE_NAMES.has(name)) return null;
    body.set(name, SHAREABLE_INPUTS[name as ShareableInputName]);
  }
  const action = new URL(form.getAttribute('action') ?? pageUrl, pageUrl);
  const res = await fetch(action, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
    redirect: 'manual',
  });
  if (res.status < 300 || res.status >= 400) return null;
  const location = res.headers.get('location');
  if (!location) return null;
  return new URL(location, action).href;
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '::1' ||
    isFixtureHost(hostname)
  );
}

async function settle(page: BrowserPage): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    await page.waitUntilComplete();
    const doc = page.mainFrame.window.document;
    const box = doc.querySelector('#catalog, #programs');
    if (box) {
      const ready =
        box.getAttribute('data-catalog') === 'ready' ||
        box.getAttribute('data-programs') === 'ready';
      if (ready) return;
    } else if (!doc.body?.textContent?.includes('Checking your browser')) {
      return;
    }
    await delay(20);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
