import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { schema } from '@hale/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sourceCodeFromBody } from '~/lib/channel/intake/copy';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeRadar,
  fakeSilentAnswerComposer,
  makeFakeDb,
} from '~/lib/channel/intake/fakes';
import type { IntentReading } from '~/lib/channel/intake/intent';
import { type IntakeDeps, handleInboundSms } from '~/lib/channel/intake/machine';
import { scriptedFriendVoice } from '~/lib/channel/intake/scripted-friend-voice.fixture';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { PORTAL_INTAKE_PREFILL, textStartHref } from '~/lib/text-hale-target';
import { mintedTextStartHref } from './browser';
import {
  TEXT_START_PREFILL_FR,
  bodyWithoutTextStartToken,
  buildTextStartBody,
  isTextStartToken,
  parseViaTag,
  textStartTokenFromBody,
} from './grammar';
import { handleTextStartRequest, textStartCorsHeaders } from './handler';
import { newTextStartToken, textStartTokenHash } from './store';

/**
 * VIL-918. Red on main: these modules do not exist there. The locked sentence
 * is a prefix of every composer body. A bad token never changes the reply.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14375550123';
const NOW = new Date('2026-07-30T12:00:00.000Z');
const TOKEN = 't_k7m2p9qx4n';
const SOURCE = 'earlyon-richmondhill';
const DISTINCT = 'browser-distinct-01';
const NUMBER = '+14375550199';

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.122 Mobile Safari/537.36';
const IPHONE_IG = `${IPHONE} Instagram 330.0.0.0`;
const ANDROID_IG = `${ANDROID} Instagram 330.0.0.0`;
const IPHONE_FB =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/460.0.0.32;FBDV/iPhone16,1;FBMD/iPhone;FBSN/iOS;FBSV/17.5;FBSS/3;FBID/phone;FBLC/en_US;FBOP/5]';
const ANDROID_FB = `${ANDROID} [FB_IAB/FB4A;FBAV/460.0.0.0;]`;
const CRAWLER = `${ANDROID} facebookexternalhit/1.1`;

const YES: IntentReading = { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' };

function decodedBody(href: string): string {
  const intent = /S\.sms_body=([^;]*)/.exec(href);
  if (intent?.[1]) return decodeURIComponent(intent[1]);
  const sms = /[?&]body=([^&]*)/.exec(href);
  if (!sms?.[1]) throw new Error('composer href has no body');
  return decodeURIComponent(sms[1]);
}

function depsFor(
  transport: FakeTransport,
  joined: Array<{ distinctId: string; sessionId: string }>,
  heard: string[],
): IntakeDeps {
  const voice = scriptedFriendVoice;
  return {
    transport,
    threadMessage: async () => 'conv-1',
    openQuestions: fakeNoOpenQuestions,
    extractor: new FakeExtractor([{ children: [], postalCode: null }]),
    intentReader: new FakeIntentReader([YES]),
    radar: {
      async compose(input) {
        return fakeRadar.compose(input);
      },
    },
    answerComposer: fakeSilentAnswerComposer,
    friendVoice: {
      async compose(input, options) {
        heard.push(input.parentWords);
        return voice.compose(input, options);
      },
    },
    identityAsk: new FakeIdentityAsk(),
    limiter: new FakeRateLimiter(() => NOW.getTime()),
    now: NOW,
    textStartJoin: async (distinctId, sessionId) => {
      joined.push({ distinctId, sessionId });
      return 'sent';
    },
  };
}

async function firstText(
  body: string,
  prepare?: (fake: ReturnType<typeof makeFakeDb>) => Promise<void>,
) {
  const fake = makeFakeDb();
  if (prepare) await prepare(fake);
  const transport = new FakeTransport();
  const joined: Array<{ distinctId: string; sessionId: string }> = [];
  const heard: string[] = [];
  const result = await handleInboundSms(
    fake.db,
    transport.inbound(PHONE, body, { receivedAt: NOW }),
    depsFor(transport, joined, heard),
  );
  const session = fake.rows(schema.smsIntakeSessions)[0] as
    | { id: string; sourceCode: string | null; phoneHash: string }
    | undefined;
  const tokenRow = fake.rows(schema.textStartTokens)[0] as
    | {
        tokenHash: string;
        distinctId: string;
        resolvedAt: Date | null;
        sessionId: string | null;
        phoneHash: string | null;
      }
    | undefined;
  return { result, bodies: transport.bodies(), heard, joined, session, tokenRow };
}

beforeEach(() => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'false');
});
afterEach(() => {
  vi.unstubAllEnvs();
  process.env.APP_ENCRYPTION_KEY = '';
});

describe('text-start token round-trip', () => {
  const expected = buildTextStartBody(PORTAL_INTAKE_PREFILL, SOURCE, TOKEN);

  it('keeps the locked sentence and the source, and carries the token', () => {
    expect(expected.startsWith(PORTAL_INTAKE_PREFILL)).toBe(true);
    expect(expected).toBe(`${PORTAL_INTAKE_PREFILL} (via ${SOURCE} ${TOKEN})`);
    expect(sourceCodeFromBody(expected)).toBe(SOURCE);
    expect(textStartTokenFromBody(expected)).toBe(TOKEN);
    expect(bodyWithoutTextStartToken(expected)).toBe(`${PORTAL_INTAKE_PREFILL} (via ${SOURCE})`);
  });

  it.each([
    ['apple &body=', IPHONE, 'amp'],
    ['android ?body=', ANDROID, 'query'],
    ['instagram iOS &body=', IPHONE_IG, 'amp'],
    ['instagram android intent', ANDROID_IG, 'intent'],
    ['facebook iOS &body=', IPHONE_FB, 'amp'],
    ['facebook android intent', ANDROID_FB, 'intent'],
  ] as const)('%s', (_label, ua, shape) => {
    const href = textStartHref({
      ua,
      smsNumber: NUMBER,
      prefill: PORTAL_INTAKE_PREFILL,
      source: SOURCE,
      token: TOKEN,
    });
    if (shape === 'amp') {
      expect(href.startsWith(`sms:${NUMBER}&body=`)).toBe(true);
      expect(href.includes('?')).toBe(false);
    } else if (shape === 'query') {
      expect(href.startsWith(`sms:${NUMBER}?body=`)).toBe(true);
      expect(href.includes('&body=')).toBe(false);
    } else {
      expect(href.startsWith(`intent:${NUMBER}#Intent;`)).toBe(true);
      expect(href).toContain('scheme=smsto');
      expect(href).toContain('S.sms_body=');
      expect(href.endsWith(';end')).toBe(true);
    }
    const body = decodedBody(href);
    expect(body).toBe(expected);
    expect(body.startsWith(PORTAL_INTAKE_PREFILL)).toBe(true);
    expect(parseViaTag(body)).toEqual({ source: SOURCE, token: TOKEN });
  });

  it('does not treat the Facebook crawler as an in-app tap', () => {
    const href = textStartHref({
      ua: CRAWLER,
      smsNumber: NUMBER,
      prefill: PORTAL_INTAKE_PREFILL,
      source: SOURCE,
      token: TOKEN,
    });
    expect(href.startsWith(`sms:${NUMBER}?body=`)).toBe(true);
    expect(decodedBody(href)).toBe(expected);
  });

  it('leaves a tampered token out of the href and still keeps the source', () => {
    const href = textStartHref({
      ua: IPHONE,
      smsNumber: NUMBER,
      prefill: PORTAL_INTAKE_PREFILL,
      source: SOURCE,
      token: 't_not-valid',
    });
    expect(decodedBody(href)).toBe(`${PORTAL_INTAKE_PREFILL} (via ${SOURCE})`);
    expect(href.includes('?')).toBe(false);
  });

  it('puts the token the mint endpoint returned into the device href', async () => {
    const href = await mintedTextStartHref({
      ua: ANDROID_IG,
      smsNumber: NUMBER,
      prefill: PORTAL_INTAKE_PREFILL,
      source: SOURCE,
      distinctId: DISTINCT,
      fetchImpl: async () => Response.json({ enabled: true, token: TOKEN, body: expected }),
    });
    expect(href.startsWith('intent:')).toBe(true);
    expect(decodedBody(href)).toBe(expected);
  });
});

describe('text-start mint', () => {
  it('writes nothing while plan v2 is off', async () => {
    const database = new Proxy({} as ReturnType<typeof makeFakeDb>['db'], {
      get() {
        throw new Error('wrote');
      },
    });
    const response = await handleTextStartRequest(
      new Request('https://app.villagehale.com/api/text-start', {
        method: 'POST',
        body: JSON.stringify({ distinctId: DISTINCT, source: SOURCE }),
      }),
      { database, now: NOW, enabled: false },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: false });
  });

  it('mints an opaque token and returns the composer body', async () => {
    const fake = makeFakeDb();
    const response = await handleTextStartRequest(
      new Request('https://app.villagehale.com/api/text-start', {
        method: 'POST',
        body: JSON.stringify({
          distinctId: DISTINCT,
          source: SOURCE,
          prefill: TEXT_START_PREFILL_FR,
        }),
      }),
      { database: fake.db, now: NOW, enabled: true },
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      enabled: boolean;
      token: string;
      body: string;
      expiresAt: string;
    };
    expect(payload.enabled).toBe(true);
    expect(isTextStartToken(payload.token)).toBe(true);
    expect(payload.body.startsWith(TEXT_START_PREFILL_FR)).toBe(true);
    expect(payload.body).toBe(buildTextStartBody(TEXT_START_PREFILL_FR, SOURCE, payload.token));
    expect(textStartTokenFromBody(payload.body)).toBe(payload.token);
    const row = fake.rows(schema.textStartTokens)[0] as {
      tokenHash: string;
      distinctId: string;
      sourceCode: string;
    };
    expect(row.distinctId).toBe(DISTINCT);
    expect(row.sourceCode).toBe(SOURCE);
    expect(row.tokenHash).toBe(textStartTokenHash(payload.token));
    expect(JSON.stringify(row).includes(payload.token)).toBe(false);
    expect(new Date(payload.expiresAt).getTime() - NOW.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('does not mint without a distinct id, and still returns a body', async () => {
    const fake = makeFakeDb();
    const response = await handleTextStartRequest(
      new Request('https://app.villagehale.com/api/text-start', {
        method: 'POST',
        body: JSON.stringify({ source: 'internal' }),
      }),
      { database: fake.db, now: NOW, enabled: true },
    );
    const payload = (await response.json()) as { token: null; reason: string; body: string };
    expect(payload.token).toBeNull();
    expect(payload.reason).toBe('no_distinct_id');
    expect(payload.body).toBe(`${PORTAL_INTAKE_PREFILL} (via internal)`);
    expect(fake.rows(schema.textStartTokens)).toHaveLength(0);
    // internal is a registered attribution code, so the composer body still carries it.
    expect(sourceCodeFromBody(payload.body)).toBe('internal');
  });

  it('refuses a sentence that is not one of the two locked hellos', async () => {
    const fake = makeFakeDb();
    const response = await handleTextStartRequest(
      new Request('https://app.villagehale.com/api/text-start', {
        method: 'POST',
        body: JSON.stringify({ distinctId: DISTINCT, prefill: 'Hello there' }),
      }),
      { database: fake.db, now: NOW, enabled: true },
    );
    expect(response.status).toBe(400);
    expect(fake.rows(schema.textStartTokens)).toHaveLength(0);
  });

  it('allows the marketing site origins and no one else', () => {
    expect(
      textStartCorsHeaders('https://www.villagehale.com').get('access-control-allow-origin'),
    ).toBe('https://www.villagehale.com');
    expect(textStartCorsHeaders('https://villagehale.com').get('access-control-allow-origin')).toBe(
      'https://villagehale.com',
    );
    expect(
      textStartCorsHeaders('https://evil.example').get('access-control-allow-origin'),
    ).toBeNull();
    expect(textStartCorsHeaders(null).get('access-control-allow-origin')).toBeNull();
  });

  it('locks both prefills to the marketing site file', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../../../site/lib/text-entry.ts', import.meta.url)),
      'utf8',
    );
    const english = /export const INTAKE_PREFILL = (["'])(.*?)\1;/.exec(src)?.[2];
    const french = /export const INTAKE_PREFILL_FR = (["'])(.*?)\1;/.exec(src)?.[2];
    expect(english).toBe(PORTAL_INTAKE_PREFILL);
    expect(french).toBe(TEXT_START_PREFILL_FR);
  });
});

describe('text-start resolve', () => {
  const clean = buildTextStartBody(PORTAL_INTAKE_PREFILL, SOURCE, null);
  const tagged = buildTextStartBody(PORTAL_INTAKE_PREFILL, SOURCE, TOKEN);

  function seed(expiresAt: Date) {
    return async (fake: ReturnType<typeof makeFakeDb>) => {
      await fake.db.insert(schema.textStartTokens).values({
        tokenHash: textStartTokenHash(TOKEN),
        distinctId: DISTINCT,
        sourceCode: SOURCE,
        expiresAt,
      });
    };
  }

  it('resolves the token on the first inbound text', async () => {
    const cleanRun = await firstText(clean);
    const run = await firstText(tagged, seed(new Date(NOW.getTime() + 60_000)));

    expect(run.result).toEqual(cleanRun.result);
    expect(run.bodies).toEqual(cleanRun.bodies);
    expect(run.heard[0]).toBe(clean);
    expect(run.heard[0]).not.toContain(TOKEN);
    expect(run.session?.sourceCode).toBe(SOURCE);
    expect(run.tokenRow?.resolvedAt).toEqual(NOW);
    expect(run.tokenRow?.sessionId).toBe(run.session?.id);
    expect(run.tokenRow?.phoneHash).toBe(phoneBlindIndex(PHONE));
    expect(run.tokenRow?.phoneHash).toBe(run.session?.phoneHash);
    expect(run.joined).toEqual([{ distinctId: DISTINCT, sessionId: run.session?.id }]);
    expect(JSON.stringify(run.tokenRow).includes(TOKEN)).toBe(false);
  });

  it('ignores a tampered token and does not change the reply', async () => {
    const tampered = `${PORTAL_INTAKE_PREFILL} (via ${SOURCE} t_not-valid)`;
    const cleanRun = await firstText(clean);
    const run = await firstText(tampered);

    expect(run.bodies).toEqual(cleanRun.bodies);
    expect(run.heard[0]).toBe(clean);
    expect(run.session?.sourceCode).toBe(SOURCE);
    expect(run.joined).toEqual([]);
    expect(textStartTokenFromBody(tampered)).toBeNull();
    expect(sourceCodeFromBody(tampered)).toBe(SOURCE);
  });

  it('ignores an expired token and does not change the reply', async () => {
    const cleanRun = await firstText(clean);
    const run = await firstText(tagged, seed(new Date(NOW.getTime() - 60_000)));

    expect(run.bodies).toEqual(cleanRun.bodies);
    expect(run.heard[0]).toBe(clean);
    expect(run.tokenRow?.resolvedAt).toBeNull();
    expect(run.tokenRow?.sessionId).toBeNull();
    expect(run.tokenRow?.phoneHash).toBeNull();
    expect(run.joined).toEqual([]);
  });

  it('ignores an unknown token and does not change the reply', async () => {
    const cleanRun = await firstText(clean);
    const run = await firstText(tagged);

    expect(run.bodies).toEqual(cleanRun.bodies);
    expect(run.heard[0]).toBe(clean);
    expect(run.tokenRow).toBeUndefined();
    expect(run.joined).toEqual([]);
  });
});

describe('newTextStartToken', () => {
  it('matches the token grammar', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const token = newTextStartToken();
      expect(isTextStartToken(token)).toBe(true);
      seen.add(token);
    }
    expect(seen.size).toBe(20);
  });
});
