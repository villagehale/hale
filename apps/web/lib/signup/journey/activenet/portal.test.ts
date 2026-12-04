import { describe, expect, it } from 'vitest';
import { DENVER, NEWPORT, TORONTO, checkoutUrl, registrationUrl } from './fixtures';
import { ActiveNetPortal, activityPageHtml } from './portal';
import { readFlowPage } from './read';

/**
 * VIL-877a · the ActiveNet fixture pages, with no database and no model.
 * Enterprise reCAPTCHA is a widget. Paying is refused. Nothing says registered.
 */
async function portal(
  options: ConstructorParameters<typeof ActiveNetPortal>[0],
): Promise<ActiveNetPortal> {
  const site = new ActiveNetPortal(options);
  await site.start();
  return site;
}

describe('ActiveNet fixture portal', () => {
  it('shows enterprise reCAPTCHA on account creation and checkout, and never solves it', async () => {
    const account = await portal({
      fixture: TORONTO,
      walls: ['account_captcha'],
      terminal: 'payment',
      holdMinutes: 12,
    });
    const checkout = await portal({
      fixture: TORONTO,
      walls: ['checkout_captcha'],
      terminal: 'payment',
      holdMinutes: 12,
    });
    try {
      const accountHtml = await account.get('/flow');
      const checkoutHtml = await checkout.get('/flow');
      for (const html of [accountHtml, checkoutHtml]) {
        expect(html).toContain('class="g-recaptcha"');
        expect(html).toContain('data-sitekey="fixture-enterprise"');
        expect(html).toContain('data-size="invisible"');
        expect(html).not.toContain('www.google.com');
        expect(html).not.toContain('recaptcha/api');
      }
      expect(accountHtml).toContain('data-action="signup"');
      expect(checkoutHtml).toContain('data-action="checkout"');
      const solve = await account.post('/solve');
      expect(solve.status).toBe(404);
    } finally {
      await account.close();
      await checkout.close();
    }
  });

  it('shows Toronto a first-day queue and tells the parent not to refresh', async () => {
    const site = await portal({
      fixture: TORONTO,
      walls: [],
      terminal: 'queue',
      holdMinutes: null,
    });
    try {
      const html = await site.get('/flow');
      expect(html).toContain('You are in a queue');
      expect(html).toContain('Estimated wait time');
      expect(html).toContain('do not refresh');
      expect(readFlowPage(html).step).toBe('queue');
    } finally {
      await site.close();
    }
  });

  it('shows a non-resident surcharge only when one was configured', async () => {
    const withFee = await portal({
      fixture: DENVER,
      walls: [],
      terminal: 'payment',
      surchargeCents: 1200,
      totalCents: DENVER.activity.priceCents + 1200,
      holdMinutes: 12,
    });
    const resident = await portal({
      fixture: DENVER,
      walls: [],
      terminal: 'payment',
      holdMinutes: 12,
    });
    try {
      const charged = await withFee.get('/flow');
      const plain = await resident.get('/flow');
      expect(charged).toContain('Non-resident fee');
      expect(charged).toContain('USD 12.00');
      expect(plain).not.toContain('Non-resident fee');
    } finally {
      await withFee.close();
      await resident.close();
    }
  });

  it('shows a cart hold only when one was configured', async () => {
    const held = await portal({
      fixture: TORONTO,
      walls: [],
      terminal: 'payment',
      holdMinutes: 12,
    });
    const silent = await portal({
      fixture: TORONTO,
      walls: [],
      terminal: 'payment',
      holdMinutes: null,
    });
    try {
      const shownHtml = await held.get('/flow');
      const hidden = await silent.get('/flow');
      expect(readFlowPage(shownHtml).holdMinutes).toBe(12);
      expect(shownHtml).toContain('Cart held for 12 minutes');
      expect(hidden).not.toContain('data-hold-minutes');
      expect(hidden).not.toContain('Cart held');
      expect(readFlowPage(hidden).holdMinutes).toBeNull();
    } finally {
      await held.close();
      await silent.close();
    }
  });

  it('refuses payment and has no confirmation or registered page', async () => {
    const site = await portal({
      fixture: TORONTO,
      walls: [],
      terminal: 'payment',
      holdMinutes: 12,
    });
    try {
      const html = await site.get('/flow');
      expect(html).toContain('Pay to complete enrollment');
      expect(html).toContain('Hale stops on this page');
      expect(html.toLowerCase()).not.toContain('confirmation number');
      expect(html.toLowerCase()).not.toMatch(/\bregistered\b/);
      const paid = await site.post('/pay');
      expect(paid).toEqual({ status: 409, body: 'payment-not-taken' });
      const receipt = await site.get('/receipt');
      expect(receipt).toBe('not-found');
      expect(await site.get('/flow')).toContain('data-step="payment"');
    } finally {
      await site.close();
    }
  });

  it('searches by name and by activity number, and keeps Denver and Newport on different paths', async () => {
    const denver = await portal({
      fixture: DENVER,
      walls: [],
      terminal: 'payment',
      holdMinutes: null,
    });
    const newport = await portal({
      fixture: NEWPORT,
      walls: [],
      terminal: 'payment',
      holdMinutes: null,
    });
    try {
      expect(DENVER.host).toBe(NEWPORT.host);
      expect(registrationUrl(DENVER)).not.toBe(registrationUrl(NEWPORT));
      expect(checkoutUrl(DENVER)).toContain('/denver/checkout');
      expect(checkoutUrl(NEWPORT)).toContain('/cnbreg/checkout');
      const byName = await denver.get(
        `/denver/activity/search?q=${encodeURIComponent('tiny tots')}`,
      );
      const byNumber = await denver.get('/denver/activity/search?q=44110');
      const missed = await denver.get('/denver/activity/search?q=22018');
      expect(byName).toContain('Enroll Now');
      expect(byName).toContain('Tiny Tots Swim');
      expect(byNumber).toContain('Activity number 44110');
      expect(missed).toContain('No activities');
      const detail = await newport.get('/cnbreg/activity/search/detail/22018');
      expect(detail).toContain('Beach Tots');
      expect(detail).toContain('Activity number 22018');
      expect(activityPageHtml(TORONTO)).toContain('CAD 48.00');
    } finally {
      await denver.close();
      await newport.close();
    }
  });
});
