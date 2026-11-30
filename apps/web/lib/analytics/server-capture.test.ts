import { createHash, createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetPosthogClientsForTests } from './posthog-node';
import { decodeBatch, ours } from './posthog-wire.testkit';
import {
  captureInboundRouted,
  captureServerEvent,
  captureWebEvent,
  hashFamilyId,
  resetAnalyticsAbsenceLogForTests,
} from './server-capture';

// Server-side analytics capture through posthog-node (one /batch/ POST per event,
// flushAt 1), used where no client hook exists (server actions). Every payload goes
// through the SAME buildEvent redaction chokepoint as the client, so identifying or
// non-primitive properties can never leave (rule #1). No-ops without a key.

const DISTINCT_ID = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test');
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_HOST', 'https://ph.example.com');
  vi.stubEnv('POSTHOG_HOST', '');
  vi.stubEnv('POSTHOG_PROJECT_API_KEY', '');
  resetPosthogClientsForTests();
});

/** The one event in a posthog-node /batch/ request, with OUR properties only. */
function sentEvent(init: RequestInit | undefined) {
  const { api_key, events } = decodeBatch(init);
  expect(events).toHaveLength(1);
  const one = events[0];
  return {
    api_key,
    event: one?.event ?? '',
    distinct_id: one?.distinct_id ?? '',
    properties: ours(one?.properties ?? {}),
  };
}

describe('captureServerEvent', () => {
  it('posts the sanitized event to the capture endpoint with the key and distinct_id', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await captureServerEvent('signup_completed', DISTINCT_ID, { method: 'email' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = fetchMock.mock.calls[0]?.[0];
    const init = fetchMock.mock.calls[0]?.[1];
    expect(String(url)).toBe('https://ph.example.com/batch/');
    expect(init?.method).toBe('POST');
    const body = sentEvent(init);
    expect(body.api_key).toBe('phc_test');
    expect(body.event).toBe('signup_completed');
    expect(body.distinct_id).toBe(DISTINCT_ID);
    expect(body.properties).toEqual({ method: 'email' });
  });

  it('strips identifying properties through buildEvent before sending', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await captureServerEvent('signup_completed', DISTINCT_ID, {
      method: 'email',
      email: 'leak@example.com',
    });

    const init = fetchMock.mock.calls[0]?.[1];
    const body = sentEvent(init);
    // The forbidden 'email' key is dropped; the coarse 'method' survives.
    expect(body.properties).toEqual({ method: 'email' });
  });

  it('names the missing key, logs it once, and never throws (rule #11)', async () => {
    // A dead key must not become a silent success and must not block a send. It is a
    // NAMED outcome, and the warning is once per process — a cron sweep with a dead key
    // would otherwise write a line per family.
    resetAnalyticsAbsenceLogForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '');
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const first = await captureServerEvent('signup_completed', DISTINCT_ID, { method: 'email' });
    const second = await captureServerEvent('reminder_sent', DISTINCT_ID);

    expect(first).toBe('not_configured');
    expect(second).toBe('not_configured');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('reports a real send as sent, so a caller can tell the two apart', async () => {
    resetAnalyticsAbsenceLogForTests();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 200 })),
    );
    await expect(captureServerEvent('signup_completed', DISTINCT_ID)).resolves.toBe('sent');
  });
});

describe('captureWebEvent', () => {
  it('stays dark while NEXT_PUBLIC_POSTHOG_WEB_ENABLED is unset, even with a key', async () => {
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_WEB_ENABLED', '');
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      captureWebEvent('login_code_verified', DISTINCT_ID, { surface: 'web' }),
    ).resolves.toBe('not_configured');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends once the web flag is exactly true', async () => {
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_WEB_ENABLED', 'true');
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      captureWebEvent('signup_completed', DISTINCT_ID, { surface: 'sms' }),
    ).resolves.toBe('sent');
    const body = sentEvent(fetchMock.mock.calls[0]?.[1]);
    expect(body.event).toBe('signup_completed');
    expect(body.properties).toEqual({ surface: 'sms' });
  });
});

describe('hashFamilyId', () => {
  const family = '44444444-4444-4444-8444-444444444444';

  it('is unsalted sha256 truncated to 16 hex when POSTHOG_ID_SALT is unset', () => {
    vi.stubEnv('POSTHOG_ID_SALT', '');
    const digest = hashFamilyId(family);
    expect(digest).toBe(createHash('sha256').update(family).digest('hex').slice(0, 16));
    expect(digest).not.toBe(family);
  });

  it('is HMAC-SHA256 with the salt when set, and never the raw id', () => {
    vi.stubEnv('POSTHOG_ID_SALT', 'launch-salt');
    const digest = hashFamilyId(family);
    expect(digest).toBe(createHmac('sha256', 'launch-salt').update(family).digest('hex'));
    expect(digest).not.toBe(createHash('sha256').update(family).digest('hex').slice(0, 16));
    expect(digest).not.toContain(family);
  });
});

describe('captureInboundRouted', () => {
  it('posts door, outcome and reason only, keyed on the door — never a person, bounded by a timeout', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(captureInboundRouted('sms', 'rate_limited')).resolves.toBe('sent');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1];
    const body = sentEvent(init);
    expect(body.event).toBe('inbound_routed');
    expect(body.distinct_id).toBe('door:sms');
    expect(body.properties).toEqual({
      door: 'sms',
      outcome: 'rate_limited',
      reason: 'rate_limited',
    });
    // The webhook's 15s budget cannot be spent waiting on PostHog: posthog-node's
    // request carries an abort signal (requestTimeout, posthog-node.ts).
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('stamps canary on a probe hand-off and does not set a person property on the shared door', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await captureInboundRouted('imessage', 'handed_off_canary');

    const { events } = decodeBatch(fetchMock.mock.calls[0]?.[1]);
    expect(events[0]?.distinct_id).toBe('door:imessage');
    expect(events[0]?.properties).toMatchObject({
      door: 'imessage',
      outcome: 'handed_off_canary',
      canary: true,
    });
    expect(events[0]?.properties.$set).toBeUndefined();
  });

  it('ships `unclassified` for a non-enum outcome — a free string can never ride the counter', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await captureInboundRouted('email', 'Maya said hi' as never);

    const init = fetchMock.mock.calls[0]?.[1];
    const body = sentEvent(init);
    expect(body.properties).toEqual({ door: 'email', outcome: 'unclassified' });
  });

  it('carries why an inbound was ignored, and no reason on one that was answered', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await captureInboundRouted('imessage', 'ignored', 'self_echo');
    await captureInboundRouted('imessage', 'intake');
    await captureInboundRouted('imessage', 'ignored', 'parent@example.com' as never);
    await captureInboundRouted('imessage', ...(['ignored'] as never));

    const sent = fetchMock.mock.calls.map((call) => sentEvent(call[1]).properties);
    expect(sent).toEqual([
      { door: 'imessage', outcome: 'ignored', reason: 'self_echo' },
      { door: 'imessage', outcome: 'intake' },
      { door: 'imessage', outcome: 'ignored', reason: 'unclassified' },
      { door: 'imessage', outcome: 'ignored', reason: 'unclassified' },
    ]);
  });

  it('never throws — a hung or refused counter is a named provider_error, not a webhook 500', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('posthog down');
      }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(captureInboundRouted('sms', 'handed_off')).resolves.toBe('provider_error');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('is a named not_configured without a key, and sends nothing', async () => {
    resetAnalyticsAbsenceLogForTests();
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '');
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(captureInboundRouted('email', 'handed_off')).resolves.toBe('not_configured');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
