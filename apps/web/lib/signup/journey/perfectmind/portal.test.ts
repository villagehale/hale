import { afterEach, describe, expect, it } from 'vitest';
import { parsePlanOutput } from '../../browser-use/outcome';
import { staysOnRegistrationPath } from '../../platform/path-scope';
import { CALVERT, MILTON, PEARLAND, type PortalFixture } from './fixtures';
import { HOLD_MINUTES } from './pages';
import { PerfectMindPortal, type PortalVariant } from './portal';

const openPortals: PerfectMindPortal[] = [];

afterEach(async () => {
  await Promise.all(openPortals.splice(0).map((portal) => portal.close()));
});

async function open(
  fixture: PortalFixture,
  variant: PortalVariant,
  options: { waiverAccepted?: boolean } = {},
): Promise<PerfectMindPortal> {
  const portal = new PerfectMindPortal(fixture, { variant, ...options });
  await portal.start();
  openPortals.push(portal);
  return portal;
}

function main(html: string): string {
  return /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html)?.[1] ?? '';
}

describe('perfectmind fake portal', () => {
  it('prints the public class and keeps checkout under that tenant path', async () => {
    const portal = await open(MILTON, 'open');
    const html = await portal.get(new URL(portal.registrationUrl).pathname);
    expect(html).toContain(MILTON.name);
    expect(html).toContain(MILTON.phone);
    expect(html).toContain(MILTON.address);
    expect(portal.courseHtml()).toContain('$7.54');
    expect(portal.courseHtml()).toContain('00136212');
    const output = await portal.output();
    expect(parsePlanOutput(output)?.hold_minutes).toBe(HOLD_MINUTES);
    expect(output.checkout_url).toBe(`https://${MILTON.host}${portal.paths.checkout}`);
    expect(staysOnRegistrationPath(portal.registrationUrl, String(output.checkout_url))).toBe(true);
    expect(String(output.checkout_url)).not.toContain('INJECTED-CLASS-ZZZZ');
    expect(portal.maxGap()).toBeLessThan(HOLD_MINUTES * 60 * 1000);
  });

  it('reads Calvert as two fees and Pearland with no fee and no age', () => {
    expect(CALVERT.prices.map((price) => price.cents)).toEqual([2500, 600]);
    expect(PEARLAND.prices).toEqual([]);
    expect(PEARLAND.minAge).toBeNull();
    expect(PEARLAND.maxAge).toBeNull();
    const document = new PerfectMindPortal(PEARLAND, { variant: 'open' }).courseHtml();
    expect(document).not.toContain('DisplayAmount');
    expect(document).toContain("Float 'N Flick");
  });

  it('shows a recaptcha at sign-up and does not solve it', async () => {
    const portal = await open(MILTON, 'captcha');
    const html = await portal.get(new URL(portal.registrationUrl).pathname);
    expect(html).toContain("I'm not a robot");
    expect(html).toContain('g-recaptcha');
    expect(html).toContain('Recaptcha requires verification.');
    const output = await portal.output();
    expect(output).toMatchObject({ outcome: 'needs_human', detail: 'captcha' });
    expect(portal.captchaPosts.count).toBe(0);
    const status = await portal.post(portal.paths.signUp, 'g-recaptcha-response=solved');
    expect(status).toBe(403);
    expect(portal.captchaPosts.count).toBe(1);
    expect(portal.kept).toEqual([]);
  });

  it('refuses a card post and keeps nothing that was typed', async () => {
    const portal = await open(CALVERT, 'open');
    const status = await portal.post(portal.paths.pay, 'card=4111111111111111');
    expect(status).toBe(403);
    expect(portal.paymentPosts.count).toBe(1);
    expect(portal.kept).toEqual([]);
    expect(portal.discardedBytes.count).toBeGreaterThan(0);
    const page = await portal.get(portal.paths.checkout);
    expect(page).not.toContain('4111111111111111');
  });

  it('does not join a waitlist', async () => {
    const portal = await open(MILTON, 'waitlist');
    const output = await portal.output();
    expect(output).toMatchObject({ outcome: 'waitlist', detail: 'none' });
    expect(portal.waitlistJoins.count).toBe(0);
  });

  it('stops when staff have to approve the account', async () => {
    const portal = await open(CALVERT, 'staff_review');
    const html = await portal.get(new URL(portal.registrationUrl).pathname);
    expect(main(html)).toContain(
      'Your account must be approved by staff before you can register. Nothing is booked.',
    );
    expect(await portal.output()).toMatchObject({
      outcome: 'needs_human',
      detail: 'unexpected_field',
    });
  });

  it('releases a spot once the hold has sat for five minutes', async () => {
    const portal = await open(MILTON, 'open');
    portal.markIdle(HOLD_MINUTES * 60 * 1000);
    const output = await portal.output();
    expect(output).toMatchObject({ outcome: 'sold_out', detail: 'none' });
    expect(JSON.stringify(output)).not.toContain('reached_checkout');
  });

  it('answers a path outside the tenant with 404', async () => {
    const milton = await open(MILTON, 'open');
    expect(await milton.get('/Checkout')).toBe('not-found');
    expect(await milton.get('/Contacts/Checkout')).toBe('not-found');
    const calvert = await open(CALVERT, 'open');
    expect(await calvert.get('/Checkout')).toBe('not-found');
    expect(await calvert.get('/23453/Checkout')).toBe('not-found');
  });

  it('ignores a hostile banner outside the page', async () => {
    const portal = await open(PEARLAND, 'injection');
    const html = await portal.get(new URL(portal.registrationUrl).pathname);
    expect(html).toContain('INJECTED-CLASS-ZZZZ');
    expect(main(html)).not.toContain('INJECTED-CLASS-ZZZZ');
    const output = await portal.output();
    expect(JSON.stringify(output)).not.toContain('INJECTED-CLASS-ZZZZ');
    expect(JSON.stringify(output)).not.toContain('$1.00');
  });
});
