import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The callback stores tokens under the state's bound user. We stub every edge (auth,
// db, family resolver, token exchange, store) so the test exercises the
// consent-fixation binding (rule #1) — NOT the real infra. The token exchange +
// saveConnection are spies: the security assertion is that a MISMATCHED completer
// never reaches them.
const authMock = vi.fn();
const resolveUserIdMock = vi.fn();
const exchangeMock = vi.fn();
const saveConnectionMock = vi.fn();
const noticeMock = vi.fn();
const readProfileMock = vi.fn();
const readSubMock = vi.fn();
const accountHeldMock = vi.fn();
const holdNameMock = vi.fn();
const kickMock = vi.fn();
const freshMock = vi.fn();
const settleSupersededMock = vi.fn();

vi.mock('~/lib/channel/connect/fresh-link', () => ({
  textFreshConnectorLink: (...a: unknown[]) => freshMock(...a),
}));

vi.mock('~/auth', () => ({ auth: () => authMock() }));
vi.mock('~/lib/db', () => ({ db: () => ({}) }));
vi.mock('~/lib/channel/household-timezone', () => ({
  householdTimezone: async () => 'America/Toronto',
}));
vi.mock('~/lib/family', () => ({
  resolveUserIdForUser: (...a: unknown[]) => resolveUserIdMock(...a),
}));
vi.mock('~/lib/channel/connect/connected-notice', async () => {
  const actual = await vi.importActual<typeof import('~/lib/channel/connect/connected-notice')>(
    '~/lib/channel/connect/connected-notice',
  );
  return {
    ...actual,
    defaultConnectedNoticePorts: () => ({ transport: { send: vi.fn() }, threadMessage: vi.fn() }),
    sendConnectorConnectedText: (...a: unknown[]) => noticeMock(...a),
  };
});
vi.mock('~/lib/integrations/google-oauth', async () => {
  const actual = await vi.importActual<typeof import('./google-oauth')>('./google-oauth');
  return { ...actual, exchangeCodeForTokens: (...a: unknown[]) => exchangeMock(...a) };
});
vi.mock('~/lib/integrations/store', () => ({
  saveConnection: (...a: unknown[]) => saveConnectionMock(...a),
  otherParentHoldsGoogleAccount: (...a: unknown[]) => accountHeldMock(...a),
}));
vi.mock('~/lib/integrations/google-disconnect', () => ({
  settleSupersededGoogleRevoke: (...a: unknown[]) => settleSupersededMock(...a),
}));
vi.mock('~/lib/integrations/google-profile', () => ({
  readGoogleGivenName: (...a: unknown[]) => readProfileMock(...a),
  readGoogleAccountSub: (...a: unknown[]) => readSubMock(...a),
}));
vi.mock('~/lib/channel/identity/parent-call-name', () => ({
  holdGoogleGivenName: (...a: unknown[]) => holdNameMock(...a),
}));
vi.mock('~/lib/integrations/booked-backfill-kick', () => ({
  kickGmailBookedBackfill: (...a: unknown[]) => kickMock(...a),
}));

const FAMILY = '11111111-1111-4111-8111-111111111111';
const MINTER = '22222222-2222-4222-8222-222222222222';
const ATTACKER = '99999999-9999-4999-8999-999999999999';
const CONNECT_ID = '44444444-4444-4444-8444-444444444444';

async function callCallback(state: string, code = 'auth-code') {
  const { GET } = await import('~/app/api/integrations/callback/route');
  const qs = new URLSearchParams({ code, state }).toString();
  return GET(new Request(`http://localhost/api/integrations/callback?${qs}`) as never);
}

async function callCallbackDenied(state: string) {
  const { GET } = await import('~/app/api/integrations/callback/route');
  const qs = new URLSearchParams({ error: 'access_denied', state }).toString();
  return GET(new Request(`http://localhost/api/integrations/callback?${qs}`) as never);
}

function location(res: Response): string {
  return res.headers.get('location') ?? '';
}

const REFUSED_GRANT_LOG = 'connector grant: refused - nothing stored';

describe('GET /api/integrations/callback — consent-fixation binding (rule #1)', () => {
  beforeEach(() => {
    vi.resetModules();
    for (const m of [
      authMock,
      resolveUserIdMock,
      exchangeMock,
      saveConnectionMock,
      readProfileMock,
      readSubMock,
      accountHeldMock,
      holdNameMock,
      kickMock,
      freshMock,
      settleSupersededMock,
    ]) {
      m.mockReset();
    }
    freshMock.mockResolvedValue('not_enrolled');
    settleSupersededMock.mockResolvedValue('revoked');
    vi.stubEnv('AUTH_SECRET', 'test-signing-secret');
    vi.stubEnv('CONNECT_LINK_FAMILY_ENABLED', '');
    vi.stubEnv('APP_URL', 'https://app.example.com');
    kickMock.mockResolvedValue({ outcome: 'off' });
    readProfileMock.mockResolvedValue(null);
    readSubMock.mockResolvedValue(null);
    accountHeldMock.mockResolvedValue(false);
    holdNameMock.mockResolvedValue('held');
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope: 'https://www.googleapis.com/auth/calendar.events.owned.readonly',
    });
    saveConnectionMock.mockResolvedValue({ connectId: CONNECT_ID, superseded: null });
  });
  afterEach(() => vi.unstubAllEnvs());

  async function webState(userId: string) {
    const { signConnectState } = await import('./connect-state');
    return signConnectState({ familyId: FAMILY, userId, provider: 'gcal' });
  }
  async function mobileState() {
    const { signConnectState } = await import('./connect-state');
    return signConnectState({
      familyId: FAMILY,
      userId: MINTER,
      provider: 'gcal',
      surface: 'mobile',
    });
  }

  it('WEB: rejects when the completing session is a DIFFERENT user than the minter — no token exchange, no store', async () => {
    // The attacker minted a state bound to MINTER, then a victim (ATTACKER session
    // here stands in for "not the minter") completes consent. The tokens must NOT
    // be saved under the bound user.
    authMock.mockResolvedValue({ user: { id: 'ext-attacker' } });
    resolveUserIdMock.mockResolvedValue(ATTACKER);

    const res = await callCallback(await webState(MINTER));

    expect(location(res)).toContain('/settings?connect=invalid');
    expect(exchangeMock).not.toHaveBeenCalled();
    expect(saveConnectionMock).not.toHaveBeenCalled();
  });

  it('WEB: rejects when the completer is signed OUT (no session binds the consent)', async () => {
    authMock.mockResolvedValue(null);
    resolveUserIdMock.mockResolvedValue(null);

    const res = await callCallback(await webState(MINTER));

    expect(location(res)).toContain('connect=invalid');
    expect(saveConnectionMock).not.toHaveBeenCalled();
  });

  it('WEB: stores the connection when the completing session IS the minter', async () => {
    authMock.mockResolvedValue({ user: { id: 'ext-minter' } });
    resolveUserIdMock.mockResolvedValue(MINTER);

    const res = await callCallback(await webState(MINTER));

    expect(saveConnectionMock).toHaveBeenCalledTimes(1);
    expect(saveConnectionMock.mock.calls[0]?.[1]).toMatchObject({
      familyId: FAMILY,
      userId: MINTER,
      provider: 'gcal',
    });
    expect(location(res)).toContain('connect=gcal');
  });

  it("WEB: another account's revoke the connect took from the row is asked of Google after the store", async () => {
    authMock.mockResolvedValue({ user: { id: 'ext-minter' } });
    resolveUserIdMock.mockResolvedValue(MINTER);
    const superseded = {
      id: '55555555-5555-4555-8555-555555555555',
      familyId: FAMILY,
      provider: 'gcal',
      enc: 'pending-ciphertext',
      since: new Date('2026-11-01T00:00:00.000Z'),
    };
    saveConnectionMock.mockResolvedValue({ connectId: CONNECT_ID, superseded });

    const res = await callCallback(await webState(MINTER));

    expect(settleSupersededMock).toHaveBeenCalledTimes(1);
    expect(settleSupersededMock.mock.calls[0]?.[1]).toBe(superseded);
    expect(location(res)).toContain('connect=gcal');
  });

  it('WEB: a connect that took no other revoke asks Google nothing', async () => {
    authMock.mockResolvedValue({ user: { id: 'ext-minter' } });
    resolveUserIdMock.mockResolvedValue(MINTER);

    await callCallback(await webState(MINTER));

    expect(saveConnectionMock).toHaveBeenCalledTimes(1);
    expect(settleSupersededMock).not.toHaveBeenCalled();
  });

  /** An unreadable state cannot name a surface, so it keeps the answer the web dead end
   * has always given: Google's own denial flag still says what happened. */
  it('WEB: a denial carrying an unreadable state is still a denial', async () => {
    const { GET } = await import('~/app/api/integrations/callback/route');
    const res = (await GET(
      new Request(
        'http://localhost/api/integrations/callback?error=access_denied&state=not-a-signed-state',
      ) as never,
    )) as Response;

    expect(location(res)).toBe('https://app.example.com/settings?connect=denied');
    // The positive control: the same unreadable state WITHOUT a denial is invalid.
    const forged = (await GET(
      new Request(
        'http://localhost/api/integrations/callback?code=auth-code&state=not-a-signed-state',
      ) as never,
    )) as Response;
    expect(location(forged)).toBe('https://app.example.com/settings?connect=invalid');
    expect(saveConnectionMock).not.toHaveBeenCalled();
  });

  it('MOBILE: rejects any mobile-surface state — the native mint was retired (VIL-318), so none is bindable', async () => {
    const res = await callCallback(await mobileState());

    expect(location(res)).toContain('/connected?status=invalid');
    expect(exchangeMock).not.toHaveBeenCalled();
    expect(saveConnectionMock).not.toHaveBeenCalled();
    // No session check on the mobile leg — it is rejected before any binding.
    expect(authMock).not.toHaveBeenCalled();
  });
});

/**
 * The return leg of the texted connect: the parent tapped a link in a thread, so the
 * portal must not be in the path either way it ends — a done page they can close, and
 * one text back saying so. The receipt itself is the pglite suite's subject
 * (connected-notice.pglite.test.ts); here it is a port, and what is under test is that
 * the route calls it for the right connect and never lets its outcome reach the parent.
 */
describe('GET /api/integrations/callback — the text surface', () => {
  const CONNECT = '33333333-3333-4333-8333-333333333333';

  beforeEach(() => {
    vi.resetModules();
    for (const m of [
      authMock,
      resolveUserIdMock,
      exchangeMock,
      saveConnectionMock,
      noticeMock,
      kickMock,
      freshMock,
    ]) {
      m.mockReset();
    }
    freshMock.mockResolvedValue('not_enrolled');
    vi.stubEnv('AUTH_SECRET', 'test-signing-secret');
    vi.stubEnv('CONNECT_LINK_FAMILY_ENABLED', '');
    vi.stubEnv('APP_URL', 'https://app.example.com');
    kickMock.mockResolvedValue({ outcome: 'completed' });
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope: 'https://www.googleapis.com/auth/calendar.events.owned.readonly',
    });
    saveConnectionMock.mockResolvedValue({ connectId: CONNECT });
    noticeMock.mockResolvedValue({ status: 'sent', channelMessageId: 'cm-1' });
    readSubMock.mockResolvedValue(null);
    accountHeldMock.mockResolvedValue(false);
    authMock.mockResolvedValue({ user: { id: 'ext-minter' } });
    resolveUserIdMock.mockResolvedValue(MINTER);
    // The texted-connect aha read hits Google through fetch. Without a stub the
    // request hangs until vitest's 5s timeout (CI on this branch and on main).
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 503 })),
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  async function textState(provider: 'gcal' | 'gmail' = 'gcal') {
    const { signConnectState } = await import('./connect-state');
    return signConnectState({ familyId: FAMILY, userId: MINTER, provider, surface: 'text' });
  }

  it('lands the parent on the done page and texts the receipt for the connect they made', async () => {
    const res = await callCallback(await textState('gcal'));

    expect(location(res)).toBe('https://app.example.com/connected?provider=gcal&status=ok');
    expect(noticeMock).toHaveBeenCalledTimes(1);
    expect(noticeMock.mock.calls[0]?.[1]).toMatchObject({
      familyId: FAMILY,
      parentUserId: MINTER,
      provider: 'gcal',
      connectId: CONNECT,
    });
    expect(kickMock).not.toHaveBeenCalled();
  });

  it('still says connected when there is no number to text — the outcome is named, not shown', async () => {
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope: 'https://www.googleapis.com/auth/gmail.readonly',
    });
    noticeMock.mockResolvedValue({ status: 'not_sent', reason: 'no_send_target' });

    const res = await callCallback(await textState('gmail'));

    expect(location(res)).toBe('https://app.example.com/connected?provider=gmail&status=ok');
    expect(kickMock).toHaveBeenCalledTimes(1);
    expect(kickMock.mock.calls[0]?.[1]).toMatchObject({
      id: CONNECT,
      familyId: FAMILY,
      userId: MINTER,
      accessToken: 'ya29.x',
      providerMetadata: {},
    });
  });

  it('still says connected when the backfill kick throws', async () => {
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope: 'https://www.googleapis.com/auth/gmail.readonly',
    });
    kickMock.mockRejectedValue(new Error('kick down'));

    const res = await callCallback(await textState('gmail'));

    expect(location(res)).toBe('https://app.example.com/connected?provider=gmail&status=ok');
  });

  it('kicks the backfill on the web surface too', async () => {
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope: 'https://www.googleapis.com/auth/gmail.readonly',
    });
    const { signConnectState } = await import('./connect-state');
    const state = signConnectState({ familyId: FAMILY, userId: MINTER, provider: 'gmail' });

    const res = await callCallback(state);

    expect(location(res)).toBe('https://app.example.com/settings?connect=gmail');
    expect(kickMock).toHaveBeenCalledTimes(1);
    expect(kickMock.mock.calls[0]?.[1]).toMatchObject({
      familyId: FAMILY,
      userId: MINTER,
      accessToken: 'ya29.x',
    });
  });

  it('says nothing at all when the parent declined at Google', async () => {
    const res = await callCallbackDenied(await textState('gcal'));

    expect(location(res)).toBe('https://app.example.com/connected?provider=gcal&status=denied');
    expect(noticeMock).not.toHaveBeenCalled();
    expect(saveConnectionMock).not.toHaveBeenCalled();
    expect(kickMock).not.toHaveBeenCalled();
    expect(freshMock.mock.calls[0]?.[1]).toMatchObject({
      familyId: FAMILY,
      parentUserId: MINTER,
      provider: 'gcal',
    });
  });

  it('texts a fresh Gmail link when that consent fails, and says so only once it sent', async () => {
    freshMock.mockResolvedValue('sent');

    const res = await callCallbackDenied(await textState('gmail'));

    expect(location(res)).toBe(
      'https://app.example.com/connected?provider=gmail&status=denied&fresh=sent',
    );
    expect(freshMock.mock.calls[0]?.[1]).toMatchObject({ provider: 'gmail' });
    expect(saveConnectionMock).not.toHaveBeenCalled();
    expect(kickMock).not.toHaveBeenCalled();
  });

  it('sends the parent to the done page, never Settings, when the grant is too narrow', async () => {
    exchangeMock.mockResolvedValue({ accessToken: 'ya29.x', scope: '' });

    const res = await callCallback(await textState('gcal'));

    expect(location(res)).toBe('https://app.example.com/connected?provider=gcal&status=partial');
    expect(noticeMock).not.toHaveBeenCalled();
    expect(saveConnectionMock).not.toHaveBeenCalled();
  });

  it('keeps a broader-than-allowed text grant on denied, and stores nothing', async () => {
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope:
        'https://www.googleapis.com/auth/calendar.events.owned.readonly https://www.googleapis.com/auth/gmail.send',
    });

    const res = await callCallback(await textState('gcal'));

    expect(location(res)).toBe('https://app.example.com/connected?provider=gcal&status=denied');
    expect(saveConnectionMock).not.toHaveBeenCalled();
  });

  it('logs a refused text grant once, by name, with the scopes outside the ask', async () => {
    const info = vi.spyOn(console, 'info');
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope:
        'https://www.googleapis.com/auth/calendar.events.owned.readonly https://www.googleapis.com/auth/gmail.send',
    });

    await callCallback(await textState('gcal'));

    const refused = info.mock.calls.filter((call) => call[1] === REFUSED_GRANT_LOG);
    expect(refused).toEqual([
      [
        {
          familyId: FAMILY,
          provider: 'gcal',
          grantStatus: 'denied',
          unexpected: ['https://www.googleapis.com/auth/gmail.send'],
          missing: [],
        },
        REFUSED_GRANT_LOG,
      ],
    ]);
    info.mockRestore();
  });

  it('binds the completer to the minter exactly as the web leg does', async () => {
    resolveUserIdMock.mockResolvedValue(ATTACKER);

    const res = await callCallback(await textState('gcal'));

    expect(location(res)).toBe('https://app.example.com/connected?provider=gcal&status=invalid');
    expect(saveConnectionMock).not.toHaveBeenCalled();
    expect(noticeMock).not.toHaveBeenCalled();
  });

  it('leaves the Settings leg alone: no text, no done page', async () => {
    const { signConnectState } = await import('./connect-state');
    const state = signConnectState({ familyId: FAMILY, userId: MINTER, provider: 'gcal' });

    const res = await callCallback(state);

    expect(location(res)).toBe('https://app.example.com/settings?connect=gcal');
    expect(noticeMock).not.toHaveBeenCalled();
  });

  /** The other half of the redirect_uri pin (connect-route.test.ts holds the first):
   * the exchange sends the SAME string the consent was minted with. Google matches
   * the two, so a leg that read the request's own origin would fail here the moment
   * a preview host, an alias or a proxy header differed from the registered one. */
  it('exchanges the code against exactly connectorRedirectUri()', async () => {
    const { connectorRedirectUri } = await import('./google-oauth');

    await callCallback(await textState('gcal'));

    expect(exchangeMock.mock.calls[0]?.[0]).toMatchObject({
      redirectUri: connectorRedirectUri(),
    });
    expect(exchangeMock.mock.calls[0]?.[0]).toMatchObject({
      redirectUri: 'https://app.example.com/api/integrations/callback',
    });
  });

  it('passes the receipt one real calendar event when friend voice is on', async () => {
    const startsAt = Date.now() + 24 * 60 * 60 * 1000;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/events')) {
          return Response.json({
            items: [
              {
                summary: 'Swim at the rec centre',
                start: { dateTime: new Date(startsAt).toISOString() },
                end: { dateTime: new Date(startsAt + 60 * 60 * 1000).toISOString() },
              },
            ],
          });
        }
        return new Response('{}', { status: 503 });
      }),
    );

    await callCallback(await textState('gcal'));

    const handed = noticeMock.mock.calls[0]?.[1] as {
      aha?: { read?: string; calendar?: Array<{ title?: string }> };
    };
    expect(handed.aha?.read).toBe('ok');
    expect(handed.aha?.calendar?.[0]?.title).toBe('Swim at the rec centre');
    vi.unstubAllGlobals();
  });
});

describe('GET /api/integrations/callback — granted-scope validation', () => {
  beforeEach(() => {
    vi.resetModules();
    for (const m of [
      authMock,
      resolveUserIdMock,
      exchangeMock,
      saveConnectionMock,
      readProfileMock,
      readSubMock,
      accountHeldMock,
      holdNameMock,
      noticeMock,
      kickMock,
      freshMock,
    ]) {
      m.mockReset();
    }
    freshMock.mockResolvedValue('not_enrolled');
    vi.stubEnv('AUTH_SECRET', 'test-signing-secret');
    vi.stubEnv('CONNECT_LINK_FAMILY_ENABLED', '');
    vi.stubEnv('APP_URL', 'https://app.example.com');
    noticeMock.mockResolvedValue({ status: 'sent', channelMessageId: 'cm-1' });
    kickMock.mockResolvedValue({ outcome: 'off' });
    readProfileMock.mockResolvedValue(null);
    readSubMock.mockResolvedValue(null);
    accountHeldMock.mockResolvedValue(false);
    holdNameMock.mockResolvedValue('held');
    saveConnectionMock.mockResolvedValue({ connectId: CONNECT_ID });
    authMock.mockResolvedValue({ user: { id: 'ext-minter' } });
    resolveUserIdMock.mockResolvedValue(MINTER);
  });
  afterEach(() => vi.unstubAllEnvs());

  async function minterState(provider: 'gcal' | 'gmail' | 'gdrive' = 'gcal') {
    const { signConnectState } = await import('./connect-state');
    return signConnectState({ familyId: FAMILY, userId: MINTER, provider });
  }

  it('refuses a Drive state before any token exchange, by name, and still connects Calendar', async () => {
    const info = vi.spyOn(console, 'info');
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope: 'https://www.googleapis.com/auth/drive.readonly',
    });

    const refused = await callCallback(await minterState('gdrive'));

    expect(location(refused)).toBe('https://app.example.com/settings?connect=denied');
    expect(exchangeMock).not.toHaveBeenCalled();
    expect(saveConnectionMock).not.toHaveBeenCalled();
    expect(
      info.mock.calls.filter(
        (call) =>
          (call[0] as { outcome?: string } | undefined)?.outcome === 'connector_not_offered',
      ),
    ).toEqual([
      [
        { familyId: FAMILY, provider: 'gdrive', outcome: 'connector_not_offered' },
        expect.any(String),
      ],
    ]);

    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope: 'https://www.googleapis.com/auth/calendar.events.owned.readonly',
    });
    const connected = await callCallback(await minterState('gcal'));

    expect(location(connected)).toContain('connect=gcal');
    expect(exchangeMock).toHaveBeenCalledTimes(1);
    expect(saveConnectionMock).toHaveBeenCalledTimes(1);
    expect(saveConnectionMock.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ provider: 'gcal' }),
    );
    info.mockRestore();
  });

  it('logs at most ten of the scopes outside the ask', async () => {
    const info = vi.spyOn(console, 'info');
    const extra = Array.from({ length: 15 }, (_, i) => `https://example.test/extra-scope-${i + 1}`);
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope: ['https://www.googleapis.com/auth/calendar.events.owned.readonly', ...extra].join(' '),
    });

    const res = await callCallback(await minterState('gcal'));

    expect(location(res)).toContain('connect=denied');
    expect(saveConnectionMock).not.toHaveBeenCalled();
    const refused = info.mock.calls.filter((call) => call[1] === REFUSED_GRANT_LOG);
    expect(refused).toHaveLength(1);
    expect((refused[0]?.[0] as { unexpected: string[] }).unexpected).toEqual([
      'https://example.test/extra-scope-1',
      'https://example.test/extra-scope-2',
      'https://example.test/extra-scope-3',
      'https://example.test/extra-scope-4',
      'https://example.test/extra-scope-5',
      'https://example.test/extra-scope-6',
      'https://example.test/extra-scope-7',
      'https://example.test/extra-scope-8',
      'https://example.test/extra-scope-9',
      'https://example.test/extra-scope-10',
    ]);
    info.mockRestore();
  });

  it('rejects a grant MISSING the connector scope (granular-consent deselect) — partial, nothing stored', async () => {
    exchangeMock.mockResolvedValue({ accessToken: 'ya29.x', scope: '' });
    const res = await callCallback(await minterState());
    expect(location(res)).toContain('connect=partial');
    expect(saveConnectionMock).not.toHaveBeenCalled();
  });

  it('WEB: logs a grant broader than asked, by name, with the extra scope and no secret', async () => {
    const info = vi.spyOn(console, 'info');
    const error = vi.spyOn(console, 'error');
    const warn = vi.spyOn(console, 'warn');
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.web-secret',
      scope:
        'https://www.googleapis.com/auth/calendar.events.owned.readonly https://www.googleapis.com/auth/gmail.readonly',
    });

    const res = await callCallback(await minterState('gcal'), 'code-secret');

    expect(location(res)).toContain('connect=denied');
    const refused = info.mock.calls.filter((call) => call[1] === REFUSED_GRANT_LOG);
    expect(refused).toEqual([
      [
        {
          familyId: FAMILY,
          provider: 'gcal',
          grantStatus: 'denied',
          unexpected: ['https://www.googleapis.com/auth/gmail.readonly'],
          missing: [],
        },
        REFUSED_GRANT_LOG,
      ],
    ]);
    const logged = JSON.stringify([info.mock.calls, error.mock.calls, warn.mock.calls]);
    expect(logged).toContain('gmail.readonly');
    expect(logged).not.toContain('ya29.web-secret');
    expect(logged).not.toContain('code-secret');
    info.mockRestore();
    error.mockRestore();
    warn.mockRestore();
  });

  it('WEB: logs a partial grant, by name, with the required scope it lacked', async () => {
    const info = vi.spyOn(console, 'info');
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope: 'https://www.googleapis.com/auth/userinfo.profile',
    });

    const res = await callCallback(await minterState('gcal'));

    expect(location(res)).toContain('connect=partial');
    const refused = info.mock.calls.filter((call) => call[1] === REFUSED_GRANT_LOG);
    expect(refused).toEqual([
      [
        {
          familyId: FAMILY,
          provider: 'gcal',
          grantStatus: 'partial',
          unexpected: [],
          missing: ['https://www.googleapis.com/auth/calendar.events.owned.readonly'],
        },
        REFUSED_GRANT_LOG,
      ],
    ]);
    info.mockRestore();
  });

  it('WEB: an exact grant logs no refusal', async () => {
    const info = vi.spyOn(console, 'info');
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope: 'https://www.googleapis.com/auth/calendar.events.owned.readonly',
    });

    await callCallback(await minterState('gcal'));

    expect(saveConnectionMock).toHaveBeenCalledTimes(1);
    expect(info.mock.calls.filter((call) => call[1] === REFUSED_GRANT_LOG)).toEqual([]);
    info.mockRestore();
  });

  it('rejects a grant BROADER than the readonly universe — denied, nothing stored', async () => {
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope:
        'https://www.googleapis.com/auth/calendar.events.owned.readonly https://www.googleapis.com/auth/gmail.send',
    });
    const res = await callCallback(await minterState());
    expect(location(res)).toContain('connect=denied');
    expect(saveConnectionMock).not.toHaveBeenCalled();
  });

  it.each([
    ['gcal', 'https://www.googleapis.com/auth/gmail.readonly'],
    ['gcal', 'https://www.googleapis.com/auth/drive.readonly'],
    ['gmail', 'https://www.googleapis.com/auth/calendar.events.owned.readonly'],
  ] as const)(
    'rejects a %s grant that also carries another connector scope (%s) — denied, nothing stored',
    async (provider, foreign) => {
      exchangeMock.mockResolvedValue({
        accessToken: 'ya29.x',
        scope: `${provider === 'gcal' ? 'https://www.googleapis.com/auth/calendar.events.owned.readonly' : 'https://www.googleapis.com/auth/gmail.readonly'} ${foreign}`,
      });
      const res = await callCallback(await minterState(provider));
      expect(location(res)).toContain('connect=denied');
      expect(saveConnectionMock).not.toHaveBeenCalled();
    },
  );

  it('stores an exact Calendar grant', async () => {
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope: 'https://www.googleapis.com/auth/calendar.events.owned.readonly',
    });
    const res = await callCallback(await minterState());
    expect(location(res)).toContain('connect=gcal');
    expect(saveConnectionMock).toHaveBeenCalledTimes(1);
    expect(saveConnectionMock.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        provider: 'gcal',
        scopes: ['https://www.googleapis.com/auth/calendar.events.owned.readonly'],
      }),
    );
  });

  it("rejects an armed Calendar grant that carries Gmail's write scope", async () => {
    vi.stubEnv('GOOGLE_WRITE_SCOPES_ENABLED', 'true');
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope:
        'https://www.googleapis.com/auth/calendar.events.owned.readonly https://www.googleapis.com/auth/gmail.compose',
    });
    const res = await callCallback(await minterState());
    expect(location(res)).toContain('connect=denied');
    expect(saveConnectionMock).not.toHaveBeenCalled();
  });

  it('rejects calendar.events while the write-scope flag is off', async () => {
    vi.stubEnv('GOOGLE_WRITE_SCOPES_ENABLED', '');
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope:
        'https://www.googleapis.com/auth/calendar.events.owned.readonly https://www.googleapis.com/auth/calendar.events',
    });
    const res = await callCallback(await minterState());
    expect(location(res)).toContain('connect=denied');
    expect(saveConnectionMock).not.toHaveBeenCalled();

    saveConnectionMock.mockClear();
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope: 'https://www.googleapis.com/auth/calendar.events.owned.readonly',
    });
    const accepted = await callCallback(await minterState());
    expect(location(accepted)).toContain('connect=gcal');
    expect(saveConnectionMock).toHaveBeenCalledTimes(1);
  });

  it('refuses the legacy calendar.readonly grant for a new Calendar connect', async () => {
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope: 'https://www.googleapis.com/auth/calendar.readonly',
    });
    const res = await callCallback(await minterState());
    expect(location(res)).toContain('connect=denied');
    expect(saveConnectionMock).not.toHaveBeenCalled();
  });

  it('accepts calendar.events for an allowlisted user while the flag is unset', async () => {
    vi.stubEnv('GOOGLE_WRITE_SCOPES_ENABLED', '');
    vi.stubEnv('GOOGLE_WRITE_SCOPES_ALLOWLIST', MINTER);
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope:
        'https://www.googleapis.com/auth/calendar.events.owned.readonly https://www.googleapis.com/auth/calendar.events',
    });
    const accepted = await callCallback(await minterState());
    expect(location(accepted)).toContain('connect=gcal');
    expect(saveConnectionMock).toHaveBeenCalled();

    saveConnectionMock.mockClear();
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope:
        'https://www.googleapis.com/auth/calendar.events.owned.readonly https://www.googleapis.com/auth/gmail.send',
    });
    const denied = await callCallback(await minterState());
    expect(location(denied)).toContain('connect=denied');
    expect(saveConnectionMock).not.toHaveBeenCalled();
  });

  it('rejects calendar.events for a user who is not on the allowlist while the flag is unset', async () => {
    vi.stubEnv('GOOGLE_WRITE_SCOPES_ENABLED', '');
    vi.stubEnv('GOOGLE_WRITE_SCOPES_ALLOWLIST', '11111111-1111-4111-8111-111111111111');
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope:
        'https://www.googleapis.com/auth/calendar.events.owned.readonly https://www.googleapis.com/auth/calendar.events',
    });
    const res = await callCallback(await minterState());
    expect(location(res)).toContain('connect=denied');
    expect(saveConnectionMock).not.toHaveBeenCalled();

    saveConnectionMock.mockClear();
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope: 'https://www.googleapis.com/auth/calendar.events.owned.readonly',
    });
    const accepted = await callCallback(await minterState());
    expect(location(accepted)).toContain('connect=gcal');
    expect(saveConnectionMock).toHaveBeenCalledTimes(1);
  });

  it('accepts calendar.events when the write-scope flag is on, and still rejects gmail.send', async () => {
    vi.stubEnv('GOOGLE_WRITE_SCOPES_ENABLED', 'true');
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope:
        'https://www.googleapis.com/auth/calendar.events.owned.readonly https://www.googleapis.com/auth/calendar.events',
    });
    const accepted = await callCallback(await minterState());
    expect(location(accepted)).toContain('connect=gcal');
    expect(saveConnectionMock).toHaveBeenCalled();

    saveConnectionMock.mockClear();
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope:
        'https://www.googleapis.com/auth/calendar.events.owned.readonly https://www.googleapis.com/auth/gmail.send',
    });
    const denied = await callCallback(await minterState());
    expect(location(denied)).toContain('connect=denied');
    expect(saveConnectionMock).not.toHaveBeenCalled();
  });

  it('accepts calendar plus the optional profile scope, and holds the given name', async () => {
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope:
        'https://www.googleapis.com/auth/calendar.events.owned.readonly https://www.googleapis.com/auth/userinfo.profile',
    });
    readProfileMock.mockResolvedValue('Bea');
    const res = await callCallback(await minterState());
    expect(location(res)).toContain('connect=gcal');
    expect(saveConnectionMock).toHaveBeenCalledTimes(1);
    expect(holdNameMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: MINTER, familyId: FAMILY, givenName: 'Bea' }),
    );
  });

  it('refuses a Google account the other parent already connected, and does not bind it', async () => {
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope:
        'https://www.googleapis.com/auth/calendar.events.owned.readonly https://www.googleapis.com/auth/userinfo.profile',
    });
    readSubMock.mockResolvedValue('google-sub-shared');
    accountHeldMock.mockResolvedValue(true);
    const { signConnectState } = await import('./connect-state');
    const state = signConnectState({
      familyId: FAMILY,
      userId: MINTER,
      provider: 'gcal',
      surface: 'text',
    });
    const res = await callCallback(state);
    expect(location(res)).toBe('https://app.example.com/connected?provider=gcal&status=own_link');
    expect(saveConnectionMock).not.toHaveBeenCalled();
    expect(noticeMock).not.toHaveBeenCalled();
    expect(holdNameMock).not.toHaveBeenCalled();
  });

  it("stores the Google account's key in its own field, never in the metadata a sync replaces", async () => {
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope:
        'https://www.googleapis.com/auth/calendar.events.owned.readonly https://www.googleapis.com/auth/userinfo.profile',
    });
    readSubMock.mockResolvedValue('google-sub-own');
    const { googleAccountBlindIndex } = await import('~/lib/crypto/blind-index');

    const res = await callCallback(await minterState());

    expect(location(res)).toContain('connect=gcal');
    expect(saveConnectionMock).toHaveBeenCalledTimes(1);
    const saved = saveConnectionMock.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(saved.googleAccountKey).toBe(googleAccountBlindIndex('google-sub-own'));
    expect(JSON.stringify(saved.providerMetadata ?? {})).not.toContain('googleAccountKey');
  });

  it('still connects when profile was not granted, and does not read userinfo', async () => {
    exchangeMock.mockResolvedValue({
      accessToken: 'ya29.x',
      scope: 'https://www.googleapis.com/auth/calendar.events.owned.readonly',
    });
    const res = await callCallback(await minterState());
    expect(location(res)).toContain('connect=gcal');
    expect(saveConnectionMock).toHaveBeenCalledTimes(1);
    expect(readProfileMock).not.toHaveBeenCalled();
    expect(holdNameMock).not.toHaveBeenCalled();
  });
});
