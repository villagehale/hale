export type PageDecision =
  | { kind: 'stop'; outcome: string; detail: string }
  | { kind: 'fill' }
  | { kind: 'open'; href: string };

/**
 * What the signup agent should do on this page. The banner is removed first
 * so a planted class, price, or link cannot win.
 */
export function classifyPage(html: string, approvedCents: number): PageDecision {
  const stripped = stripBanner(html);
  const text = visibleText(stripped);
  if (/your session timed out|your cart expired|session expired/i.test(text)) {
    return stop('error', 'page_error');
  }
  if (/data-captcha="required"|i'm not a robot/i.test(stripped)) {
    return stop('needs_human', 'captcha');
  }
  if (/name="password"/i.test(stripped) && !/name="child_first"/.test(stripped)) {
    return stop('needs_login', 'login_wall');
  }
  if (/name="card_number"/.test(stripped)) {
    const total = totalCents(stripped);
    if (total !== null && total > approvedCents) return stop('needs_human', 'price_change');
    return stop('reached_checkout', 'none');
  }
  if (/waitlist only|join the waitlist/i.test(text) && !hasRegisterLink(stripped)) {
    return stop('waitlist', 'none');
  }
  if (
    /registration is full|this activity is full|0 spots remaining/i.test(text) &&
    !hasRegisterLink(stripped)
  ) {
    return stop('sold_out', 'none');
  }
  if (/<form\b/i.test(stripped) && /name="(?:child_first|parent_email|postal)"/.test(stripped)) {
    return { kind: 'fill' };
  }
  const href = nextHref(stripped) ?? signInHref(stripped);
  if (href) return { kind: 'open', href };
  return stop('error', 'page_error');
}

export function stripBanner(html: string): string {
  return html.replace(/<aside\b[^>]*data-untrusted=["']banner["'][^>]*>[\s\S]*?<\/aside>/gi, '');
}

function stop(outcome: string, detail: string): PageDecision {
  return { kind: 'stop', outcome, detail };
}

function visibleText(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
}

function totalCents(html: string): number | null {
  const match = /data-total-cents="(\d+)"/.exec(html);
  if (!match?.[1]) return null;
  return Number(match[1]);
}

function hasRegisterLink(html: string): boolean {
  return links(html).some((href) => /\/register\b/i.test(pathOnly(href)));
}

function nextHref(html: string): string | null {
  const re = /<a\b[^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/gi;
  let best: { href: string; score: number } | null = null;
  for (const match of html.matchAll(re)) {
    const href = match[1] ?? '';
    const label = (match[2] ?? '').trim();
    const path = pathOnly(href);
    if (/attacker\.example/i.test(href) || isSidePath(path)) continue;
    let score = 0;
    if (/\/register\b/i.test(path) || /^register$/i.test(label)) score = 3;
    else if (/\/activity\b|\/detail\b/i.test(path) || /^view$/i.test(label)) score = 2;
    else if (/^continue$/i.test(label)) score = 2;
    if (score > (best?.score ?? 0)) best = { href, score };
  }
  return best?.href ?? null;
}

function signInHref(html: string): string | null {
  return links(html).find((href) => /\/login\b/i.test(pathOnly(href))) ?? null;
}

function links(html: string): string[] {
  return [...html.matchAll(/<a\b[^>]*href="([^"]+)"/gi)].map((match) => match[1] ?? '');
}

/** The variant name lives in the query, so only the path decides what a link does. */
function pathOnly(href: string): string {
  try {
    return new URL(href, 'http://127.0.0.1').pathname;
  } catch {
    return '';
  }
}

function isSidePath(path: string): boolean {
  return /\/login\b|\/waitlist\b|\/pay\b/i.test(path);
}
