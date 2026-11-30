import { describe, expect, it, vi } from 'vitest';
import { FLAGS, type FlagSpec, PAYMENT_ENV_ONLY } from './catalog.js';
import { syncFlags } from './sync.js';

const SYNCED = (FLAGS as readonly FlagSpec[]).filter((spec) => !spec.envOnly);
const ON_BY_DEFAULT = SYNCED.filter((spec) => spec.default === true || spec.default === 'enforce');
const LIT = { F14_ENABLED: 'true', AUTHORIZED_SIGNUP_ENABLED: 'on' };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('syncFlags', () => {
  it('--dry does not write and never creates payment flags', async () => {
    const fetchImpl = vi.fn();
    const result = await syncFlags({
      dry: true,
      env: { POSTHOG_PERSONAL_API_KEY: 'phx', POSTHOG_PROJECT_ID: '1' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.dry).toBe(true);
    expect(result.flags.length).toBe(SYNCED.length);
    expect(
      result.flags.filter((row) => row.action === 'would-create').map((row) => row.env),
    ).toEqual(ON_BY_DEFAULT.map((spec) => spec.env));
    expect(result.flags.filter((row) => row.action === 'left-off').length).toBe(
      SYNCED.length - ON_BY_DEFAULT.length,
    );
    expect(result.skippedPayments).toEqual(PAYMENT_ENV_ONLY.map((row) => row.env));
    expect(result.flags.some((row) => row.env.includes('PAYMENT'))).toBe(false);
    expect(result.flags.some((row) => row.env.includes('APP_CLIP_PAY'))).toBe(false);
  });

  it('creates the missing flags that are on at 100% and leaves matching ones unchanged', async () => {
    const existing = {
      id: 9,
      key: 'f14',
      name: 'f14 (F14_ENABLED)',
      active: true,
      filters: { groups: [{ properties: [], rollout_percentage: 100 }] },
    };
    const created: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (path.includes('/groups_types/')) return jsonResponse([]);
      if (path.includes('/feature_flags') && (!init || init.method === 'GET')) {
        return jsonResponse({ results: [existing], next: null });
      }
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as {
          key: string;
          filters: { groups: Array<{ rollout_percentage: number }> };
        };
        created.push(body.key);
        expect(body.filters.groups[0]?.rollout_percentage).toBe(100);
        return jsonResponse({ id: 1, ...body }, 201);
      }
      throw new Error(`unexpected ${init?.method} ${path}`);
    });

    const result = await syncFlags({
      env: {
        ...LIT,
        POSTHOG_PERSONAL_API_KEY: 'phx',
        POSTHOG_PROJECT_ID: '1',
        POSTHOG_HOST: 'https://us.i.posthog.com',
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.flags.find((row) => row.key === 'f14')?.action).toBe('unchanged');
    expect(created.length).toBe(ON_BY_DEFAULT.length + 1);
    expect(created).not.toContain('email-alert');
    expect(created).not.toContain('ingest-body-max');
    expect(created).not.toContain('thread-onboarding-v2');
    expect(created).not.toContain('browser-use-signup-payment');
    expect(created).toContain('authorized-signup');
    expect(created).toContain('claim-reader-mode');
  });
});
