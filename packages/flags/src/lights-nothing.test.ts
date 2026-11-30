import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as browser from './browser.js';
import { FLAGS, type FlagSpec } from './catalog.js';
import * as server from './evaluate.js';
import { hashFamilyIdForFlags } from './hash.js';
import { type LoadedPoller, evaluateLoadedFlag } from './local.js';
import { syncFlags } from './sync.js';

const loaded = vi.hoisted(() => ({ poller: undefined as unknown }));
vi.mock('./client.js', async (original) => ({
  ...(await original<typeof import('./client.js')>()),
  flagsPoller: () => loaded.poller,
}));

const CATALOG: readonly FlagSpec[] = FLAGS;
const LISTED = 'family-listed';
const SALT = 'test-salt';
const PATH_ON = { POSTHOG_FLAGS_ENABLED: 'true', POSTHOG_ID_SALT: SALT };
const READERS = { server, browser };
const VIEWERS = [undefined, 'family-plain', LISTED];

const ON_WORD = { 'trimmed-on': 'on', 'exact-on': 'on' } as Record<string, string>;

/** The env value that turns a boolean flag on by its own parser. */
function onEnv(spec: FlagSpec): Record<string, string> {
  const value = spec.parser === 'inverted-disabled' ? 'false' : (ON_WORD[spec.parser] ?? 'true');
  return {
    [spec.env]: value,
    ...(spec.envAlso ? { [spec.envAlso.env]: spec.envAlso.value } : {}),
    ...(spec.allowlistEnv ? { [spec.allowlistEnv]: LISTED } : {}),
  };
}

type Shape = { variant?: string; active?: boolean; perFamily?: boolean };

function payload({ variant, active = true, perFamily = false }: Shape = {}): LoadedPoller {
  const flag = (spec: FlagSpec) => {
    const own = spec.type === 'boolean' && VARIANTS.includes(variant ?? '') ? undefined : variant;
    return {
      key: spec.posthogKey,
      active,
      filters: {
        groups: [{ properties: [], rollout_percentage: 100, variant: own }],
        ...(perFamily ? { aggregation_group_type_index: 0 } : {}),
        ...(own ? { multivariate: { variants: [{ key: own, rollout_percentage: 100 }] } } : {}),
      },
    };
  };
  return {
    isLocalEvaluationReady: () => true,
    groupTypeMapping: { '0': 'family' },
    featureFlagsByKey: Object.fromEntries(CATALOG.map((spec) => [spec.posthogKey, flag(spec)])),
  };
}

/** What each reader must say with the flag's env unset, from the catalog row alone. */
function unsetAnswer(spec: FlagSpec, viewer: string | undefined) {
  const value = String(spec.default);
  if (spec.type === 'multivariate') return { enabled: value !== 'off', value };
  const armed = spec.allowlistMode === 'arm' && viewer === LISTED;
  const enabled = armed || (spec.default === true && !spec.envAlso);
  return { enabled, value: String(enabled) };
}

const MULTIVARIATE = CATALOG.filter((spec) => spec.type === 'multivariate');
const VARIANTS = [...new Set(MULTIVARIATE.flatMap((spec) => [...(spec.variants ?? [])]))];
const LIT_SHAPES: Shape[] = [undefined, 'true', 'on', ...VARIANTS].flatMap((variant) => [
  { variant },
  { variant, perFamily: true },
]);

beforeEach(() => {
  loaded.poller = undefined;
});

describe('PostHog can light nothing: every catalog flag on in PostHog', () => {
  it('controls: the catalog is whole and the payload answers for every flag and family', () => {
    expect(CATALOG.length).toBeGreaterThan(100);
    expect([...VARIANTS].sort()).toEqual(['enforce', 'live', 'off', 'shadow']);
    const hash = hashFamilyIdForFlags('family-plain', SALT);
    for (const spec of CATALOG) {
      expect(evaluateLoadedFlag(payload(), spec.posthogKey, hash)).toBe(true);
      for (const variant of VARIANTS) {
        expect(
          evaluateLoadedFlag(payload({ variant, perFamily: true }), spec.posthogKey, hash, {
            family: hash,
          }),
        ).toBe(spec.type === 'multivariate' ? variant : true);
      }
    }
  });

  it.each(LIT_SHAPES)('changes nothing for a flag whose env is unset: %j', (shape) => {
    loaded.poller = payload(shape);
    const wrong: string[] = [];
    for (const spec of CATALOG) {
      const env = { ...PATH_ON, ...(spec.allowlistEnv ? { [spec.allowlistEnv]: LISTED } : {}) };
      for (const viewer of VIEWERS) {
        const want = unsetAnswer(spec, viewer);
        for (const [name, read] of Object.entries(READERS)) {
          if (read.isEnabled(spec.key, viewer, env) !== want.enabled)
            wrong.push(`${name} isEnabled ${spec.key}`);
          if (read.flagValue(spec.key, viewer, env) !== want.value)
            wrong.push(`${name} flagValue ${spec.key}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it.each(['', 'true\n', 'TRUE', '1'])(
    'lights no default-off flag whose env value is not an on-value: %j',
    (raw) => {
      loaded.poller = payload();
      const lit = CATALOG.filter((spec) => spec.default === false || spec.default === 'off')
        .filter((spec) => !(spec.parser === 'trimmed-true' && raw === 'true\n'))
        .filter((spec) =>
          server.isEnabled(spec.key, 'family-plain', { ...PATH_ON, [spec.env]: raw }),
        );
      expect(lit.map((spec) => spec.key)).toEqual([]);
    },
  );

  it('an env-only flag ignores PostHog both ways; the send pause is one', () => {
    const envOnly = CATALOG.filter((spec) => spec.envOnly);
    expect(envOnly.map((spec) => spec.key)).toContain('proactive-sends-paused');
    expect(envOnly.map((spec) => spec.key)).toContain('thread-onboarding-v2');
    for (const spec of envOnly) {
      loaded.poller = payload();
      expect(server.isEnabled(spec.key, LISTED, PATH_ON)).toBe(spec.default);
      loaded.poller = payload({ active: false });
      expect(server.isEnabled(spec.key, LISTED, { ...PATH_ON, ...onEnv(spec) })).toBe(true);
    }
  });

  it('control: a boolean flag that is on in the env still obeys a PostHog off', () => {
    const booleans = CATALOG.filter((spec) => spec.type === 'boolean' && !spec.envOnly);
    expect(booleans.length).toBeGreaterThan(50);
    for (const spec of booleans) {
      const env = { ...PATH_ON, ...onEnv(spec) };
      for (const viewer of [undefined, LISTED]) {
        loaded.poller = payload();
        expect([spec.key, server.isEnabled(spec.key, viewer, env)]).toEqual([spec.key, true]);
        loaded.poller = payload({ active: false });
        expect([spec.key, server.isEnabled(spec.key, viewer, env)]).toEqual([spec.key, false]);
      }
    }
  });

  it.each(MULTIVARIATE.map((spec) => [spec.key, spec] as const))(
    '%s: PostHog picks the env variant or a lower one, never a higher one',
    (key, spec) => {
      const [off, shadow, top] = spec.variants as [string, string, string];
      const read = (envValue: string, variant?: string, active = true) => {
        loaded.poller = payload({ variant, active });
        return server.flagValue(key, 'family-plain', { ...PATH_ON, [spec.env]: envValue });
      };
      expect(read(top, top)).toBe(top);
      expect(read(top, shadow)).toBe(shadow);
      expect(read(top, off)).toBe(off);
      expect(read(shadow, top)).toBe(shadow);
      expect(read(shadow, off)).toBe(off);
      expect(read(off, top)).toBe(off);
      expect(read(shadow)).toBe(shadow);
      expect(read(top, undefined, false)).toBe(off);
    },
  );
});

describe('the sync, against a fake PostHog project', () => {
  type Remote = {
    id: number;
    key: string;
    name: string;
    active: boolean;
    filters: NonNullable<LoadedPoller['featureFlagsByKey']>[string]['filters'];
  };

  async function runSync(env: Record<string, string>, remotes: Remote[]) {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (url.includes('/groups_types/'))
        return json([{ group_type: 'family', group_type_index: 0 }]);
      if (init?.method === 'GET') return json({ results: remotes, next: null });
      const body = JSON.parse(String(init?.body)) as Remote;
      const at = remotes.findIndex((flag) => flag.key === body.key);
      if (at >= 0) remotes[at] = { ...(remotes[at] as Remote), ...body };
      else remotes.push({ ...body, id: remotes.length + 1 });
      return json(body);
    });
    const result = await syncFlags({
      env: { POSTHOG_PERSONAL_API_KEY: 'phx', POSTHOG_PROJECT_ID: '1', ...env },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    loaded.poller = {
      isLocalEvaluationReady: () => true,
      groupTypeMapping: { '0': 'family' },
      featureFlagsByKey: Object.fromEntries(remotes.map((flag) => [flag.key, flag])),
    };
    return result;
  }

  const read = (env: Record<string, string>) =>
    CATALOG.flatMap((spec) =>
      VIEWERS.map((viewer) => [spec.key, viewer, server.flagValue(spec.key, viewer, env)]),
    );

  it('gives 100% only to flags that are on, and no flag reads differently after a sync', async () => {
    const env = { F14_ENABLED: 'true', CLAIM_READER_MODE: 'shadow', PROACTIVE_CADENCE: 'live' };
    const before = read({ ...PATH_ON, ...env });
    const remotes: Remote[] = [];
    await runSync(env, remotes);
    expect(read({ ...PATH_ON, ...env })).toEqual(before);

    const written = new Set(remotes.map((flag) => flag.key));
    const on = CATALOG.filter(
      (spec) =>
        !spec.envOnly &&
        (spec.env in env || (spec.type === 'boolean' && spec.default === true && !spec.envAlso)),
    );
    expect([...written].sort()).toEqual(on.map((spec) => spec.posthogKey).sort());
    expect(written).toContain('f14');
    expect(written).not.toContain('email-alert');
    expect(before).toContainEqual(['f14', undefined, 'true']);
    expect(before).toContainEqual(['claim-reader-mode', LISTED, 'shadow']);
    const claim = remotes.find((flag) => flag.key === 'claim-reader-mode');
    expect(claim?.filters?.groups?.[0]?.variant).toBe('shadow');
    expect(claim?.filters?.multivariate?.variants).toEqual([
      { key: 'off', name: 'off', rollout_percentage: 0 },
      { key: 'shadow', name: 'shadow', rollout_percentage: 100 },
      { key: 'enforce', name: 'enforce', rollout_percentage: 0 },
    ]);
  });

  it('leaves a flag that is off alone, even one already at 100% in PostHog', async () => {
    const filters = { groups: [{ properties: [], rollout_percentage: 100 }] };
    const stale = { id: 1, key: 'email-alert', name: 'old name', active: true, filters };
    const remotes: Remote[] = [stale];
    const result = await runSync({}, remotes);
    expect(remotes[0]).toEqual(stale);
    expect(result.flags.find((row) => row.key === 'email-alert')?.action).toBe('left-off');
    expect(server.isEnabled('email-alert', 'family-plain', PATH_ON)).toBe(false);
  });
});
