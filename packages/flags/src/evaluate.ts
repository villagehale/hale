import {
  type FlagKey,
  type FlagSpec,
  POSTHOG_FLAGS_ENABLED_ENV,
  allowlistAdmits,
  envEnabled,
  envVariant,
  getFlag,
  offVariantOf,
} from './catalog.js';
import { flagsPoller } from './client.js';
import { POSTHOG_ID_SALT_ENV, hashFamilyIdForFlags } from './hash.js';
import { evaluateLoadedFlag } from './local.js';

export type EnvBag = Record<string, string | undefined>;

export type FlagEvaluator = (args: {
  key: string;
  distinctId: string;
  groups?: Record<string, string>;
}) => boolean | string | undefined;

let injected: FlagEvaluator | null = null;

/** Test seam: a hung or missing PostHog must not be required to pin precedence. */
export function setFlagEvaluatorForTests(fn: FlagEvaluator | null): void {
  injected = fn;
}

export function posthogFlagsPathEnabled(env: EnvBag = process.env): boolean {
  return env[POSTHOG_FLAGS_ENABLED_ENV] === 'true';
}

/**
 * Explicit env kill. Only on the PostHog path — while POSTHOG_FLAGS_ENABLED is
 * off, parsers (and allowlists) stay exactly as they are today.
 *
 * `VOICE_DISABLED` is inverted: `true` is the kill. Every other flag treats a
 * trimmed `false` or `off` as the kill.
 */
export function isFlagKilled(flagKey: FlagKey | string, env: EnvBag = process.env): boolean {
  if (!posthogFlagsPathEnabled(env)) return false;
  const spec = getFlag(flagKey);
  const raw = env[spec.env];
  if (raw === undefined) return false;
  if (spec.parser === 'inverted-disabled') return raw === 'true';
  const trimmed = raw.trim();
  return trimmed === 'false' || trimmed === 'off';
}

function identity(
  familyId: string | undefined,
  env: EnvBag,
): { distinctId: string; groups?: Record<string, string> } | null {
  if (!familyId) return { distinctId: 'hale-process' };
  const salt = env[POSTHOG_ID_SALT_ENV];
  if (!salt) return null;
  const hashed = hashFamilyIdForFlags(familyId, salt);
  return { distinctId: hashed, groups: { family: hashed } };
}

function fromPosthog(
  spec: FlagSpec,
  familyId: string | undefined,
  env: EnvBag,
): boolean | string | undefined {
  if (injected) {
    const id = identity(familyId, env);
    if (!id) return undefined;
    try {
      return injected({ key: spec.posthogKey, distinctId: id.distinctId, groups: id.groups });
    } catch {
      return undefined;
    }
  }
  const poller = flagsPoller(env);
  if (!poller) return undefined;
  const id = identity(familyId, env);
  if (!id) return undefined;
  try {
    return evaluateLoadedFlag(poller, spec.posthogKey, id.distinctId, id.groups);
  } catch {
    return undefined;
  }
}

function asBoolean(spec: FlagSpec, value: boolean | string): boolean {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === 'false' || trimmed === 'off') return false;
    if (trimmed === 'true' || trimmed === 'on') return true;
    if (spec.variants?.includes(trimmed)) return trimmed !== spec.default;
    return false;
  }
  return value;
}

/**
 * Single chokepoint for launch flags.
 *
 * PostHog can only turn a flag down. It never lights one.
 *
 * 1. POSTHOG_FLAGS_ENABLED off (the default), or an env-only flag → today's env
 *    parser, including allowlists. PostHog is not touched.
 * 2. Env explicitly `false`/`off` (or `true` on VOICE_DISABLED) → OFF, even
 *    when PostHog would return true.
 * 3. Off by the env parser (or by the code default when the env is unset) → OFF.
 *    PostHog is not asked.
 * 4. On, and the local PostHog poller says off for this family (HMAC distinct_id +
 *    `family` group) → OFF. A yes, a miss, a timeout or an error leaves it ON.
 */
export function isEnabled(
  flagKey: FlagKey | string,
  familyId?: string,
  env: EnvBag = process.env,
): boolean {
  const spec = getFlag(flagKey);
  const on = envEnabled(spec, familyId, env);
  if (spec.envOnly || !posthogFlagsPathEnabled(env)) return on;
  if (!on || isFlagKilled(flagKey, env)) return false;
  if (spec.type === 'multivariate') return flagValue(flagKey, familyId, env) !== offVariantOf(spec);
  const evaluated = fromPosthog(spec, familyId, env);
  return evaluated === undefined || asBoolean(spec, evaluated);
}

/**
 * {@link isEnabled} as the whole process reads it, then this family on the flag's `narrow` list.
 * PostHog is asked with no family, as it is with no list, so a list only takes families away.
 */
export function isEnabledOnList(
  flagKey: FlagKey | string,
  familyId: string | undefined,
  env: EnvBag = process.env,
): boolean {
  return isEnabled(flagKey, undefined, env) && allowlistAdmits(getFlag(flagKey), familyId, env);
}

/**
 * Multivariate (and boolean-as-string) reader. Kill and fallback match
 * {@link isEnabled}. `variants` runs from off to fully on. PostHog may switch the flag
 * off, and may pick a lower variant than the one the env names. With the env unset the
 * code default stands. Unknown variants fall through to the env / default.
 */
export function flagValue(
  flagKey: FlagKey | string,
  familyId?: string,
  env: EnvBag = process.env,
): string {
  const spec = getFlag(flagKey);
  if (spec.type !== 'multivariate' || !spec.variants) {
    return isEnabled(flagKey, familyId, env) ? 'true' : 'false';
  }
  const own = envVariant(spec, env);
  if (spec.envOnly || !posthogFlagsPathEnabled(env)) return own;
  if (isFlagKilled(flagKey, env)) return offVariantOf(spec);
  const evaluated = fromPosthog(spec, familyId, env);
  if (evaluated === false) return offVariantOf(spec);
  if (typeof evaluated !== 'string' || env[spec.env] !== own) return own;
  const picked = spec.variants.indexOf(evaluated);
  return picked >= 0 && picked < spec.variants.indexOf(own) ? evaluated : own;
}
