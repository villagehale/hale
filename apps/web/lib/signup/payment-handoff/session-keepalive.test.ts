import { describe, expect, it } from 'vitest';
import type { PageWitnessPorts } from '../browser-use/page-witness';
import { type KeepAlivePage, keepPaymentSessionAlive } from './session-keepalive';

const ACTIVNET = 'anc.ca.apm.activecommunities.com';
const CHECKOUT = `https://${ACTIVNET}/toronto/newcart/checkout`;
const OTHER = 'https://register.example-rec.test/Checkout';

function fakePage(input: {
  url: string;
  dialog?: boolean;
  yesCount?: number;
  refreshOk?: boolean;
}): KeepAlivePage & { clicks: string[]; fetches: number } {
  const state = { dialog: input.dialog === true, clicks: [] as string[], fetches: 0 };
  const page: KeepAlivePage & { clicks: string[]; fetches: number } = {
    clicks: state.clicks,
    get fetches() {
      return state.fetches;
    },
    url: () => input.url,
    locator: (selector: string) => ({
      count: async () => (selector === '.extend-session-confirm' && state.dialog ? 1 : 0),
      getByRole: (_role, options) => ({
        count: async () => {
          if (!state.dialog) return 0;
          return options.name.test('Yes') ? (input.yesCount ?? 1) : 0;
        },
        click: async () => {
          state.clicks.push('Yes');
          state.dialog = false;
        },
      }),
    }),
    evaluate: async () => {
      state.fetches += 1;
      return (input.refreshOk ?? true) as never;
    },
  };
  return page;
}

function portsFor(page: KeepAlivePage): PageWitnessPorts {
  return {
    getCdpUrl: async () => 'ws://keep-alive.fixture',
    connect: async () =>
      ({
        contexts: () => [{ pages: () => [page] }],
        close: async () => undefined,
      }) as never,
  };
}

describe('payment session keep-alive', () => {
  it('clicks only the stay-signed-in Yes button and does not refresh over it', async () => {
    const page = fakePage({ url: CHECKOUT, dialog: true });
    expect(
      await keepPaymentSessionAlive(portsFor(page), { browserId: 'b1', providerHost: ACTIVNET }),
    ).toBe('extended');
    expect(page.clicks).toEqual(['Yes']);
    expect(page.fetches).toBe(0);
  });

  it('does not click Yes when the stay-signed-in dialog has no single Yes button', async () => {
    const page = fakePage({ url: CHECKOUT, dialog: true, yesCount: 0 });
    expect(
      await keepPaymentSessionAlive(portsFor(page), { browserId: 'b1', providerHost: ACTIVNET }),
    ).toBe('dialog_unanswered');
    expect(page.clicks).toEqual([]);
    expect(page.fetches).toBe(0);
  });

  it('refreshes an ActiveNet checkout that has no timeout dialog', async () => {
    const page = fakePage({ url: CHECKOUT });
    expect(
      await keepPaymentSessionAlive(portsFor(page), { browserId: 'b1', providerHost: ACTIVNET }),
    ).toBe('refreshed');
    expect(page.clicks).toEqual([]);
    expect(page.fetches).toBe(1);
  });

  it('on another provider, refreshes the page and never looks for a payment Yes', async () => {
    const page = fakePage({ url: OTHER });
    expect(
      await keepPaymentSessionAlive(portsFor(page), {
        browserId: 'b1',
        providerHost: 'register.example-rec.test',
      }),
    ).toBe('refreshed');
    expect(page.clicks).toEqual([]);
    expect(page.fetches).toBe(1);
  });

  it('does nothing on a host that is not the provider', async () => {
    const page = fakePage({ url: 'https://pay.evil.test/Checkout', dialog: true });
    expect(
      await keepPaymentSessionAlive(portsFor(page), { browserId: 'b1', providerHost: ACTIVNET }),
    ).toBe('other_host');
    expect(page.clicks).toEqual([]);
    expect(page.fetches).toBe(0);
  });

  it('names a missing browser and a missing CDP address', async () => {
    expect(
      await keepPaymentSessionAlive(
        { getCdpUrl: async () => null },
        { browserId: null, providerHost: ACTIVNET },
      ),
    ).toBe('no_browser');
    expect(
      await keepPaymentSessionAlive(
        { getCdpUrl: async () => null },
        { browserId: 'b1', providerHost: ACTIVNET },
      ),
    ).toBe('no_cdp');
  });
});
