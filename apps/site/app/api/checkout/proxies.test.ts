import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as code } from './code/route';
import { POST as verify } from './verify/route';

const ID = 'cs_test_proxy';
const REF = createHash('sha256').update(ID).digest('hex').slice(0, 32);
const A = 'a'.repeat(43);
const B = 'b'.repeat(43);
const PHONE = '+14165550100';

const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
  Response.json({ status: 'sent', direct: true, bound: false, phone: PHONE }),
);

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('VERCEL_AUTOMATION_BYPASS_SECRET', '');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function post(
  route: (request: Request) => Promise<Response>,
  body: Record<string, unknown>,
  cookie?: string,
): Promise<Response> {
  return route(
    new Request('https://www.villagehale.com/api/checkout/x', {
      method: 'POST',
      headers: cookie ? { cookie } : {},
      body: JSON.stringify(body),
    }),
  );
}

function forwarded(): { url: string; headers: Headers; body: unknown } {
  const [url = '', init] = fetchMock.mock.calls.at(-1) ?? [];
  return { url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
}

const HELD = `other=1; hale_co_${REF}=${ID}.${A}.${B}`;

describe('the checkout proxies', () => {
  it('take the session id and both nonces from the cookie the ref names', async () => {
    const res = await post(code, { checkoutRef: REF, phone: PHONE, resend: true }, HELD);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(forwarded().url).toMatch(/\/api\/billing\/pricing-checkout\/code$/);
    expect(forwarded().body).toEqual({
      sessionId: ID,
      proof: `${A}.${B}`,
      phone: PHONE,
      resend: true,
    });

    await post(verify, { checkoutRef: REF, phone: PHONE, code: '123456' }, HELD);
    expect(forwarded().url).toMatch(/\/api\/billing\/pricing-checkout\/verify$/);
    expect(forwarded().body).toEqual({
      sessionId: ID,
      proof: `${A}.${B}`,
      code: '123456',
      phone: PHONE,
    });
  });

  it('never take a proof or a session from the browser’s body', async () => {
    await post(code, { checkoutRef: REF, sessionId: 'cs_test_other', proof: A, phone: PHONE });
    expect(forwarded().body).toEqual({ ref: REF, phone: PHONE, resend: false });
  });

  it('forward the ref alone without the cookie, and another checkout’s cookie counts for nothing', async () => {
    const other = `hale_co_${'0'.repeat(32)}=cs_test_other.${A}.`;
    for (const cookie of [undefined, other, `hale_co_${REF}=not-an-id.${A}.`]) {
      await post(verify, { checkoutRef: REF, phone: PHONE, code: '123456' }, cookie);
      expect(forwarded().body).toEqual({ ref: REF, code: '123456', phone: PHONE });
    }
  });

  it('read the same cookie for a page loaded before this one, which still posts the id', async () => {
    await post(code, { sessionId: ID, phone: PHONE, resend: true }, HELD);
    expect(forwarded().body).toMatchObject({ sessionId: ID, proof: `${A}.${B}` });
    await post(code, { sessionId: ID, phone: PHONE, resend: true });
    expect(forwarded().body).toEqual({ ref: REF, phone: PHONE, resend: true });
  });

  it.each([
    ['nothing', {}],
    ['a malformed ref', { checkoutRef: 'nope' }],
    ['a malformed id', { sessionId: 'nope' }],
  ])('answer no_payment to %s, without asking the app', async (_name, body) => {
    for (const route of [code, verify]) {
      const res = await post(route, { ...body, code: '123456' }, HELD);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ status: 'no_payment' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('send the Preview bypass only when it is set', async () => {
    for (const [route, body] of [
      [code, { checkoutRef: REF }],
      [verify, { checkoutRef: REF, code: '123456' }],
    ] as const) {
      await post(route, body, HELD);
      expect(forwarded().headers.get('x-vercel-protection-bypass')).toBeNull();
      vi.stubEnv('VERCEL_AUTOMATION_BYPASS_SECRET', 'bypass-secret');
      await post(route, body, HELD);
      expect(forwarded().headers.get('x-vercel-protection-bypass')).toBe('bypass-secret');
      vi.stubEnv('VERCEL_AUTOMATION_BYPASS_SECRET', '');
    }
  });
});
