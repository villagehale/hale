import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';

const ID = 'cs_test_poll';
const REF = createHash('sha256').update(ID).digest('hex').slice(0, 32);
const NONCE = 'n'.repeat(43);
const STATUS_URL = `https://villagehale.com/api/checkout-status?checkout_ref=${REF}`;

/** The pending page's own poll, from the browser that holds this checkout. */
function poll(): Request {
  return new Request(STATUS_URL, { headers: { cookie: `hale_co_${REF}=${ID}.${NONCE}.` } });
}

function stubApp(view: unknown, status = 200) {
  const fetchMock = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          transactionId: 'cs_test_poll',
          value: 59,
          currency: 'CAD',
          paid: true,
          tier: 'plus',
          ...(view === undefined ? {} : { view }),
        }),
        { status },
      ),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('GET /api/checkout-status', () => {
  it('is a 404 with the flag off and never asks the app', async () => {
    vi.stubEnv('CHECKOUT_SUCCESS_STATES_ENABLED', undefined);
    const fetchMock = stubApp({ state: 'plan_active' });
    const res = await GET(poll());
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('with the flag on', () => {
    beforeEach(() => {
      vi.stubEnv('CHECKOUT_SUCCESS_STATES_ENABLED', 'true');
    });

    it.each([
      [
        'a malformed ref',
        new Request('https://villagehale.com/api/checkout-status?checkout_ref=x'),
      ],
      ['no cookie', new Request(STATUS_URL)],
      [
        'the session id alone',
        new Request(`https://villagehale.com/api/checkout-status?session_id=${ID}`),
      ],
    ])('is a 400 on %s, without asking the app', async (_name, request) => {
      const fetchMock = stubApp({ state: 'plan_active' });
      const res = await GET(request);
      expect(res.status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('asks the app with the id and the proof its cookie holds', async () => {
      const fetchMock = stubApp({ state: 'pending' });
      await GET(poll());
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toContain(`session_id=${ID}`);
      expect(url).not.toContain(NONCE);
      expect(new Headers(init.headers).get('x-hale-checkout-proof')).toBe(NONCE);
    });

    it('is unsettled while the state is pending', async () => {
      stubApp({ state: 'pending' });
      const res = await GET(poll());
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ settled: false });
    });

    it('says only that it settled, never who or which state', async () => {
      stubApp({ state: 'plan_active', firstName: 'Riley', checkInDue: true });
      const res = await GET(poll());
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.text()).toBe('{"settled":true}');
    });

    it.each(['receipt', 'under_review', 'not_paid', 'unknown', 'new_visitor'])(
      'ends the wait on %s',
      async (state) => {
        stubApp({ state });
        const res = await GET(poll());
        expect(await res.json()).toEqual({ settled: true });
      },
    );

    it('stays unsettled when the app fails or sends no view', async () => {
      stubApp({ state: 'plan_active' }, 502);
      expect(await (await GET(poll())).json()).toEqual({ settled: false });
      stubApp(undefined);
      expect(await (await GET(poll())).json()).toEqual({ settled: false });
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')));
      expect(await (await GET(poll())).json()).toEqual({ settled: false });
    });
  });
});
