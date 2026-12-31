import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signupMismatchReadUserMessage } from '../plan/mismatch-reader';
import { providerNoticeUserMessage } from '../plan/notice-writer';
import { CARD_MARK } from './card-shape';
import { BrowserUseApiError, PHONE_VIEWER, browserUseApi, browserUseApiFromEnv } from './client';
import { browserUseRecordEnabled, browserUseSignupEnabled } from './flag';
import {
  BROWSER_USE_SIGNUP_OUTPUT_SCHEMA,
  parseConfirmationOutput,
  parsePaymentOutput,
  parsePlanOutput,
  parseReviewOutput,
  parseSignupOutput,
  readRun,
  sameProviderHttpsUrl,
} from './outcome';
import { browserUseSignupRunnerFromEnv, remoteProfileDeleterFromEnv } from './runner';
import { type CdpConnector, cdpSessionSeeder } from './seed';
import { parseProviderStorageState } from './vault';

describe('browser use signup flag', () => {
  it('is on only for exactly `true`', () => {
    expect(browserUseSignupEnabled({})).toBe(false);
    for (const value of ['', 'on', '1', 'TRUE', 'true\n', ' true']) {
      expect(browserUseSignupEnabled({ BROWSER_USE_SIGNUP_ENABLED: value }), value).toBe(false);
    }
    expect(browserUseSignupEnabled({ BROWSER_USE_SIGNUP_ENABLED: 'true' })).toBe(true);
  });
});

describe('browser use record flag', () => {
  it('is on only for exactly `true`', () => {
    expect(browserUseRecordEnabled({})).toBe(false);
    for (const value of ['', 'on', '1', 'TRUE', 'true\n', ' true', 'false']) {
      expect(browserUseRecordEnabled({ BROWSER_USE_RECORD_ENABLED: value }), value).toBe(false);
    }
    expect(browserUseRecordEnabled({ BROWSER_USE_RECORD_ENABLED: 'true' })).toBe(true);
  });
});

describe('browser use client', () => {
  it('names a missing key instead of building a client', () => {
    expect(browserUseApiFromEnv({})).toEqual({
      api: null,
      skipped: 'not_configured',
      missing: ['BROWSER_USE_API_KEY'],
    });
    expect(browserUseApiFromEnv({ BROWSER_USE_API_KEY: '   ' }).skipped).toBe('not_configured');
    expect(browserUseSignupRunnerFromEnv({}).skipped).toBe('not_configured');
    expect(remoteProfileDeleterFromEnv({})).toEqual({ kind: 'not_configured' });
  });

  it('builds without calling the network', () => {
    const fetchImpl = vi.fn();
    const built = browserUseSignupRunnerFromEnv({ BROWSER_USE_API_KEY: 'k' }, fetchImpl);
    expect(built.runner).not.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('calls the US v4 base with the key header and throws on a non-2xx', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ detail: 'nope' }, { status: 401 }));
    const api = browserUseApi({ apiKey: 'k', fetch: fetchImpl });
    await expect(api.getRunStatus('r1')).rejects.toBeInstanceOf(BrowserUseApiError);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.browser-use.com/api/v4/runs/r1/status');
    expect(new Headers(init.headers).get('X-Browser-Use-API-Key')).toBe('k');
  });

  it('deletes a profile and accepts an empty 204', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    await browserUseApi({ apiKey: 'k', fetch: fetchImpl }).deleteProfile('p/1');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.browser-use.com/api/v4/profiles/p%2F1');
    expect(init.method).toBe('DELETE');
  });

  it('counts a 404 as already deleted', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 404 }));
    await expect(
      browserUseApi({ apiKey: 'k', fetch: fetchImpl }).deleteProfile('p/1'),
    ).resolves.toBeUndefined();
  });

  it('creates a seed browser with recording off unless the record flag is exact true', async () => {
    const bodies: unknown[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(typeof init.body === 'string' ? JSON.parse(init.body) : undefined);
      return Response.json({ id: 'browser-1', cdpUrl: null });
    });
    const api = browserUseApi({ apiKey: 'k', fetch: fetchImpl });
    try {
      vi.stubEnv('BROWSER_USE_RECORD_ENABLED', '');
      await api.createBrowser({ profileId: 'profile-1', timeoutMinutes: 5, proxyCountryCode: null });
      vi.stubEnv('BROWSER_USE_RECORD_ENABLED', 'true\n');
      await api.createBrowser({ profileId: 'profile-1', timeoutMinutes: 5, proxyCountryCode: null });
      vi.stubEnv('BROWSER_USE_RECORD_ENABLED', 'true');
      await api.createBrowser({ profileId: 'profile-1', timeoutMinutes: 5, proxyCountryCode: null });
      expect(bodies).toEqual([
        expect.objectContaining({ enableRecording: false }),
        expect.objectContaining({ enableRecording: false }),
        expect.objectContaining({ enableRecording: true }),
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reads a recording URL as ready and does not return the URL', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        id: 'browser-1',
        recordingAvailable: true,
        recordingUrl: 'https://recordings.example.test/secret-presigned',
      }),
    );
    const browser = await browserUseApi({ apiKey: 'k', fetch: fetchImpl }).getBrowser('browser-1');
    expect(browser).toEqual({
      id: 'browser-1',
      cdpUrl: null,
      solveCaptchas: null,
      recordingAvailable: true,
      recordingReady: true,
    });
    expect(JSON.stringify(browser)).not.toContain('secret-presigned');
    expect(JSON.stringify(browser)).not.toContain('recordingUrl');
  });

  it('opens the phone viewer from browser.ready and again when a run reattaches', async () => {
    const opened: Array<{ url: string; width: number; height: number }> = [];
    const fetchImpl = vi.fn(async () =>
      Response.json({
        events: [
          {
            id: 1,
            type: 'browser.ready',
            data: { live_view_url: 'https://live.browser-use.com/s/first' },
          },
          { id: 2, type: 'run.step', data: { live_view_url: 'https://live.browser-use.com/s/no' } },
          { id: 3, type: 'browser.reattached', data: { browser_session_id: 'browser-1' } },
          {
            id: 4,
            type: 'browser.reattached',
            data: { live_view_url: 'https://live.browser-use.com/s/resumed' },
          },
          {
            id: 5,
            type: 'browser.ready',
            data: { live_view_url: 'https://evil.example.test/s/no' },
          },
        ],
        nextAfter: null,
      }),
    );
    const api = browserUseApi({
      apiKey: 'k',
      fetch: fetchImpl,
      openPhoneViewer: (url, size) => opened.push({ url, width: size.width, height: size.height }),
    });
    const page = await api.getRunEvents('run-1', 0);
    expect(page.events).toHaveLength(5);
    expect(opened).toEqual([
      { url: 'https://live.browser-use.com/s/first', ...PHONE_VIEWER },
      { url: 'https://live.browser-use.com/s/resumed', ...PHONE_VIEWER },
    ]);
  });
});

describe('browser use outcome', () => {
  it('requires every field in the schema', () => {
    expect(BROWSER_USE_SIGNUP_OUTPUT_SCHEMA.required).toHaveLength(14);
    expect(parseSignupOutput({ outcome: 'reached_checkout' })).toBeNull();
    expect(
      parseSignupOutput({
        outcome: 'waitlist',
        detail: 'none',
        checkout_url: null,
        cart_total_cents: null,
        hold_minutes: null,
        payment_details_entered: false,
      })?.outcome,
    ).toBe('waitlist');
  });

  it('keeps a site rejection, its options, seats and fees from the page', () => {
    const parsed = parseSignupOutput({
      outcome: 'options_mismatch',
      detail: 'none',
      checkout_url: null,
      cart_total_cents: null,
      hold_minutes: null,
      payment_details_entered: false,
      password_rejection_message: 'Password must include a number',
      password_rule: '8 characters and a number',
      site_choices: [
        {
          id: 'nov-21',
          label: 'Nov 21',
          starts_at: '2026-11-21',
          price_cents: 12000,
          waitlist: false,
          billing_note: 'billed December',
        },
      ],
      seats_open: 3,
      fees: {
        session_cents: 9800,
        admin_cents: 2500,
        membership_cents: 0,
        total_cents: 12300,
        billing_note: 'charged at registration',
      },
    });
    expect(parsed?.outcome).toBe('options_mismatch');
    expect(parsed?.password_rule).toBe('8 characters and a number');
    expect(parsed?.site_choices[0]?.label).toBe('Nov 21');
    expect(parsed?.fees?.admin_cents).toBe(2500);
    expect(parsed?.seats_open).toBe(3);
  });

  it('keeps a checkout url only on the provider site over https', () => {
    vi.stubEnv('SIGNUP_PATH_SCOPE_ENABLED', '');
    const home = 'https://cityofvaughan.perfectmind.com/23970/Clients/BookMe4';
    expect(sameProviderHttpsUrl('https://cityofvaughan.perfectmind.com/Checkout', home)).toBe(
      'https://cityofvaughan.perfectmind.com/Checkout',
    );
    expect(sameProviderHttpsUrl('http://cityofvaughan.perfectmind.com/Checkout', home)).toBeNull();
    expect(sameProviderHttpsUrl('https://evil.test/perfectmind.com', home)).toBeNull();
    expect(sameProviderHttpsUrl('not a url', home)).toBeNull();
    expect(sameProviderHttpsUrl(null, home)).toBeNull();
  });

  it('with path scope on, keeps the checkout only under that tenant path', () => {
    vi.stubEnv('SIGNUP_PATH_SCOPE_ENABLED', 'true');
    const home = 'https://cityofvaughan.perfectmind.com/23970/Clients/BookMe4';
    expect(sameProviderHttpsUrl('https://cityofvaughan.perfectmind.com/23970/Checkout', home)).toBe(
      'https://cityofvaughan.perfectmind.com/23970/Checkout',
    );
    expect(sameProviderHttpsUrl('https://cityofvaughan.perfectmind.com/Checkout', home)).toBeNull();
    expect(
      sameProviderHttpsUrl('https://othertown.perfectmind.com/23970/Checkout', home),
    ).toBeNull();
    expect(sameProviderHttpsUrl('https://cityofvaughan.perfectmind.com/99999/Checkout', home)).toBe(
      null,
    );
    vi.unstubAllEnvs();
  });
});

/**
 * VIL-825. A portal prints the family's card and the run copies it into its answer. Test
 * numbers only. `digitsOf` is its own reading, not the matcher's: whatever separates a
 * string's digits, they are read in a row.
 */
describe('a card number in an answer (BROWSER_USE_SIGNUP_HARDENING_ENABLED)', () => {
  const HARDENING = 'BROWSER_USE_SIGNUP_HARDENING_ENABLED';
  beforeEach(() => {
    vi.stubEnv(HARDENING, 'true');
    vi.stubEnv('UNTRUSTED_FIELD_MARKING_ENABLED', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const CARD = '4111111111111111';
  const inScript = (digits: string, zero: number) =>
    digits.replace(/\d/g, (d) => String.fromCodePoint(zero + Number(d)));
  const FORMS: [name: string, digits: string, written: string][] = [
    ['plain', CARD, CARD],
    ['a Mastercard', '5500005555555559', '5500005555555559'],
    ['spaced', CARD, '4111 1111 1111 1111'],
    ['hyphenated', CARD, '4111-1111-1111-1111'],
    ['full-width', CARD, inScript(CARD, 0xff10)],
    ['Arabic-Indic', CARD, inScript(CARD, 0x0660)],
    ['15 digits', '378282246310005', '3782 822463 10005'],
    ['13 digits', '4222222222222', '4222222222222'],
    ['inside a sentence', CARD, `Card ${CARD} on file`],
    // Later code joins these: the page-words cleaner collapses spaces, controls and invisible
    // characters, and a URL's escapes read back as what they stand for.
    ['two spaces apart', CARD, '4111  1111  1111  1111'],
    ['a newline and a tab apart', CARD, '4111\n\t1111\n\t1111\n\t1111'],
    ['an invisible character between spaces', CARD, '4111 \u200b 1111 \u200b 1111 \u200b 1111'],
    ['a control character apart', CARD, '4111\u00011111\u00011111\u00011111'],
    ['percent-encoded spaces', CARD, '4111%201111%201111%201111'],
    ['plus signs for spaces', CARD, '4111+1111+1111+1111'],
    ['percent-encoded digits', CARD, inScript(CARD, 0x30).replace(/1/g, '%31')],
  ];

  const digitsOf = (text: string) =>
    decodeURIComponent(text.replace(/%(?![0-9a-f]{2})/gi, ' '))
      .normalize('NFKC')
      .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
      .replace(/\D/g, '');
  const leaves = (value: unknown): string[] =>
    value !== null && typeof value === 'object'
      ? Object.values(value).flatMap(leaves)
      : [String(value)];
  const holds = (value: unknown, digits: string) =>
    leaves(value).some((leaf) => digitsOf(leaf).includes(digits));

  const cart = {
    provider_course_id: '283993',
    session_label: 'Get Ready Public Speaking',
    session_date: '2026-12-05',
    session_time: '09:30',
    participant_first_name: 'Ada',
    line_count: 1,
    quantity: 1,
  };
  const signup = {
    outcome: 'options_mismatch',
    detail: 'none',
    checkout_url: 'https://register.example-rec.test/Checkout',
    cart_total_cents: 8488,
    hold_minutes: 5,
    payment_details_entered: false,
    opens_at: '2026-12-01T12:00:00Z',
    cart_currency: 'cad',
    payment_hosts: ['pay.example-rec.test'],
    password_rejection_message: 'Wrong password',
    password_rule: '8 characters',
    site_choices: [
      {
        id: 'nov-21',
        label: 'Nov 21',
        starts_at: '2026-11-21',
        price_cents: 12000,
        waitlist: false,
        billing_note: 'billed December',
        provider_email: 'rec@example.test',
      },
    ],
    seats_open: 3,
    fees: {
      session_cents: 9800,
      admin_cents: 2500,
      membership_cents: 0,
      total_cents: 12300,
      billing_note: 'charged at registration',
    },
  };
  const { opens_at: _opensAt, payment_hosts: _hosts, ...shared } = signup;
  const plan = {
    ...shared,
    choice_index: 0,
    saved_card_on_file: true,
    security_code_required: false,
    cart_read: cart,
  };
  const review = {
    outcome: 'ready_to_place',
    detail: 'none',
    total_cents: 8488,
    currency: 'cad',
    tax_cents: 0,
    fees_cents: 0,
    saved_card_selected: true,
    order_placed: false,
    cart_read: cart,
  };
  const payment = {
    outcome: 'paid',
    detail: 'none',
    confirmation_number: 'R-55120',
    amount_charged_cents: 8488,
  };
  const confirmation = { on_confirmation_page: true, confirmation_number: 'R-55120' };
  const PARSERS: [string, (raw: unknown) => unknown, Record<string, unknown>][] = [
    ['one-shot', parseSignupOutput, signup],
    ['plan', parsePlanOutput, plan],
    ['review', parseReviewOutput, review],
    ['payment', parsePaymentOutput, payment],
    ['confirmation', parseConfirmationOutput, confirmation],
  ];

  type Path = (string | number)[];
  const pathsTo = (value: unknown, type: 'string' | 'number', at: Path = []): Path[] => {
    if (value !== null && typeof value === 'object') {
      return Object.entries(value).flatMap(([key, child]) => pathsTo(child, type, [...at, key]));
    }
    const found = type === 'string' ? typeof value === 'string' : typeof value === 'number';
    return found ? [at] : [];
  };
  const planted = (value: unknown, path: Path, leaf: unknown): unknown => {
    const copy = structuredClone(value);
    let node = copy as Record<string | number, unknown>;
    for (const key of path.slice(0, -1)) node = node[key] as Record<string | number, unknown>;
    node[path.at(-1) as string | number] = leaf;
    return copy;
  };

  /** Fields whose own rule refuses the digits, so no answer carries them with the flag off. */
  const REFUSES_DIGITS = new Set([
    'outcome',
    'detail',
    'cart_currency',
    'currency',
    'session_time',
  ]);
  const FIELDS = PARSERS.flatMap(([name, parse, answer]) =>
    pathsTo(answer, 'string').map((path) => ({ name, parse, answer, path, at: path.join('.') })),
  );

  it.each(FIELDS)('never leaves $name $at, in any form', ({ parse, answer, path, at }) => {
    for (const [form, digits, written] of FORMS) {
      const value = at.endsWith('provider_email') ? `${written}@example.test` : written;
      expect(holds(parse(planted(answer, path, value)), digits), form).toBe(false);
    }
  });

  it.each(FIELDS.filter(({ path }) => !REFUSES_DIGITS.has(String(path.at(-1)))))(
    'off, $name $at holds it (positive control)',
    ({ parse, answer, path, at }) => {
      for (const off of ['', 'false', 'TRUE', '1', 'true\n']) {
        vi.stubEnv(HARDENING, off);
        const value = at.endsWith('provider_email') ? `${CARD}@example.test` : CARD;
        expect(holds(parse(planted(answer, path, value)), CARD), JSON.stringify(off)).toBe(true);
      }
    },
  );

  it('off, the answer is the answer, every form as it came', () => {
    vi.stubEnv(HARDENING, '');
    for (const [, , written] of FORMS) {
      const raw = planted(plan, ['password_rule'], written);
      expect(readRun(raw)).toBe(raw);
    }
  });

  it.each(
    PARSERS.flatMap(([name, parse, answer]) =>
      pathsTo(answer, 'number').map((path) => ({ name, parse, answer, path, at: path.join('.') })),
    ),
  )('a JSON number never leaves $name $at', ({ parse, answer, path }) => {
    // The second has lost its last digits to the float, and what is left is still a card's.
    for (const [digits, value] of [
      [CARD, Number(CARD)],
      ['424242424242424', Number('4242424242424242424')],
    ] as const) {
      vi.stubEnv(HARDENING, 'true');
      expect(holds(parse(planted(answer, path, value)), digits)).toBe(false);
      vi.stubEnv(HARDENING, '');
      expect(holds(parse(planted(answer, path, value)), digits)).toBe(true);
    }
  });

  it('only the number goes: the words around it stay', () => {
    const read = parsePlanOutput(
      planted(plan, ['password_rejection_message'], `Card ${CARD} is on file, ref R-55120.`),
    );
    expect(read?.password_rejection_message).toBe(`Card ${CARD_MARK} is on file, ref R-55120.`);
  });

  it('a value at its longest is still read: the mark is no longer than a card', () => {
    const label = `${'a'.repeat(200 - 13)}4222222222222`;
    const read = parsePlanOutput(planted(plan, ['site_choices', 0, 'label'], label));
    expect(read?.site_choices[0]?.label).toBe(`${'a'.repeat(200 - 13)}${CARD_MARK}`);
  });

  it('a card that only shows once the marks are undone is taken out', () => {
    vi.stubEnv('UNTRUSTED_FIELD_MARKING_ENABLED', 'true');
    const split = '41111111<untrusted source="web" field="label"> 11111111 </untrusted>';
    const read = parsePlanOutput(planted(plan, ['site_choices', 0, 'label'], split));
    expect(read).not.toBeNull();
    expect(holds(read, CARD)).toBe(false);
  });

  it.each([
    ['a confirmation number', 'R-55120'],
    [
      'a checkout URL with long ids',
      'https://register.example-rec.test/23970/Checkout?courseId=20261205093012345&cart=9999999999999995',
    ],
    ['a checkout URL with escapes', 'https://register.example-rec.test/a%20b?n=1+437+555+0100'],
    ['a GUID', '3f2504e0-4f89-41d3-9a0c-0305e82c3301'],
    ['a 13-digit order number with no check digit', '4222222222223'],
    ['a date and a time', '2026-12-01 12:00:00'],
    ['a phone', '+1 437 555 0100'],
    ['French words', 'Natation préscolaire,  été'],
    ['nothing', ''],
  ])('%s stays as it was read', (_what, text) => {
    expect(readRun({ text, list: [text] })).toEqual({ text, list: [text] });
  });

  it('amounts, flags and nulls stay', () => {
    const raw = { total_cents: 50_000, placed: false, seats: 0, currency: null, ratio: 0.5 };
    expect(readRun(raw)).toEqual(raw);
  });

  it.each(FORMS)('a confirmation number that holds a card, %s, is none', (_form, _d, written) => {
    for (const number of [written, `R-55120 ${written}`, `R-55120/${written}/9`]) {
      const paid = parsePaymentOutput({ ...payment, confirmation_number: number });
      expect(paid).toEqual({ ...payment, confirmation_number: null });
      const read = parseConfirmationOutput({ ...confirmation, confirmation_number: number });
      expect(read).toEqual({ ...confirmation, confirmation_number: null });
    }
  });

  it('the provider confirmation number is kept (positive control)', () => {
    expect(parsePaymentOutput(payment)?.confirmation_number).toBe('R-55120');
    expect(parseConfirmationOutput(confirmation)?.confirmation_number).toBe('R-55120');
    vi.stubEnv(HARDENING, '');
    const raw = { ...payment, confirmation_number: CARD };
    expect(parsePaymentOutput(raw)?.confirmation_number).toBe(CARD);
    const marked = { ...payment, confirmation_number: CARD_MARK };
    expect(parsePaymentOutput(marked)?.confirmation_number).toBe(CARD_MARK);
  });

  it('two options whose ids held a card are not offered as one', () => {
    const option = signup.site_choices[0];
    const choices = [
      { ...option, id: CARD, label: 'Sat' },
      { ...option, id: '5500005555555559', label: 'Sun' },
      { ...option, id: 'nov-21', label: 'Nov 21' },
    ];
    const labels = (parse: typeof parseSignupOutput | typeof parsePlanOutput) =>
      parse({ ...plan, site_choices: choices })?.site_choices.map((choice) => choice.label);
    expect(labels(parsePlanOutput)).toEqual(['Nov 21']);
    expect(labels(parseSignupOutput)).toEqual(['Nov 21']);
    vi.stubEnv(HARDENING, '');
    expect(labels(parsePlanOutput)).toEqual(['Sat', 'Sun', 'Nov 21']);
  });

  it.each([false, true])(
    'the writer and the reader are handed none, page words marked: %s',
    (labelsFromPage) => {
      const requests = (written: string) => {
        const read = parsePlanOutput({
          ...plan,
          password_rejection_message: written,
          password_rule: written,
          site_choices: [{ ...signup.site_choices[0], label: written, billing_note: written }],
        });
        return [
          signupMismatchReadUserMessage({
            text: 'Nov 21 please',
            askedStart: 'January',
            choices: read?.site_choices ?? [],
            labelsFromPage,
          }),
          providerNoticeUserMessage(
            {
              kind: 'options_mismatch',
              childFirstName: 'Ada',
              opensAt: { local: '2026-12-01 07:00', timeZone: 'America/Toronto' },
              host: 'register.example-rec.test',
              language: null,
              passwordRejectionMessage: read?.password_rejection_message ?? null,
              passwordRule: read?.password_rule ?? null,
              siteChoices: read?.site_choices ?? [],
              labelsFromPage,
            },
            null,
          ),
        ].map((request) => JSON.parse(request));
      };
      for (const [form, digits, written] of FORMS) {
        for (const request of requests(written)) expect(holds(request, digits), form).toBe(false);
      }
      vi.stubEnv(HARDENING, '');
      for (const [form, digits, written] of FORMS) {
        for (const request of requests(written)) expect(holds(request, digits), form).toBe(true);
      }
    },
  );
});

describe('provider storage state', () => {
  const cookie = { name: 'sid', value: 'v', domain: '.example.test' };

  it('accepts a Playwright storage state', () => {
    const state = parseProviderStorageState({ cookies: [cookie], origins: [] });
    expect(state?.cookies[0]).toMatchObject({ name: 'sid', path: '/', secure: true });
  });

  it('refuses anything named like a password, and empty states', () => {
    expect(parseProviderStorageState({ cookies: [{ ...cookie, name: 'password' }] })).toBeNull();
    expect(
      parseProviderStorageState({
        cookies: [cookie],
        origins: [
          { origin: 'https://example.test', localStorage: [{ name: 'savedPwd', value: 'x' }] },
        ],
      }),
    ).toBeNull();
    expect(parseProviderStorageState({ cookies: [], origins: [] })).toBeNull();
    expect(parseProviderStorageState('cookies')).toBeNull();
  });
});

describe('cdp session seeder', () => {
  it('adds cookies, writes local storage per origin and disconnects', async () => {
    const calls: string[] = [];
    const connector: CdpConnector = {
      async connectOverCDP(endpoint) {
        calls.push(`connect ${endpoint}`);
        return {
          contexts: () => [
            {
              async addCookies(cookies) {
                calls.push(`cookies ${cookies.length}`);
              },
              async newPage() {
                return {
                  async goto(url: string) {
                    calls.push(`goto ${url}`);
                  },
                  async evaluate(_fn: unknown, arg: unknown) {
                    calls.push(`storage ${JSON.stringify(arg)}`);
                  },
                  async close() {
                    calls.push('page closed');
                  },
                };
              },
            },
          ],
          async close() {
            calls.push('disconnected');
          },
        };
      },
    };
    const state = parseProviderStorageState({
      cookies: [{ name: 'sid', value: 'v', domain: '.example.test' }],
      origins: [{ origin: 'https://example.test', localStorage: [{ name: 'k', value: 'v' }] }],
    });
    if (!state) throw new Error('fixture state invalid');
    await cdpSessionSeeder(connector).seed('wss://cdp.example.test', state);
    expect(calls).toEqual([
      'connect wss://cdp.example.test',
      'cookies 1',
      'goto https://example.test',
      'storage [{"name":"k","value":"v"}]',
      'page closed',
      'disconnected',
    ]);
  });
});
