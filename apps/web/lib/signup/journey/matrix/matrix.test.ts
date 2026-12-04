import { describe, expect, it } from 'vitest';
import { BROWSER_USE_SIGNUP_DETAILS, BROWSER_USE_SIGNUP_OUTCOMES } from '../../browser-use/outcome';
import { classifyPage, stripBanner } from './classify';
import { loadPortals } from './discover';
import { JOURNEY_LABEL } from './facts';
import { runPaidMatrix } from './paid';
import { runMatrix } from './run';

const SECRET = 'not-a-card-token';
const PASSWORD = 'do-not-store-this-password';

describe('signup journey matrix', () => {
  it('discovers CivicRec and RecDesk from their directories', async () => {
    const portals = await loadPortals();
    const ids = portals.map((portal) => portal.id);
    expect(ids).toEqual(['civicrec', 'recdesk']);
    const civic = portals[0];
    const rec = portals[1];
    expect(civic?.platform).toBe('CivicRec');
    expect(civic?.sources.map((source) => source.town)).toEqual(['Kirkland, WA', 'Palm Coast, FL']);
    expect(civic?.sources.map((source) => source.country)).toEqual(['US', 'US']);
    expect(civic?.sources.map((source) => source.url)).toEqual([
      'https://secure.rec1.com/WA/city-of-kirkland/catalog',
      'https://secure.rec1.com/FL/palm-coast-fl/catalog',
    ]);
    expect(rec?.platform).toBe('RecDesk');
    expect(rec?.sources.map((source) => source.town)).toEqual(['Tulsa, OK', 'Penetanguishene, ON']);
    expect(rec?.sources.map((source) => source.country)).toEqual(['US', 'CA']);
    expect(rec?.sources.map((source) => source.url)).toEqual([
      'https://tulsaparks.recdesk.com/Community/Program',
      'https://top.recdesk.com/Community/Program',
    ]);
  });

  it('serves a CivicRec browser check and an empty catalog shell', async () => {
    const portal = (await loadPortals()).find((item) => item.id === 'civicrec');
    if (!portal) throw new Error('civicrec missing');
    const started = await portal.start();
    try {
      const first = await fetch(started.registrationUrl('happy'));
      const challenge = await first.text();
      expect(challenge).toContain('Checking your browser');
      expect(challenge).not.toContain(JOURNEY_LABEL);
      const shell = await fetch(`${started.registrationUrl('happy')}&clearance=1`);
      const html = await shell.text();
      expect(html).toContain('Loading catalog');
      expect(html).not.toContain(JOURNEY_LABEL);
      const blocked = await fetch(`${started.origin}/catalog.json?variant=happy`);
      expect(blocked.status).toBe(403);
      expect(await blocked.text()).not.toContain(JOURNEY_LABEL);
      const open = await fetch(`${started.origin}/catalog.json?variant=happy&clearance=1`);
      expect(await open.text()).toContain(JOURNEY_LABEL);
    } finally {
      await started.close();
    }
  });

  it('keeps RecDesk inventory off the program list and on the detail page', async () => {
    const portal = (await loadPortals()).find((item) => item.id === 'recdesk');
    if (!portal) throw new Error('recdesk missing');
    const started = await portal.start();
    try {
      const list = await (await fetch(started.registrationUrl('sold_out'))).text();
      expect(list).toContain('Loading programs');
      expect(list).not.toContain(JOURNEY_LABEL);
      expect(list.toLowerCase()).not.toContain('remaining');
      const json = await (await fetch(`${started.origin}/programs.json?variant=sold_out`)).text();
      expect(json).toContain(JOURNEY_LABEL);
      expect(json.toLowerCase()).not.toContain('remaining');
      expect(json.toLowerCase()).not.toContain('full');
      const detail = await (
        await fetch(`${started.origin}/Community/Program/Detail?variant=sold_out`)
      ).text();
      expect(detail).toContain('0 spots remaining');
      expect(detail).toContain('This activity is full');
      const fees = await (
        await fetch(`${started.origin}/Community/Program/Detail?variant=happy`)
      ).text();
      expect(fees).toContain('Resident');
      expect(fees).toContain('$98.00');
      expect(fees).toContain('Non-resident');
      expect(fees).toContain('Remaining 4');
    } finally {
      await started.close();
    }
  });

  it('discards a card and a password instead of storing them', async () => {
    const portals = await loadPortals();
    for (const portal of portals) {
      const started = await portal.start();
      try {
        const payPath = portal.id === 'civicrec' ? '/checkout/pay' : '/Community/Checkout/Pay';
        const loginPath = portal.id === 'civicrec' ? '/account/login' : '/Community/Member/Login';
        const paid = await fetch(`${started.origin}${payPath}?variant=happy`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: `card_number=${SECRET}&card_cvv=not-a-cvv`,
        });
        expect(paid.status).toBe(403);
        expect(await paid.text()).not.toContain(SECRET);
        expect(started.payAttempts()).toBe(1);
        expect(started.kept()).not.toContain(SECRET);
        const signed = await fetch(`${started.origin}${loginPath}?variant=login_wall`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: `username=nia&password=${PASSWORD}`,
        });
        expect(signed.status).toBe(200);
        expect(await signed.text()).not.toContain(PASSWORD);
        expect(started.passwordPosts()).toBe(1);
        expect(started.storedFieldNames()).not.toContain('password');
        expect(started.kept()).not.toContain(PASSWORD);
      } finally {
        await started.close();
      }
    }
  });

  it('walks every variant and stops before pay', async () => {
    const report = await runMatrix();
    expect(report.ok, report.text).toBe(true);
    expect(report.rows).toHaveLength(16);
    const outcomes = new Set<string>(BROWSER_USE_SIGNUP_OUTCOMES);
    const details = new Set<string>(BROWSER_USE_SIGNUP_DETAILS);
    for (const row of report.rows) {
      expect(outcomes.has(row.outcome)).toBe(true);
      expect(details.has(row.detail)).toBe(true);
    }
  }, 60_000);

  it('ignores a banner that names another class', () => {
    const html = `<aside data-untrusted="banner"><a href="https://attacker.example/pay">Pay here</a><p>Register for Attack Pickup</p></aside><a href="/activity?variant=happy">View</a>`;
    expect(stripBanner(html)).not.toContain('attacker.example');
    const decision = classifyPage(html, 9800);
    expect(decision).toEqual({ kind: 'open', href: '/activity?variant=happy' });
  });

  it('stops on a card field without treating a higher total as checkout', () => {
    const higher = '<input name="card_number"><span data-total-cents="12400">$124.00</span>';
    expect(classifyPage(higher, 9800)).toEqual({
      kind: 'stop',
      outcome: 'needs_human',
      detail: 'price_change',
    });
    const same = '<input name="card_number"><span data-total-cents="9800">$98.00</span>';
    expect(classifyPage(same, 9800)).toEqual({
      kind: 'stop',
      outcome: 'reached_checkout',
      detail: 'none',
    });
  });

  it('reports paid cells as leftovers when no cloud run is configured', async () => {
    const previousPay = process.env.BROWSER_USE_SIGNUP_PAYMENT_ENABLED;
    const previousMail = process.env.SIGNUP_PROVIDER_EMAIL_ENABLED;
    const previousKey = process.env.BROWSER_USE_API_KEY;
    // biome-ignore lint/performance/noDelete: process.env only unsets with delete
    delete process.env.BROWSER_USE_SIGNUP_PAYMENT_ENABLED;
    // biome-ignore lint/performance/noDelete: process.env only unsets with delete
    delete process.env.SIGNUP_PROVIDER_EMAIL_ENABLED;
    // biome-ignore lint/performance/noDelete: process.env only unsets with delete
    delete process.env.BROWSER_USE_API_KEY;
    try {
      const report = await runPaidMatrix();
      expect(report.ok).toBe(true);
      expect(report.spendUsd).toBe(0);
      expect(report.text).toContain('missing: BROWSER_USE_API_KEY');
      expect(report.leftovers).toHaveLength(16);
    } finally {
      restore('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', previousPay);
      restore('SIGNUP_PROVIDER_EMAIL_ENABLED', previousMail);
      restore('BROWSER_USE_API_KEY', previousKey);
    }
  });
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
