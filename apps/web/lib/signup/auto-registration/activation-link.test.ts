import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACTIVATION_LINK_TIMEOUT_MS,
  canonicalActivationLink,
  extractActivationLink,
  takeActivationLink,
} from './activation-link';
import { openActivationLinkInBrowser } from './activation-open';
import { readGmailActivationLink } from './verify-gmail';
import { activationMailSearch, readVerification, verificationSearch } from './verify-mail';

const dir = dirname(fileURLToPath(import.meta.url));
const toronto = readFileSync(join(dir, 'fixtures/toronto-activation-email.txt'), 'utf8');
const richmond = readFileSync(join(dir, 'fixtures/richmond-hill-activation-email.txt'), 'utf8');
const ajax = readFileSync(join(dir, 'fixtures/ajax-approval-email.txt'), 'utf8');

function gmailMessage(input: { internalDate: string; to: string; href: string }): Response {
  return Response.json({
    internalDate: input.internalDate,
    payload: {
      headers: [
        { name: 'From', value: 'City <city@active.com>' },
        { name: 'To', value: input.to },
      ],
      mimeType: 'text/html',
      body: {
        data: Buffer.from(`<a href="${input.href}">Activate</a>`).toString('base64url'),
      },
    },
  });
}

const TORONTO = 'anc.ca.apm.activecommunities.com';
const TORONTO_LINK =
  'https://anc.ca.apm.activecommunities.com/toronto/ActiveNet_Login/NewAccountActivation?id=fixture-toronto-token';
const RICHMOND_LINK = 'https://ca.activenetwork.com/servlet/AcctActivate?token=fixture-rh-token';

describe('activation links', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the typed-code search and the typed code on a provider-host message', () => {
    const since = new Date('2026-12-07T08:00:00.000Z');
    expect(verificationSearch({ providerHost: TORONTO, since })).toEqual({
      q: `from:${TORONTO} after:${Math.floor(since.getTime() / 1000)}`,
      maxResults: 1,
    });
    expect(
      readVerification(
        {
          from: `City <noreply@${TORONTO}>`,
          body: 'Your verification code is 482913.',
        },
        TORONTO,
      ),
    ).toEqual({ kind: 'code', value: '482913' });
  });

  it('reads the Toronto link and refuses the others in that message', () => {
    expect(extractActivationLink(toronto, TORONTO)).toBe(TORONTO_LINK);
    expect(
      readVerification({ from: 'City of Toronto <toronto@active.com>', body: toronto }, TORONTO),
    ).toEqual({ kind: 'link', value: TORONTO_LINK });
    expect(
      canonicalActivationLink('http://anc.ca.apm.activecommunities.com/toronto/x', TORONTO),
    ).toBe(null);
    expect(canonicalActivationLink('https://www.toronto.ca/recreation', TORONTO)).toBeNull();
    expect(canonicalActivationLink('https://evil.example/activate', TORONTO)).toBeNull();
    expect(
      canonicalActivationLink('https://anc.apm.activecommunities.com/denver/x', TORONTO),
    ).toBeNull();
    expect(
      canonicalActivationLink(
        'https://user:pass@anc.ca.apm.activecommunities.com/toronto/x',
        TORONTO,
      ),
    ).toBeNull();
    expect(canonicalActivationLink('https://activenetwork.com.evil.test/x', TORONTO)).toBeNull();
    expect(canonicalActivationLink('https://notactivenetwork.com/x', TORONTO)).toBeNull();
  });

  it('accepts anprod.active.com and anprodca.active.com on either ActiveNet host', () => {
    const providers = ['anc.apm.activecommunities.com', 'anc.ca.apm.activecommunities.com'];
    const hosts = ['anprod.active.com', 'anprodca.active.com'];
    for (const provider of providers) {
      for (const host of hosts) {
        const url = `https://${host}/activate?id=fixture-token`;
        expect(canonicalActivationLink(url, provider)).toBe(url);
      }
      expect(canonicalActivationLink('https://evil.active.com/activate', provider)).toBeNull();
      expect(
        canonicalActivationLink('https://anprod.active.com.evil.com/activate', provider),
      ).toBeNull();
      expect(
        canonicalActivationLink('https://anprodca.active.com.evil.com/activate', provider),
      ).toBeNull();
      expect(
        canonicalActivationLink('https://evil.anprod.active.com/activate', provider),
      ).toBeNull();
      expect(
        canonicalActivationLink('https://evil.anprodca.active.com/activate', provider),
      ).toBeNull();
      expect(canonicalActivationLink('https://active.com/activate', provider)).toBeNull();
    }
    expect(
      canonicalActivationLink('https://anprod.active.com/activate', 'register.example.com'),
    ).toBeNull();
    expect(
      canonicalActivationLink('https://anprodca.active.com/activate', 'register.example.com'),
    ).toBeNull();
  });

  it('prefers the Richmond Hill activenetwork link over the city homepage', () => {
    expect(extractActivationLink(richmond, TORONTO)).toBe(RICHMOND_LINK);
    expect(canonicalActivationLink('https://www.activenetwork.com/activate?token=a', TORONTO)).toBe(
      'https://www.activenetwork.com/activate?token=a',
    );
  });

  it('returns nothing for a staff-approval note, including its digits', () => {
    expect(extractActivationLink(ajax, TORONTO)).toBeNull();
    expect(
      readVerification({ from: 'Town of Ajax <ajax@active.com>', body: ajax }, TORONTO),
    ).toBeNull();
    expect(
      readVerification(
        { from: 'phish@active.com.evil.test', body: `Open ${TORONTO_LINK}` },
        TORONTO,
      ),
    ).toBeNull();
  });

  it('does not log the message or the token', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(extractActivationLink(toronto, TORONTO)).toBe(TORONTO_LINK);
    const logged = [info, warn, error]
      .flatMap((spy) => spy.mock.calls.flat().map(String))
      .join(' ');
    expect(logged).not.toContain('fixture-toronto-token');
    expect(logged).not.toContain('Dear Test Parent');
  });

  it('searches the whole mailbox for vendor mail and never a send', () => {
    const since = new Date('2026-12-07T08:00:00.000Z');
    const query = activationMailSearch({
      providerHost: TORONTO,
      since,
      accountEmail: 'test.parent@example.com',
    });
    expect(query?.maxResults).toBe(5);
    expect(query?.q).toContain('in:anywhere');
    expect(query?.q).toContain('from:active.com');
    expect(query?.q).toContain('from:activenetwork.com');
    expect(query?.q).toContain(`from:${TORONTO}`);
    expect(query?.q).toContain('to:"test.parent@example.com"');
    expect(query?.q).toContain(`after:${Math.floor(since.getTime() / 1000)}`);
    expect(
      activationMailSearch({
        providerHost: TORONTO,
        since,
        accountEmail: 'parent+city@example.com',
      })?.q,
    ).toContain('to:"parent+city@example.com"');
    expect(activationMailSearch({ providerHost: 'register.example.com', since })).toBeNull();
  });

  it('rejects a port or userinfo on every allowed host', () => {
    const providers = ['anc.apm.activecommunities.com', 'anc.ca.apm.activecommunities.com'];
    const vendorHosts = [
      'activenetwork.com',
      'www.activenetwork.com',
      'ca.activenetwork.com',
      'anprod.active.com',
      'anprodca.active.com',
    ];
    const ports = ['8443', '444', '443'];
    for (const provider of providers) {
      const hosts = [provider, `www.${provider}`, ...vendorHosts];
      for (const host of hosts) {
        const plain = `https://${host}/activate?id=fixture-token`;
        expect(canonicalActivationLink(plain, provider), plain).toBe(plain);
        for (const port of ports) {
          expect(
            canonicalActivationLink(`https://${host}:${port}/activate?id=fixture-token`, provider),
            `${host}:${port}`,
          ).toBeNull();
        }
        expect(
          canonicalActivationLink(`https://user:pass@${host}/activate?id=fixture-token`, provider),
        ).toBeNull();
        expect(
          canonicalActivationLink(`https://user@${host}/activate?id=fixture-token`, provider),
        ).toBeNull();
      }
    }
  });

  it('reads a recorded Toronto message from Gmail and does not call send', async () => {
    const urls: string[] = [];
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const fetchImpl = (async (url: string) => {
      urls.push(String(url));
      if (String(url).includes('/messages?')) {
        return new Response(JSON.stringify({ messages: [{ id: 'm9' }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          payload: {
            headers: [
              { name: 'From', value: 'City of Toronto <toronto@active.com>' },
              { name: 'To', value: 'Test Parent <test.parent@example.com>' },
            ],
            mimeType: 'text/html',
            body: {
              data: Buffer.from(
                `<a href="${TORONTO_LINK.replaceAll('&', '&amp;')}">Activate</a>`,
              ).toString('base64url'),
            },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const read = await readGmailActivationLink({
      accessToken: 'token',
      providerHost: TORONTO,
      since: new Date('2026-12-07T08:00:00.000Z'),
      accountEmail: 'test.parent@example.com',
      fetchImpl,
    });
    expect(read).toEqual({ ok: true, link: TORONTO_LINK });
    expect(urls[0]).toContain('in%3Aanywhere');
    expect(urls.join(' ')).not.toContain('/send');
    expect(info.mock.calls.flat().map(String).join(' ')).not.toContain('fixture-toronto-token');
  });

  it('reads an inbox message the search index has not listed yet', async () => {
    const alias = 'parent+city@example.com';
    const other = 'parent+other@example.com';
    const link =
      'https://anprodca.active.com/fixturetown/servlet/OnlineActivate.sdi?id=fixture-ca-token';
    const since = new Date('2026-12-08T23:30:00.000Z');
    const fresh = String(since.getTime() + 60_000);
    const urls: string[] = [];
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchImpl = (async (url: string) => {
      const text = String(url);
      urls.push(text);
      if (text.includes('q=')) return Response.json({ messages: [] });
      if (text.includes('labelIds=INBOX')) {
        return Response.json({ messages: [{ id: 'other' }, { id: 'fresh' }] });
      }
      if (text.includes('/messages/other')) {
        return gmailMessage({
          internalDate: fresh,
          to: other,
          href: link,
        });
      }
      if (text.includes('/messages/fresh')) {
        return gmailMessage({
          internalDate: fresh,
          to: `Parent <${alias}>`,
          href: link,
        });
      }
      return new Response('missing', { status: 404 });
    }) as typeof fetch;
    const read = await readGmailActivationLink({
      accessToken: 'token',
      providerHost: TORONTO,
      since,
      accountEmail: alias,
      fetchImpl,
    });
    expect(read).toEqual({ ok: true, link });
    expect(urls[0]).toContain('in%3Aanywhere');
    expect(urls[0]).toContain('parent%2Bcity');
    expect(urls.some((item) => item.includes('labelIds=INBOX'))).toBe(true);
    expect(urls.join(' ')).not.toContain('/send');
    const logged = [info, warn, error]
      .flatMap((spy) => spy.mock.calls.flat().map(String))
      .join(' ');
    expect(logged).not.toContain('fixture-ca-token');
  });

  it('ignores an activation mail older than the window and one for another alias', async () => {
    const alias = 'parent+city@example.com';
    const staleLink =
      'https://anprodca.active.com/fixturetown/servlet/OnlineActivate.sdi?id=fixture-stale-token';
    const since = new Date('2026-12-08T23:30:00.000Z');
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const fetchImpl = (async (url: string) => {
      const text = String(url);
      if (text.includes('q=')) return Response.json({ messages: [] });
      if (text.includes('labelIds=INBOX')) return Response.json({ messages: [{ id: 'stale' }] });
      if (text.includes('labelIds=SPAM')) return Response.json({ messages: [] });
      if (text.includes('/messages/stale')) {
        return gmailMessage({
          internalDate: String(since.getTime() - 60_000),
          to: alias,
          href: staleLink,
        });
      }
      return new Response('missing', { status: 404 });
    }) as typeof fetch;
    const read = await readGmailActivationLink({
      accessToken: 'token',
      providerHost: TORONTO,
      since,
      accountEmail: alias,
      fetchImpl,
    });
    expect(read).toEqual({ ok: false, reason: 'none' });
    expect(info.mock.calls.flat().map(String).join(' ')).not.toContain('fixture-stale-token');
  });

  it('stops at once on a staff-approval note and does not wait out the link timeout', async () => {
    let now = Date.parse('2026-12-07T08:00:00.000Z');
    const sleeps: number[] = [];
    const taken = await takeActivationLink({
      read: async () => ({ status: 'pending_approval' }),
      providerHost: TORONTO,
      now: () => new Date(now),
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(taken).toEqual({ ok: false, detail: 'pending_approval' });
    expect(sleeps).toEqual([]);
  });

  it('signs in at once when the note is already approved and does not wait out the timeout', async () => {
    let now = Date.parse('2026-12-07T08:00:00.000Z');
    const atMs = now - 30_000;
    const sleeps: number[] = [];
    const taken = await takeActivationLink({
      read: async () => ({ status: 'approved', atMs }),
      providerHost: TORONTO,
      now: () => new Date(now),
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(taken).toEqual({ ok: false, detail: 'account_approved', atMs });
    expect(sleeps).toEqual([]);
  });

  it('fails closed when no link arrives before the timeout', async () => {
    let now = Date.parse('2026-12-07T08:00:00.000Z');
    const read = vi.fn(async () => ({ status: 'none' as const }));
    const taken = await takeActivationLink({
      read,
      providerHost: TORONTO,
      now: () => new Date(now),
      sleep: async (ms) => {
        now += ms;
      },
    });
    expect(taken).toEqual({ ok: false, detail: 'activation_link_timeout' });
    expect(read.mock.calls.length).toBeGreaterThan(1);
    expect(now - Date.parse('2026-12-07T08:00:00.000Z')).toBeGreaterThanOrEqual(
      ACTIVATION_LINK_TIMEOUT_MS,
    );
  });

  it('refuses a link that is not on an allowed host and does not wait', async () => {
    const read = vi.fn(async () => ({ status: 'link' as const, url: 'https://evil.example/x' }));
    const taken = await takeActivationLink({
      read,
      providerHost: TORONTO,
      now: () => new Date('2026-12-07T08:00:00.000Z'),
      sleep: async () => {
        throw new Error('should not poll');
      },
    });
    expect(taken).toEqual({ ok: false, detail: 'activation_link_refused' });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('opens an allowed link on the existing page and disconnects', async () => {
    const gone: string[] = [];
    const closed: string[] = [];
    const opened = await openActivationLinkInBrowser({
      url: TORONTO_LINK,
      providerHost: TORONTO,
      getCdpUrl: async () => 'ws://127.0.0.1:9/devtools',
      connect: async () => ({
        contexts: () => [
          {
            pages: () => [
              {
                goto: async (url: string) => {
                  gone.push(url);
                },
              },
            ],
            newPage: async () => {
              throw new Error('new tab');
            },
          },
        ],
        close: async () => {
          closed.push('closed');
        },
      }),
    });
    expect(opened).toBe('opened');
    expect(gone).toEqual([TORONTO_LINK]);
    expect(closed).toEqual(['closed']);
  });

  it('does not connect for a refused link', async () => {
    const opened = await openActivationLinkInBrowser({
      url: 'https://evil.example/x',
      providerHost: TORONTO,
      getCdpUrl: async () => {
        throw new Error('should not ask');
      },
    });
    expect(opened).toBe('refused');
  });
});
