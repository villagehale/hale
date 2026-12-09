import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as browser from './browser.js';
import { FLAGS, type FlagSpec, getFlag } from './catalog.js';
import * as server from './evaluate.js';
import { hashFamilyIdForFlags } from './hash.js';
import { type LoadedPoller, type LocalFlag, evaluateLoadedFlag } from './local.js';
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

type Shape = { variant?: string; active?: boolean; perFamily?: boolean; rollout?: number };

function payload({
  variant,
  active = true,
  perFamily = false,
  rollout = 100,
}: Shape = {}): LoadedPoller & { featureFlagsByKey: Record<string, LocalFlag> } {
  const flag = (spec: FlagSpec) => {
    const own = spec.type === 'boolean' && VARIANTS.includes(variant ?? '') ? undefined : variant;
    return {
      key: spec.posthogKey,
      active,
      filters: {
        groups: [{ properties: [], rollout_percentage: rollout, variant: own }],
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
    expect(envOnly.map((spec) => spec.key)).toContain('max-entitlements');
    expect(envOnly.map((spec) => spec.key)).toContain('plan-v2');
    expect(envOnly.map((spec) => spec.key)).toContain('pricing-v2');
    expect(envOnly.map((spec) => spec.key)).toContain('text-start-door');
    expect(envOnly.map((spec) => spec.key)).toContain('plan-change-payer');
    for (const spec of envOnly) {
      loaded.poller = payload();
      expect(server.isEnabled(spec.key, LISTED, PATH_ON)).toBe(spec.default);
      loaded.poller = payload({ active: false });
      expect(server.isEnabled(spec.key, LISTED, { ...PATH_ON, ...onEnv(spec) })).toBe(true);
    }
  });

  it('an env-only multivariate ignores PostHog both ways', () => {
    const spec = getFlag('claim-reader-mode');
    const row = spec as { envOnly?: boolean };
    const was = row.envOnly;
    row.envOnly = true;
    try {
      const read = (envValue: string, variant: string) => {
        loaded.poller = payload({ variant });
        return server.flagValue(spec.key, LISTED, { ...PATH_ON, [spec.env]: envValue });
      };
      expect(read('enforce', 'off')).toBe('enforce');
      expect(read('off', 'enforce')).toBe('off');
    } finally {
      row.envOnly = was;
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

  it.each([
    { variant: 'off', split: false, rollout: 100, want: 'off' },
    { variant: 'shadow', split: false, rollout: 100, want: 'shadow' },
    { variant: 'off', split: true, rollout: 100, want: 'off' },
    { variant: 'off', split: false, rollout: 50, want: 'enforce' },
    { variant: 'off', split: false, rollout: 0, want: 'off' },
  ])(
    'a read with no family obeys a per-family variant only when every family gets it: %j',
    ({ variant, split, rollout, want }) => {
      const poller = payload({ variant, perFamily: true, rollout });
      const condition = poller.featureFlagsByKey['registration-date-check']?.filters?.groups?.[0];
      if (split && condition) condition.variant = undefined;
      loaded.poller = poller;
      const env = { ...PATH_ON, REGISTRATION_DATE_CHECK: 'enforce' };
      expect(server.flagValue('registration-date-check', undefined, env)).toBe(want);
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

  const ALL_ON: Record<string, string> = Object.assign(
    {},
    ...CATALOG.map((spec) =>
      spec.type === 'multivariate' ? { [spec.env]: spec.variants?.at(-1) } : onEnv(spec),
    ),
  );
  const MISSING = 'friend-voice-model-fields';
  const TURNED_DOWN: Shape[] = [
    { active: false },
    { rollout: 0 },
    { rollout: 50 },
    { variant: 'shadow' },
    { variant: 'off' },
  ].flatMap((shape) => [shape, { ...shape, perFamily: true }]);

  it.each(TURNED_DOWN)('raises no flag PostHog has turned down: %j', async (shape) => {
    for (const env of [{ FRIEND_VOICE_MODEL_FIELDS_ENABLED: 'true' }, ALL_ON]) {
      const poller = payload(shape);
      delete poller.featureFlagsByKey[MISSING];
      const remotes: Remote[] = Object.values(poller.featureFlagsByKey).map((flag, id) => ({
        ...flag,
        id,
        name: 'set by hand',
        filters: flag.filters,
      }));
      const kept = structuredClone(remotes);
      loaded.poller = poller;
      const before = read({ ...PATH_ON, ...env });
      const result = await runSync(env, remotes);
      expect(remotes.slice(0, kept.length)).toEqual(kept);
      expect(read({ ...PATH_ON, ...env })).toEqual(before);

      expect(remotes.slice(kept.length).map((flag) => flag.key)).toEqual([MISSING]);
      expect(remotes.at(-1)?.filters?.groups?.[0]?.rollout_percentage).toBe(100);
      expect(result.flags.filter((row) => row.action === 'create').map((row) => row.key)).toEqual([
        MISSING,
      ]);
      loaded.poller = undefined;
      if (shape.active === false || shape.rollout === 0) {
        expect(before).toContainEqual(['coach-bubbles', 'family-plain', 'false']);
        expect(server.flagValue('coach-bubbles', 'family-plain', { ...PATH_ON, ...env })).toBe(
          'true',
        );
      }
    }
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
