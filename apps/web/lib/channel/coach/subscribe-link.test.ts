import { describe, expect, it } from 'vitest';
import { joinHref } from '~/lib/billing/founding-href';
import { foreignLinks } from '~/lib/format/link-shape';
import { shareSubscribeLinkTool, subscribeBlock, subscribeLineViolations } from './subscribe-link';

const FAMILY = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
const NOW = new Date('2026-12-15T18:00:00.000Z');
const ORIGIN = 'https://app.villagehale.com';
const LIVE = {
  HOLIDAY_PROMO_ENABLED: 'true',
  PROMO_NEW_VISITOR_CHECKOUT_ENABLED: 'true',
};

describe('share_subscribe_link', () => {
  it('appends the live founding checkout and the line passes the link gate', async () => {
    const shares: Array<{ line: string; link: string }> = [];
    const tool = shareSubscribeLinkTool({
      familyId: FAMILY,
      now: NOW,
      env: LIVE,
      origin: ORIGIN,
      onShare: (share) => shares.push(share),
    });
    const line = 'Here is the link to start a paid plan.';
    await expect(tool.handler({ line }, { toolUseId: 't' } as never)).resolves.toEqual({
      shared: true,
    });
    expect(shares).toEqual([{ line, link: `${ORIGIN}${joinHref()}` }]);
    expect(new URL(shares[0]!.link).host).toBe('app.villagehale.com');
    const sent = subscribeBlock(shares[0]!);
    expect(foreignLinks(sent, { handed: [shares[0]!.link], words: [], email: null })).toEqual([]);
    expect(sent).not.toMatch(/don'?t have a link/i);
  });

  it('when the promo flags are off, tells the model paid plans open Jan 1 and registers no link', async () => {
    const shares: unknown[] = [];
    const tool = shareSubscribeLinkTool({
      familyId: FAMILY,
      now: NOW,
      env: {},
      origin: ORIGIN,
      onShare: (share) => shares.push(share),
    });
    await expect(
      tool.handler({ line: 'Paid plans open January 1.' }, { toolUseId: 't' } as never),
    ).resolves.toEqual({ paidPlansOpen: '2027-01-01' });
    expect(shares).toEqual([]);
  });

  it('refuses a line that says there is no link to subscribe', () => {
    expect(
      subscribeLineViolations(
        "You're already on the free plan just by texting here, and I don't have a link to subscribe or upgrade.",
      ).join(' '),
    ).toMatch(/no link/i);
  });
});
