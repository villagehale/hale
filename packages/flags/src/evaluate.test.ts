import { afterEach, describe, expect, it } from 'vitest';
import {
  FLAGS,
  FLAG_BY_KEY,
  PAYMENT_ENV_ONLY,
  armAllowlistForEval,
  armExactForEval,
  parseEnvBoolean,
  paymentEnvEnabled,
} from './catalog.js';
import {
  flagValue,
  isEnabled,
  isEnabledOnList,
  isFlagKilled,
  setFlagEvaluatorForTests,
} from './evaluate.js';
import { hashFamilyIdForEvents, hashFamilyIdForFlags } from './hash.js';
import { evaluateLoadedFlag, featureFlagHash } from './local.js';

afterEach(() => {
  setFlagEvaluatorForTests(null);
});

const ON = { POSTHOG_FLAGS_ENABLED: 'true', POSTHOG_ID_SALT: 'test-salt' };

describe('POSTHOG_FLAGS_ENABLED off (default)', () => {
  it('matches exact-true: trailing newline stays off', () => {
    expect(isEnabled('f14', undefined, {})).toBe(false);
    expect(isEnabled('f14', undefined, { F14_ENABLED: 'true' })).toBe(true);
    expect(isEnabled('f14', undefined, { F14_ENABLED: 'true\n' })).toBe(false);
    expect(isEnabled('f14', undefined, { F14_ENABLED: 'TRUE' })).toBe(false);
  });

  it('matches trimmed-on for authorized signup', () => {
    expect(isEnabled('authorized-signup', undefined, {})).toBe(false);
    expect(isEnabled('authorized-signup', undefined, { AUTHORIZED_SIGNUP_ENABLED: 'on' })).toBe(
      true,
    );
    expect(isEnabled('authorized-signup', undefined, { AUTHORIZED_SIGNUP_ENABLED: ' on ' })).toBe(
      true,
    );
    expect(isEnabled('authorized-signup', undefined, { AUTHORIZED_SIGNUP_ENABLED: 'true' })).toBe(
      false,
    );
  });

  it('matches general-answer default ON; only exact false kills', () => {
    expect(isEnabled('general-answer-search', undefined, {})).toBe(true);
    expect(
      isEnabled('general-answer-search', undefined, { GENERAL_ANSWER_SEARCH_ENABLED: 'false' }),
    ).toBe(false);
    expect(
      isEnabled('general-answer-search', undefined, { GENERAL_ANSWER_SEARCH_ENABLED: 'false\n' }),
    ).toBe(true);
  });

  it('arms F14 from the family allowlist while the global flag is off', () => {
    const env = { F14_FAMILY_ALLOWLIST: 'fam-a, fam-b' };
    expect(isEnabled('f14', 'fam-a', env)).toBe(true);
    expect(isEnabled('f14', 'fam-z', env)).toBe(false);
    expect(isEnabled('f14', undefined, env)).toBe(false);
  });

  it.each([
    ['deep-followup-now', 'DEEP_FOLLOWUP_NOW_ENABLED', 'DEEP_FOLLOWUP_NOW_FAMILY_ALLOWLIST'],
    ['inbound-burst', 'INBOUND_BURST_ENABLED', 'INBOUND_BURST_FAMILY_ALLOWLIST'],
    ['next-day-checkback', 'NEXT_DAY_CHECKBACK_ENABLED', 'NEXT_DAY_CHECKBACK_FAMILY_ALLOWLIST'],
    ['coach-bubbles', 'COACH_BUBBLES_ENABLED', 'COACH_BUBBLES_FAMILY_ALLOWLIST'],
  ])(
    '%s is a kill switch: unset is ON, false is OFF, no allowlist relights it',
    (key, env, allowlist) => {
      expect(isEnabled(key, 'fam-a', {})).toBe(true);
      expect(isEnabled(key, undefined, {})).toBe(true);
      expect(isEnabled(key, 'fam-a', { [env]: 'false' })).toBe(false);
      expect(isEnabled(key, 'fam-a', { [env]: ' false\n' })).toBe(false);
      expect(isEnabled(key, 'fam-a', { [env]: 'false', [allowlist]: 'fam-a' })).toBe(false);
      expect(isEnabled(key, 'fam-a', { ...ON, [env]: 'false' })).toBe(false);
    },
  );

  it('runs inbound-midturn by default for every family; only "false" turns it off', () => {
    expect(isEnabled('inbound-midturn', 'fam-a', {})).toBe(true);
    expect(isEnabled('inbound-midturn', undefined, {})).toBe(true);
    expect(isEnabled('inbound-midturn', 'fam-a', { INBOUND_MIDTURN_ENABLED: 'false' })).toBe(false);
    expect(isEnabled('inbound-midturn', 'fam-a', { INBOUND_MIDTURN_ENABLED: 'false\n' })).toBe(
      false,
    );
    expect(isEnabled('inbound-midturn', 'fam-b', { INBOUND_BURST_ENABLED: 'false' })).toBe(true);
  });

  it('does not call the PostHog evaluator', () => {
    let called = 0;
    setFlagEvaluatorForTests(() => {
      called += 1;
      return true;
    });
    expect(isEnabled('f14', 'fam-a', { F14_ENABLED: 'false' })).toBe(false);
    expect(called).toBe(0);
  });
});

describe('kill switch (PostHog path on)', () => {
  it('env false wins over a PostHog true', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('f14', 'fam-a', { ...ON, F14_ENABLED: 'false' })).toBe(false);
    expect(isFlagKilled('f14', { ...ON, F14_ENABLED: 'false' })).toBe(true);
  });

  it('env off wins over a PostHog true', () => {
    setFlagEvaluatorForTests(() => true);
    expect(
      isEnabled('authorized-signup', 'fam-a', { ...ON, AUTHORIZED_SIGNUP_ENABLED: 'off' }),
    ).toBe(false);
  });

  it('VOICE_DISABLED=true kills voice even when PostHog says on', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('voice', 'fam-a', { ...ON, VOICE_DISABLED: 'true' })).toBe(false);
  });

  it('does not treat unset as a kill', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('voice', 'fam-a', { ...ON })).toBe(true);
    expect(isEnabled('f14', 'fam-a', { ...ON })).toBe(false);
    expect(isFlagKilled('f14', { ...ON })).toBe(false);
  });

  it('does not apply while POSTHOG_FLAGS_ENABLED is off', () => {
    expect(isFlagKilled('f14', { F14_ENABLED: 'false' })).toBe(false);
  });
});

describe('fallback (PostHog path on)', () => {
  it('falls back to the env value when PostHog is unset', () => {
    setFlagEvaluatorForTests(() => undefined);
    expect(isEnabled('f14', 'fam-a', { ...ON, F14_ENABLED: 'true' })).toBe(true);
    expect(isEnabled('f14', 'fam-a', { ...ON })).toBe(false);
  });

  it('falls back to the env value when PostHog throws', () => {
    setFlagEvaluatorForTests(() => {
      throw new Error('poller down');
    });
    expect(
      isEnabled('browser-use-signup', 'fam-a', { ...ON, BROWSER_USE_SIGNUP_ENABLED: 'true' }),
    ).toBe(true);
    expect(isEnabled('browser-use-signup', 'fam-a', { ...ON })).toBe(false);
  });

  it('falls back to the code default when env is unset', () => {
    setFlagEvaluatorForTests(() => undefined);
    expect(isEnabled('f14', undefined, { ...ON })).toBe(false);
    expect(isEnabled('general-answer-search', undefined, { ...ON })).toBe(true);
    expect(isEnabled('voice', undefined, { ...ON })).toBe(true);
  });

  it('falls back to the family allowlist when PostHog misses', () => {
    setFlagEvaluatorForTests(() => undefined);
    expect(isEnabled('f14', 'fam-a', { ...ON, F14_FAMILY_ALLOWLIST: 'fam-a' })).toBe(true);
  });

  it('arms one family for an eval and turns the global env off', () => {
    const env = {
      KAT_REPLY_ENABLED: 'true',
      KAT_REPLY_FAMILY_ALLOWLIST: 'someone-else',
    };
    armAllowlistForEval('kat-reply', 'kat-reply-family', env);
    expect(env.KAT_REPLY_ENABLED).toBe('');
    expect(isEnabled('kat-reply', 'kat-reply-family', env)).toBe(true);
    expect(isEnabled('kat-reply', 'fixture-family', env)).toBe(false);
    expect(isEnabled('kat-reply', 'someone-else', env)).toBe(false);
  });

  it('arms an exact-true flag for an eval', () => {
    const env: Record<string, string | undefined> = {};
    armExactForEval('intake-kat-walk', env);
    expect(env.INTAKE_KAT_WALK_ENABLED).toBe('true');
    expect(isEnabled('intake-kat-walk', undefined, env)).toBe(true);
    expect(() => armExactForEval('claim-reader-mode', env)).toThrow(/exact-true/);
  });
});

describe('PostHog evaluation', () => {
  it('uses the HMAC family id and a family group', () => {
    const seen: Array<{ key: string; distinctId: string; groups?: Record<string, string> }> = [];
    setFlagEvaluatorForTests((args) => {
      seen.push(args);
      return true;
    });
    expect(isEnabled('linq-stickers', 'fam-1', { ...ON, LINQ_STICKERS_ENABLED: 'true' })).toBe(
      true,
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.key).toBe('linq-stickers');
    expect(seen[0]?.distinctId).toBe(hashFamilyIdForFlags('fam-1', 'test-salt'));
    expect(seen[0]?.groups).toEqual({ family: hashFamilyIdForFlags('fam-1', 'test-salt') });
  });

  it('skips PostHog when the salt is missing and a family id was given', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('f14', 'fam-a', { POSTHOG_FLAGS_ENABLED: 'true', F14_ENABLED: 'true' })).toBe(
      true,
    );
  });

  it('events and flags share one id when the salt is set; unsalted events stay 16-char', () => {
    const flags = hashFamilyIdForFlags('fam-1', 'test-salt');
    expect(flags).toHaveLength(64);
    expect(hashFamilyIdForEvents('fam-1', 'test-salt')).toBe(flags);
    const unsalted = hashFamilyIdForEvents('fam-1', '');
    expect(unsalted).toHaveLength(16);
    expect(unsalted).not.toBe(flags.slice(0, 16));
  });
});

describe('multivariate claim-reader-mode', () => {
  it('env path: enforce by default; off, trimmed, is the kill; arming values are exact', () => {
    expect(flagValue('claim-reader-mode', undefined, {})).toBe('enforce');
    expect(flagValue('claim-reader-mode', undefined, { CLAIM_READER_MODE: 'shadow' })).toBe(
      'shadow',
    );
    expect(flagValue('claim-reader-mode', undefined, { CLAIM_READER_MODE: 'off' })).toBe('off');
    expect(flagValue('claim-reader-mode', undefined, { CLAIM_READER_MODE: 'off\n' })).toBe('off');
    // The launch kill switch is `=false`, as on every boolean; it kills here too.
    expect(flagValue('claim-reader-mode', undefined, { CLAIM_READER_MODE: 'false' })).toBe('off');
    expect(flagValue('claim-reader-mode', undefined, { CLAIM_READER_MODE: 'false\n' })).toBe('off');
    expect(flagValue('claim-reader-mode', undefined, { CLAIM_READER_MODE: 'shadow\n' })).toBe(
      'enforce',
    );
    expect(isEnabled('claim-reader-mode', undefined, {})).toBe(true);
    expect(isEnabled('claim-reader-mode', undefined, { CLAIM_READER_MODE: 'shadow' })).toBe(true);
    expect(isEnabled('claim-reader-mode', undefined, { CLAIM_READER_MODE: 'off\n' })).toBe(false);
  });

  it('kill switch forces off even when PostHog returns enforce', () => {
    setFlagEvaluatorForTests(() => 'enforce');
    expect(flagValue('claim-reader-mode', 'fam-a', { ...ON, CLAIM_READER_MODE: 'off' })).toBe(
      'off',
    );
    expect(isEnabled('claim-reader-mode', 'fam-a', { ...ON, CLAIM_READER_MODE: 'off' })).toBe(
      false,
    );
  });

  it('a PostHog flag switched off is the off variant, not the default', () => {
    setFlagEvaluatorForTests(() => false);
    expect(flagValue('claim-reader-mode', 'fam-a', { ...ON })).toBe('off');
    expect(isEnabled('claim-reader-mode', 'fam-a', { ...ON })).toBe(false);
  });

  it('a lower PostHog variant wins over an env that names a higher one, and not over unset', () => {
    setFlagEvaluatorForTests(() => 'shadow');
    expect(flagValue('claim-reader-mode', 'fam-a', { ...ON, CLAIM_READER_MODE: 'enforce' })).toBe(
      'shadow',
    );
    expect(flagValue('claim-reader-mode', 'fam-a', { ...ON })).toBe('enforce');
  });

  it('a default-off multivariate keeps its exact parse', () => {
    expect(flagValue('proactive-cadence', undefined, {})).toBe('off');
    expect(flagValue('proactive-cadence', undefined, { PROACTIVE_CADENCE: 'live\n' })).toBe('off');
    expect(isEnabled('proactive-cadence', undefined, { PROACTIVE_CADENCE: 'live' })).toBe(true);
  });
});

describe('sync local evaluation', () => {
  const hundred: Parameters<typeof evaluateLoadedFlag>[0] = {
    isLocalEvaluationReady: () => true,
    featureFlagsByKey: {
      f14: {
        key: 'f14',
        active: true,
        filters: { groups: [{ properties: [], rollout_percentage: 100 }] },
      },
      'claim-reader-mode': {
        key: 'claim-reader-mode',
        active: true,
        filters: {
          multivariate: {
            variants: [
              { key: 'off', rollout_percentage: 0 },
              { key: 'shadow', rollout_percentage: 0 },
              { key: 'enforce', rollout_percentage: 100 },
            ],
          },
          groups: [{ properties: [], rollout_percentage: 100, variant: 'enforce' }],
        },
      },
    },
  };

  it('returns true for a loaded 100% boolean without awaiting', () => {
    expect(evaluateLoadedFlag(hundred, 'f14', 'fam-hash')).toBe(true);
  });

  it('returns the condition variant for a 100% multivariate', () => {
    expect(evaluateLoadedFlag(hundred, 'claim-reader-mode', 'fam-hash')).toBe('enforce');
  });

  it('falls through when the poller has not loaded', () => {
    expect(
      evaluateLoadedFlag(
        { isLocalEvaluationReady: () => false, featureFlagsByKey: {} },
        'f14',
        'x',
      ),
    ).toBeUndefined();
  });

  it('falls through when the flag is missing (env fallback)', () => {
    expect(evaluateLoadedFlag(hundred, 'linq-stickers', 'x')).toBeUndefined();
  });

  it('does not treat a Promise as on — evaluation is a boolean or string', () => {
    const value = evaluateLoadedFlag(hundred, 'f14', 'x');
    expect(typeof value === 'boolean' || typeof value === 'string' || value === undefined).toBe(
      true,
    );
    expect(value).not.toBeInstanceOf(Promise);
  });

  it('hashes with PostHog sha1 so a 0% rollout is off', () => {
    expect(featureFlagHash('f14', 'fam-hash')).toBeGreaterThan(0);
    expect(
      evaluateLoadedFlag(
        {
          isLocalEvaluationReady: () => true,
          featureFlagsByKey: {
            f14: {
              key: 'f14',
              active: true,
              filters: { groups: [{ properties: [], rollout_percentage: 0 }] },
            },
          },
        },
        'f14',
        'fam-hash',
      ),
    ).toBe(false);
  });

  it('a per-family flag cannot answer a read with no family, unless it is 0% for everyone', () => {
    const read = (rollout_percentage: number) =>
      evaluateLoadedFlag(
        {
          groupTypeMapping: { '0': 'family' },
          featureFlagsByKey: {
            f14: {
              key: 'f14',
              active: true,
              filters: {
                aggregation_group_type_index: 0,
                groups: [{ properties: [], rollout_percentage }],
              },
            },
          },
        },
        'f14',
        'hale-process',
      );
    expect(read(100)).toBeUndefined();
    expect(read(0)).toBe(false);
  });
});

describe('an env-only flag, read before any family is known', () => {
  it('is on for the exact value when PostHog answers no for a missing family', () => {
    setFlagEvaluatorForTests(() => false);
    expect(
      isEnabled('ingest-body-max', undefined, { ...ON, INGEST_BODY_MAX_ENABLED: 'true' }),
    ).toBe(true);
    // Positive control: a flag PostHog decides takes that same answer over its env value.
    expect(isEnabled('f14', undefined, { ...ON, F14_ENABLED: 'true' })).toBe(false);
  });

  it('stays off without the exact value when PostHog answers yes at 100%', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('ingest-body-max', undefined, ON)).toBe(false);
    expect(
      isEnabled('ingest-body-max', undefined, { ...ON, INGEST_BODY_MAX_ENABLED: 'true\n' }),
    ).toBe(false);
    // Positive control: the evaluator is live, and the exact value is what lights the flag.
    expect(
      isEnabled('ingest-body-max', undefined, { ...ON, INGEST_BODY_MAX_ENABLED: 'true' }),
    ).toBe(true);
  });

  it('never lights the in-thread onboarding from a PostHog 100% rollout', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('thread-onboarding-v2', undefined, ON)).toBe(false);
    expect(
      isEnabled('thread-onboarding-v2', undefined, {
        ...ON,
        THREAD_ONBOARDING_V2_ENABLED: 'true\n',
      }),
    ).toBe(false);
    expect(
      isEnabled('thread-onboarding-v2', undefined, { ...ON, THREAD_ONBOARDING_V2_ENABLED: 'true' }),
    ).toBe(true);
  });

  it('VIL-719: PostHog at 100% can never light the ask policy, and a sync never creates it', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('ask-policy-tiers', 'family-1', ON)).toBe(false);
    expect(
      isEnabled('ask-policy-tiers', 'family-1', { ...ON, ASK_POLICY_TIERS_ENABLED: 'true\n' }),
    ).toBe(false);
    expect(
      isEnabled('ask-policy-tiers', 'family-1', { ...ON, ASK_POLICY_TIERS_ENABLED: 'true' }),
    ).toBe(true);
    expect(FLAG_BY_KEY['ask-policy-tiers'].envOnly).toBe(true);
  });

  it('VIL-728: PostHog cannot light or darken the group loop guard', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('group-loop-guard', undefined, ON)).toBe(false);
    expect(
      isEnabled('group-loop-guard', undefined, { ...ON, GROUP_LOOP_GUARD_ENABLED: 'true\n' }),
    ).toBe(false);
    setFlagEvaluatorForTests(() => false);
    expect(
      isEnabled('group-loop-guard', undefined, { ...ON, GROUP_LOOP_GUARD_ENABLED: 'true' }),
    ).toBe(true);
    expect(FLAG_BY_KEY['group-loop-guard'].envOnly).toBe(true);
  });

  it('VIL-845: PostHog cannot light or darken the provider email', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('signup-provider-email', undefined, ON)).toBe(false);
    expect(
      isEnabled('signup-provider-email', undefined, {
        ...ON,
        SIGNUP_PROVIDER_EMAIL_ENABLED: 'true\n',
      }),
    ).toBe(false);
    setFlagEvaluatorForTests(() => false);
    expect(
      isEnabled('signup-provider-email', undefined, {
        ...ON,
        SIGNUP_PROVIDER_EMAIL_ENABLED: 'true',
      }),
    ).toBe(true);
    expect(FLAG_BY_KEY['signup-provider-email'].envOnly).toBe(true);
  });

  it('VIL-877: PostHog cannot light or darken signup path scope', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('signup-path-scope', undefined, ON)).toBe(false);
    expect(
      isEnabled('signup-path-scope', undefined, {
        ...ON,
        SIGNUP_PATH_SCOPE_ENABLED: 'true\n',
      }),
    ).toBe(false);
    setFlagEvaluatorForTests(() => false);
    expect(
      isEnabled('signup-path-scope', undefined, {
        ...ON,
        SIGNUP_PATH_SCOPE_ENABLED: 'true',
      }),
    ).toBe(true);
    expect(FLAG_BY_KEY['signup-path-scope'].envOnly).toBe(true);
  });

  it('VIL-873: PostHog cannot light or darken verified signup confirmation', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('signup-verified-confirmation', undefined, ON)).toBe(false);
    expect(
      isEnabled('signup-verified-confirmation', undefined, {
        ...ON,
        SIGNUP_VERIFIED_CONFIRMATION_ENABLED: 'true\n',
      }),
    ).toBe(false);
    setFlagEvaluatorForTests(() => false);
    expect(
      isEnabled('signup-verified-confirmation', undefined, {
        ...ON,
        SIGNUP_VERIFIED_CONFIRMATION_ENABLED: 'true',
      }),
    ).toBe(true);
    expect(FLAG_BY_KEY['signup-verified-confirmation'].envOnly).toBe(true);
  });

  it('VIL-925: PostHog cannot light or darken auto-registration', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('auto-registration', undefined, ON)).toBe(false);
    expect(
      isEnabled('auto-registration', undefined, {
        ...ON,
        AUTO_REGISTRATION_ENABLED: 'true\n',
      }),
    ).toBe(false);
    setFlagEvaluatorForTests(() => false);
    expect(
      isEnabled('auto-registration', undefined, {
        ...ON,
        AUTO_REGISTRATION_ENABLED: 'true',
      }),
    ).toBe(true);
    expect(FLAG_BY_KEY['auto-registration'].envOnly).toBe(true);
  });

  it('VIL-871: PostHog cannot light or darken the signup run record', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('signup-run-record', undefined, ON)).toBe(false);
    expect(
      isEnabled('signup-run-record', undefined, { ...ON, SIGNUP_RUN_RECORD_ENABLED: 'true\n' }),
    ).toBe(false);
    setFlagEvaluatorForTests(() => false);
    expect(
      isEnabled('signup-run-record', undefined, { ...ON, SIGNUP_RUN_RECORD_ENABLED: 'true' }),
    ).toBe(true);
  });

  it('staff approval: PostHog cannot light or darken the pending-approval wait', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('signup-pending-approval', undefined, ON)).toBe(false);
    expect(
      isEnabled('signup-pending-approval', undefined, {
        ...ON,
        SIGNUP_PENDING_APPROVAL_ENABLED: 'true\n',
      }),
    ).toBe(false);
    setFlagEvaluatorForTests(() => false);
    expect(
      isEnabled('signup-pending-approval', undefined, {
        ...ON,
        SIGNUP_PENDING_APPROVAL_ENABLED: 'true',
      }),
    ).toBe(true);
    expect(FLAG_BY_KEY['signup-pending-approval'].envOnly).toBe(true);
  });

  it('pending-turn recovery: PostHog cannot light or darken the login-save and coach fallthrough', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('signup-pending-turn-recovery', undefined, ON)).toBe(false);
    expect(
      isEnabled('signup-pending-turn-recovery', undefined, {
        ...ON,
        SIGNUP_PENDING_TURN_RECOVERY_ENABLED: 'true\n',
      }),
    ).toBe(false);
    setFlagEvaluatorForTests(() => false);
    expect(
      isEnabled('signup-pending-turn-recovery', undefined, {
        ...ON,
        SIGNUP_PENDING_TURN_RECOVERY_ENABLED: 'true',
      }),
    ).toBe(true);
    expect(FLAG_BY_KEY['signup-pending-turn-recovery'].envOnly).toBe(true);
  });

  it('plan notice per attempt: PostHog cannot light or darken the retry notice slot', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('signup-plan-notice-per-attempt', undefined, ON)).toBe(false);
    expect(
      isEnabled('signup-plan-notice-per-attempt', undefined, {
        ...ON,
        SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED: 'true\n',
      }),
    ).toBe(false);
    setFlagEvaluatorForTests(() => false);
    expect(
      isEnabled('signup-plan-notice-per-attempt', undefined, {
        ...ON,
        SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED: 'true',
      }),
    ).toBe(true);
    expect(FLAG_BY_KEY['signup-plan-notice-per-attempt'].envOnly).toBe(true);
  });

  it('URL own bubble: PostHog cannot light or darken the split', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('url-own-bubble', undefined, ON)).toBe(false);
    expect(
      isEnabled('url-own-bubble', undefined, { ...ON, URL_OWN_BUBBLE_ENABLED: 'true\n' }),
    ).toBe(false);
    setFlagEvaluatorForTests(() => false);
    expect(isEnabled('url-own-bubble', undefined, { ...ON, URL_OWN_BUBBLE_ENABLED: 'true' })).toBe(
      true,
    );
    expect(FLAG_BY_KEY['url-own-bubble'].envOnly).toBe(true);
  });
});

describe('VIL-871 · a signup family list narrows its flag and never lights it', () => {
  const LISTED = 'fam-a';

  it.each([
    ['authorized-signup', 'AUTHORIZED_SIGNUP_ENABLED', 'on', 'AUTHORIZED_SIGNUP_FAMILIES'],
    [
      'registration-plan-run',
      'REGISTRATION_PLAN_RUN_ENABLED',
      'true',
      'REGISTRATION_PLAN_RUN_FAMILIES',
    ],
  ])('%s', (key, env, on, list) => {
    const lit = { [env]: on, [list]: `${LISTED}, fam-b` };
    expect(isEnabledOnList(key, LISTED, lit)).toBe(true);
    expect(isEnabledOnList(key, 'fam-z', lit)).toBe(false);
    expect(isEnabled(key, 'fam-z', lit)).toBe(false);
    expect(isEnabledOnList(key, LISTED, { [list]: LISTED })).toBe(false);
    for (const empty of ['', ' , ']) {
      expect(isEnabledOnList(key, 'fam-z', { [env]: on, [list]: empty })).toBe(true);
    }
    // PostHog answers for the whole process; the list still takes families away from a yes.
    const asked: string[] = [];
    setFlagEvaluatorForTests(({ distinctId }) => {
      asked.push(distinctId);
      return true;
    });
    expect(isEnabledOnList(key, LISTED, { ...ON, ...lit })).toBe(true);
    expect(isEnabledOnList(key, 'fam-z', { ...ON, ...lit })).toBe(false);
    expect(asked).toEqual(['hale-process', 'hale-process']);
    setFlagEvaluatorForTests(() => false);
    expect(isEnabledOnList(key, LISTED, { ...ON, ...lit })).toBe(false);
  });

  it('the payment list narrows the env-only payment flag and never lights it', () => {
    const env = 'BROWSER_USE_SIGNUP_PAYMENT_ENABLED';
    const lit = { [env]: 'true', BROWSER_USE_SIGNUP_PAYMENT_FAMILIES: LISTED };
    expect(paymentEnvEnabled(env, LISTED, lit)).toBe(true);
    expect(paymentEnvEnabled(env, 'fam-z', lit)).toBe(false);
    expect(paymentEnvEnabled(env, LISTED, { BROWSER_USE_SIGNUP_PAYMENT_FAMILIES: LISTED })).toBe(
      false,
    );
    expect(paymentEnvEnabled(env, 'fam-z', { [env]: 'true' })).toBe(true);
    expect(paymentEnvEnabled(env, LISTED, { ...lit, [env]: 'true\n' })).toBe(false);
  });
});

describe('catalog', () => {
  it('has unique keys and env names', () => {
    const keys = FLAGS.map((flag) => flag.key);
    const envs = FLAGS.map((flag) => flag.env);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(envs).size).toBe(envs.length);
  });

  it('does not put payment flags on the PostHog catalog', () => {
    const envs = new Set(FLAGS.map((flag) => flag.env));
    for (const row of PAYMENT_ENV_ONLY) {
      expect(envs.has(row.env)).toBe(false);
      expect(row.posthogKey).toBeNull();
    }
  });

  it('PostHog can never light the registration pre-flight or free checkout', async () => {
    setFlagEvaluatorForTests(() => true);
    const family = 'family-fixture';
    expect(isEnabled('registration-preflight', family, ON)).toBe(false);
    expect(
      isEnabled('registration-preflight', family, {
        ...ON,
        REGISTRATION_PREFLIGHT_ENABLED: 'true',
      }),
    ).toBe(true);
    expect(FLAG_BY_KEY['registration-preflight'].parser).toBe('exact-true');
    expect(FLAGS.some((flag) => flag.env === 'REGISTRATION_FREE_CHECKOUT_ENABLED')).toBe(false);
    expect(PAYMENT_ENV_ONLY.map((row) => row.env)).toContain('REGISTRATION_FREE_CHECKOUT_ENABLED');
  });

  it('PostHog cannot light the Gemini GCP signup worker', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('browser-use-signup-gemini-gcp', 'family-1', ON)).toBe(false);
    expect(
      isEnabled('browser-use-signup-gemini-gcp', 'family-1', {
        ...ON,
        BROWSER_USE_SIGNUP_GEMINI_GCP_ENABLED: 'true\n',
      }),
    ).toBe(false);
    setFlagEvaluatorForTests(() => false);
    expect(
      isEnabled('browser-use-signup-gemini-gcp', 'family-1', {
        ...ON,
        BROWSER_USE_SIGNUP_GEMINI_GCP_ENABLED: 'true',
      }),
    ).toBe(true);
    expect(FLAG_BY_KEY['browser-use-signup-gemini-gcp'].envOnly).toBe(true);
  });

  it('PostHog cannot light Browser Use session recording', () => {
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('browser-use-record', 'family-1', ON)).toBe(false);
    expect(
      isEnabled('browser-use-record', 'family-1', {
        ...ON,
        BROWSER_USE_RECORD_ENABLED: 'true\n',
      }),
    ).toBe(false);
    setFlagEvaluatorForTests(() => false);
    expect(
      isEnabled('browser-use-record', 'family-1', {
        ...ON,
        BROWSER_USE_RECORD_ENABLED: 'true',
      }),
    ).toBe(true);
    expect(FLAG_BY_KEY['browser-use-record'].envOnly).toBe(true);
    expect(FLAG_BY_KEY['browser-use-record'].parser).toBe('exact-true');
  });

  it('pins every parser against its documented on-value', () => {
    expect(parseEnvBoolean(FLAG_BY_KEY.f14, { F14_ENABLED: 'true' })).toBe(true);
    expect(
      parseEnvBoolean(FLAG_BY_KEY['authorized-signup'], { AUTHORIZED_SIGNUP_ENABLED: 'on' }),
    ).toBe(true);
    expect(parseEnvBoolean(FLAG_BY_KEY['linq-stickers'], { LINQ_STICKERS_ENABLED: 'true' })).toBe(
      true,
    );
    expect(parseEnvBoolean(FLAG_BY_KEY.voice, { VOICE_DISABLED: 'true' })).toBe(false);
    expect(parseEnvBoolean(FLAG_BY_KEY.voice, {})).toBe(true);
  });
});
