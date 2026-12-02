import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  drawPricingHeadline,
  parsePricingHeadlineOverride,
  pricingHeadlineOverrideActive,
} from './pricing-headline-flag';

const FLAG = 'exp-pricing-headline-holiday-2026';
const ON = {
  NEXT_PUBLIC_POSTHOG_KEY: 'phc_test_key',
  NEXT_PUBLIC_POSTHOG_WEB_ENABLED: 'true',
  NEXT_PUBLIC_POSTHOG_HOST: 'https://us.i.posthog.com',
};

/** PostHog's answer for one flag, as POST /flags/?v=2 gives it. */
const flag = (value: object) => Response.json({ flags: { [FLAG]: { key: FLAG, ...value } } });

function posthog(answer: () => Response | Promise<Response>) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => answer());
}

const draw = (fetchImpl: ReturnType<typeof posthog>, env: Record<string, string> = ON) => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return drawPricingHeadline(fetchImpl as unknown as typeof fetch);
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('the headline PostHog draws for one page', () => {
  it.each(['control', 'mental_load'])('is %s when the flag says so', async (variant) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await draw(posthog(() => flag({ enabled: true, variant })))).toBe(variant);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each<[string, () => Response]>([
    ['off', () => flag({ enabled: false })],
    ['on with no variant', () => flag({ enabled: true })],
    ['a holdout', () => flag({ enabled: true, variant: 'holdout-727' })],
    ['a variant with no line of ours', () => flag({ enabled: true, variant: 'test' })],
    ['a name every object has', () => flag({ enabled: true, variant: 'constructor' })],
    ['missing', () => Response.json({ flags: {} })],
    ['over the quota', () => Response.json({ flags: {}, quotaLimited: ['feature_flags'] })],
  ])('is none, quietly, when the flag is %s', async (_what, answer) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await draw(posthog(answer))).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each<[string, () => Response | Promise<Response>]>([
    [
      'an error status',
      () =>
        Response.json(
          { flags: { [FLAG]: { enabled: true, variant: 'control' } } },
          { status: 503 },
        ),
    ],
    ['a body that is not JSON', () => new Response('<html>')],
    ['no connection', () => Promise.reject(new TypeError('fetch failed'))],
  ])('is none, and says so, after %s', async (_what, answer) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await draw(posthog(answer))).toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      { event: 'pricing_headline_no_answer', reason: expect.any(String) },
      'pricing headline',
    );
  });

  it('is none when PostHog takes longer than the page waits', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const slow = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          setTimeout(() => resolve(flag({ enabled: true, variant: 'mental_load' })), 5_000).unref();
        }),
    );
    expect(await draw(slow as never)).toBeNull();
    expect(slow.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it('tells PostHog nothing of the visitor, and draws each page on its own', async () => {
    const fetchImpl = posthog(() => flag({ enabled: true, variant: 'control' }));
    await draw(fetchImpl);
    await draw(fetchImpl);
    const asked = fetchImpl.mock.calls.map(([url, init]) => {
      expect(String(url)).toBe('https://us.i.posthog.com/flags/?v=2');
      expect(init?.method).toBe('POST');
      expect([...new Headers(init?.headers).keys()]).toEqual(['content-type']);
      return JSON.parse(String(init?.body));
    });
    for (const body of asked) {
      expect(body).toEqual({
        api_key: 'phc_test_key',
        distinct_id: expect.stringMatching(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
        flag_keys_to_evaluate: [FLAG],
        geoip_disable: true,
      });
    }
    expect(asked[0].distinct_id).not.toBe(asked[1].distinct_id);
  });

  it.each([
    { NEXT_PUBLIC_POSTHOG_KEY: '' },
    { NEXT_PUBLIC_POSTHOG_WEB_ENABLED: '' },
    { NEXT_PUBLIC_POSTHOG_WEB_ENABLED: 'TRUE' },
  ])('is not asked for with %o, where no event could be sent either', async (over) => {
    const fetchImpl = posthog(() => flag({ enabled: true, variant: 'mental_load' }));
    expect(await draw(fetchImpl, { ...ON, ...over })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});


describe('the Preview headline override', () => {
  it.each(['control', 'mental_load'] as const)('reads %s', (variant) => {
    expect(parsePricingHeadlineOverride(variant)).toBe(variant);
  });

  it.each(['', 'test', 'CONTROL', 'constructor', null, undefined])(
    'ignores %j',
    (raw) => {
      expect(parsePricingHeadlineOverride(raw)).toBeNull();
    },
  );

  it('is on in preview and local, and off in production', () => {
    expect(pricingHeadlineOverrideActive({ VERCEL_ENV: 'preview' })).toBe(true);
    expect(pricingHeadlineOverrideActive({ VERCEL_ENV: 'development' })).toBe(true);
    expect(pricingHeadlineOverrideActive({})).toBe(true);
    expect(pricingHeadlineOverrideActive({ VERCEL_ENV: 'production' })).toBe(false);
  });
});
