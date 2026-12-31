import { describe, expect, it, vi } from 'vitest';
import {
  type CdpConnector,
  loadPlaywrightCore,
  playwrightSessionSeeder,
  portalSessionOnly,
} from './seed';
import type { ProviderStorageState } from './vault';

// No browser and no network: the CDP client is a fake. BROWSER_USE_API_KEY stays unset.
function fakeConnector() {
  const addCookies = vi.fn(async () => undefined);
  const close = vi.fn(async () => undefined);
  const connectOverCDP = vi.fn(async () => ({
    contexts: () => [{ addCookies, newPage: vi.fn() }],
    close,
  }));
  return {
    connector: { connectOverCDP } as unknown as CdpConnector,
    connectOverCDP,
    addCookies,
    close,
  };
}

const STATE = {
  cookies: [{ name: 'sid', value: 'x', domain: 'provider.test', path: '/' }],
  origins: [],
} as never;

describe('playwrightSessionSeeder', () => {
  it('is never null, so a fresh profile is not reported seed_unavailable', () => {
    expect(process.env.BROWSER_USE_API_KEY ?? '').toBe('');
    expect(playwrightSessionSeeder()).not.toBeNull();
  });

  it('loads the CDP client lazily, once, and seeds cookies', async () => {
    const fake = fakeConnector();
    const load = vi.fn(async () => fake.connector);
    const seeder = playwrightSessionSeeder(load);
    expect(load).not.toHaveBeenCalled();
    await seeder.seed('wss://cdp.example.test/x', STATE);
    await seeder.seed('wss://cdp.example.test/x', STATE);
    expect(load).toHaveBeenCalledTimes(1);
    expect(fake.connectOverCDP).toHaveBeenCalledWith('wss://cdp.example.test/x');
    expect(fake.addCookies).toHaveBeenCalledTimes(2);
    expect(fake.close).toHaveBeenCalledTimes(2);
  });

  it('surfaces a load failure from seed and retries the load next time', async () => {
    const fake = fakeConnector();
    const load = vi
      .fn<() => Promise<CdpConnector>>()
      .mockRejectedValueOnce(new Error('missing'))
      .mockResolvedValueOnce(fake.connector);
    const seeder = playwrightSessionSeeder(load);
    await expect(seeder.seed('wss://cdp.example.test/x', STATE)).rejects.toThrow('missing');
    await seeder.seed('wss://cdp.example.test/x', STATE);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('resolves chromium from the real playwright-core dependency through import()', async () => {
    const chromium = await loadPlaywrightCore();
    expect(typeof chromium.connectOverCDP).toBe('function');
  });
});

describe('portalSessionOnly', () => {
  const NOW = new Date('2026-10-21T15:00:00.000Z');
  const HOST = 'oakridge.perfectmind.com';
  const URL_ = `https://${HOST}/Clients/BookMe4LandingPages`;
  const cookie = (
    domain: string,
    over: Partial<ProviderStorageState['cookies'][number]> = {},
  ): ProviderStorageState['cookies'][number] => ({
    name: 'sid',
    value: `from ${domain}`,
    domain,
    path: '/',
    expires: -1,
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    ...over,
  });
  const seeded = (
    cookies: ProviderStorageState['cookies'],
    url = URL_,
  ): ProviderStorageState['cookies'] =>
    portalSessionOnly({ cookies, origins: [] }, url, NOW).cookies;

  it.each([
    ['its own host', HOST],
    ['its own host, for subdomains too', `.${HOST}`],
    ['its own host in capitals', HOST.toUpperCase()],
    ['the parent domain', '.perfectmind.com'],
  ])('keeps a cookie of %s, as the exact host', (_, domain) => {
    expect(seeded([cookie(domain)])).toEqual([{ ...cookie(domain), domain: HOST }]);
  });

  it.each([
    ['a bank', '.bank.example'],
    ['a second tenant', 'elmwood.perfectmind.com'],
    ['a second tenant, for subdomains too', '.elmwood.perfectmind.com'],
    ['the parent host alone', 'perfectmind.com'],
    ['a child of this host', `.www.${HOST}`],
    ['a look-alike of the parent', '.evilperfectmind.com'],
    ['a look-alike of the host', `evil${HOST}`],
    ['half a label', '.ridge.perfectmind.com'],
    ['a host that only ends like this one', 'ridge.perfectmind.com'],
    ['a bare suffix with no dot boundary', '.mind.com'],
    ['a public suffix, which no browser stores', '.com'],
    ['nothing but a dot', '.'],
    ['an empty label', '..perfectmind.com'],
  ])('drops a cookie of %s', (_, domain) => {
    expect(seeded([cookie(domain), cookie(HOST, { name: 'own' })])).toEqual([
      cookie(HOST, { name: 'own' }),
    ]);
  });

  it('a domain cookie of a shared-hosting suffix or of half an address reaches no host', () => {
    expect(seeded([cookie('.github.io')], 'https://rec.github.io/')).toEqual([]);
    expect(seeded([cookie('.on.ca')], 'https://town.on.ca/')).toEqual([]);
    expect(seeded([cookie('.113.10')], 'https://203.0.113.10/')).toEqual([]);
    expect(seeded([cookie('203.0.113.10')], 'https://203.0.113.10/')).toHaveLength(1);
    expect(seeded([cookie('.town.on.ca')], 'https://rec.town.on.ca/')).toHaveLength(1);
  });

  it('drops a cookie that has expired and keeps one that has not', () => {
    const at = NOW.getTime() / 1000;
    const live = cookie(HOST, { name: 'live', expires: at + 1 });
    expect(seeded([cookie(HOST, { name: 'old', expires: at }), live])).toEqual([live]);
  });

  it("the host's own cookie wins over a parent domain's of the same name and path, in any order", () => {
    const own = cookie(HOST);
    const parent = cookie('.perfectmind.com');
    const elsewhere = cookie('.perfectmind.com', { path: '/Clients' });
    const kept = [own, { ...elsewhere, domain: HOST }];
    expect(seeded([own, parent, elsewhere])).toEqual(kept);
    expect(seeded([parent, own, elsewhere])).toEqual(kept);
    const nearer = cookie(`.${HOST}`, { value: 'nearer' });
    expect(seeded([nearer, parent])).toEqual([{ ...nearer, domain: HOST }]);
    expect(seeded([parent, nearer])).toEqual([{ ...nearer, domain: HOST }]);
    expect(seeded([nearer, own])).toEqual([own]);
    expect(seeded([own, nearer])).toEqual([own]);
  });

  it('keeps a Toronto catalog-host cookie when the registration URL is the catalog host', () => {
    const catalog = 'ca.apm.activecommunities.com';
    const anc = 'anc.ca.apm.activecommunities.com';
    const kept = portalSessionOnly(
      { cookies: [cookie(`.${catalog}`), cookie(anc, { name: 'anc' })], origins: [] },
      `https://${catalog}/toronto/activity/search/detail/219213`,
      NOW,
    ).cookies;
    expect(kept.map((item) => item.domain)).toEqual([anc, anc]);
  });

  it('keeps local storage of exactly this origin, and opens that origin and no page of it', () => {
    const localStorage = [{ name: 'token', value: 't' }];
    const of = (origin: string) =>
      portalSessionOnly({ cookies: [], origins: [{ origin, localStorage }] }, URL_, NOW).origins;
    expect(of(`https://${HOST}`)).toEqual([{ origin: `https://${HOST}`, localStorage }]);
    expect(of(`https://${HOST}/Account/Logout?now=1`)).toEqual([
      { origin: `https://${HOST}`, localStorage },
    ]);
    for (const foreign of [
      'https://perfectmind.com',
      'https://elmwood.perfectmind.com',
      `https://evil${HOST}`,
      `https://${HOST}.evil.example`,
      `https://${HOST}@evil.example`,
      `http://${HOST}`,
      `https://${HOST}:8443`,
      'https://bank.example',
    ]) {
      expect(of(foreign), foreign).toEqual([]);
    }
  });
});
