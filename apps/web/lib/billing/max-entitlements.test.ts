import { setFlagEvaluatorForTests } from '@hale/flags';
import { MAX_ENTITLEMENTS, PLUS_ENTITLEMENTS, TODAY_ENTITLEMENTS } from '@hale/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { entitlementsForFamily, maxEntitlementsEnabled } from './max-entitlements';

const reads = vi.hoisted(() => ({ keys: [] as unknown[] }));

vi.mock('@hale/flags', async (importOriginal) => {
  const original = await importOriginal<typeof import('@hale/flags')>();
  return {
    ...original,
    isEnabled: (...args: Parameters<typeof original.isEnabled>) => {
      reads.keys.push(args[0]);
      return original.isEnabled(...args);
    },
  };
});

afterEach(() => {
  reads.keys.length = 0;
  setFlagEvaluatorForTests(null);
  vi.unstubAllEnvs();
});

describe('maxEntitlementsEnabled', () => {
  it('reads the catalog row, and nothing else', () => {
    expect(maxEntitlementsEnabled({ MAX_ENTITLEMENTS_ENABLED: 'true' })).toBe(true);
    expect(reads.keys).toEqual(['max-entitlements']);
  });

  it('reads the process env when no env is passed', () => {
    vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
    expect(maxEntitlementsEnabled()).toBe(true);
    vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true\n');
    expect(maxEntitlementsEnabled()).toBe(false);
  });

  it.each([true, false])('never asks PostHog: an answer of %s changes nothing', (answer) => {
    const asked = vi.fn(() => answer);
    setFlagEvaluatorForTests(asked);
    const path = { POSTHOG_FLAGS_ENABLED: 'true' };
    expect(maxEntitlementsEnabled({ ...path, MAX_ENTITLEMENTS_ENABLED: 'true' })).toBe(true);
    expect(maxEntitlementsEnabled(path)).toBe(false);
    expect(asked).not.toHaveBeenCalled();
  });

  it('is off unless the value is exactly true', () => {
    expect(maxEntitlementsEnabled({})).toBe(false);
    expect(maxEntitlementsEnabled({ MAX_ENTITLEMENTS_ENABLED: 'true\n' })).toBe(false);
    expect(maxEntitlementsEnabled({ MAX_ENTITLEMENTS_ENABLED: 'TRUE' })).toBe(false);
    expect(maxEntitlementsEnabled({ MAX_ENTITLEMENTS_ENABLED: 'on' })).toBe(false);
    expect(maxEntitlementsEnabled({ MAX_ENTITLEMENTS_ENABLED: '1' })).toBe(false);
    expect(maxEntitlementsEnabled({ MAX_ENTITLEMENTS_ENABLED: 'true' })).toBe(true);
  });

  it('ignores PostHog: unset env stays off even when POSTHOG_FLAGS_ENABLED is on', () => {
    expect(
      maxEntitlementsEnabled({
        POSTHOG_FLAGS_ENABLED: 'true',
        MAX_ENTITLEMENTS_ENABLED: undefined,
      }),
    ).toBe(false);
    expect(
      maxEntitlementsEnabled({
        POSTHOG_FLAGS_ENABLED: 'true',
        MAX_ENTITLEMENTS_ENABLED: 'TRUE',
      }),
    ).toBe(false);
  });

  it('stays on from exact env true even when POSTHOG_FLAGS_ENABLED is on', () => {
    expect(
      maxEntitlementsEnabled({
        POSTHOG_FLAGS_ENABLED: 'true',
        MAX_ENTITLEMENTS_ENABLED: 'true',
      }),
    ).toBe(true);
  });
});

describe('entitlementsForFamily', () => {
  const off = { MAX_ENTITLEMENTS_ENABLED: undefined };
  const on = { MAX_ENTITLEMENTS_ENABLED: 'true' };

  it('returns today for every tier while the flag is off', () => {
    expect(entitlementsForFamily('free', off)).toEqual(TODAY_ENTITLEMENTS);
    expect(entitlementsForFamily('plus', off)).toEqual(TODAY_ENTITLEMENTS);
    expect(entitlementsForFamily('family', off)).toEqual(TODAY_ENTITLEMENTS);
  });

  it('returns Plus for Free and Plus, Max for family, while the flag is on', () => {
    expect(entitlementsForFamily('free', on)).toEqual(PLUS_ENTITLEMENTS);
    expect(entitlementsForFamily('plus', on)).toEqual(PLUS_ENTITLEMENTS);
    expect(entitlementsForFamily('family', on)).toEqual(MAX_ENTITLEMENTS);
  });

  it('keeps Max entitlements for the permanent comp while the flag is off', () => {
    expect(
      entitlementsForFamily('family', off, '2bdfc7d1-a146-4ceb-8ec6-93cca0540317'),
    ).toEqual(MAX_ENTITLEMENTS);
  });
});
