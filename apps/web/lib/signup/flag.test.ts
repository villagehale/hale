import { setFlagEvaluatorForTests } from '@hale/flags';
import { afterEach, describe, expect, it } from 'vitest';
import {
  authorizedSignupEnabled,
  signupProviderEmailEnabled,
  signupRunRecordEnabled,
  signupVerifiedConfirmationEnabled,
} from './flag';
import { registrationPlanRunEnabled, registrationPlanRunFamilies } from './plan/flag';

const LISTED = 'aaaaaaaa-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

afterEach(() => {
  setFlagEvaluatorForTests(null);
});

describe('authorizedSignupEnabled', () => {
  it('is on only for the exact string on', () => {
    expect(authorizedSignupEnabled(LISTED, { AUTHORIZED_SIGNUP_ENABLED: 'on' })).toBe(true);
    expect(authorizedSignupEnabled(LISTED, { AUTHORIZED_SIGNUP_ENABLED: 'on\n' })).toBe(true);
  });

  it('stays off for every other value, including unset', () => {
    expect(authorizedSignupEnabled(LISTED, {})).toBe(false);
    expect(authorizedSignupEnabled(LISTED, { AUTHORIZED_SIGNUP_ENABLED: '' })).toBe(false);
    expect(authorizedSignupEnabled(LISTED, { AUTHORIZED_SIGNUP_ENABLED: 'true' })).toBe(false);
    expect(authorizedSignupEnabled(LISTED, { AUTHORIZED_SIGNUP_ENABLED: 'ON' })).toBe(false);
    expect(authorizedSignupEnabled(LISTED, { AUTHORIZED_SIGNUP_ENABLED: '1' })).toBe(false);
    expect(authorizedSignupEnabled(LISTED, { AUTHORIZED_SIGNUP_ENABLED: 'off' })).toBe(false);
  });
});

// VIL-871. Each lane's own list, read the way REGISTRATION_PREFLIGHT_FAMILIES is.
describe.each([
  ['authorized signup', 'AUTHORIZED_SIGNUP_ENABLED', 'on', 'AUTHORIZED_SIGNUP_FAMILIES'],
  ['the plan lane', 'REGISTRATION_PLAN_RUN_ENABLED', 'true', 'REGISTRATION_PLAN_RUN_FAMILIES'],
] as const)('%s: its family list', (_lane, flag, on, list) => {
  const read = (familyId: string | undefined, env: Record<string, string>) =>
    flag === 'AUTHORIZED_SIGNUP_ENABLED'
      ? authorizedSignupEnabled(familyId ?? '', env)
      : registrationPlanRunEnabled(familyId, env);

  it('set, keeps the lane to the families on it while the flag is on', () => {
    const env = { [flag]: on, [list]: `${LISTED}, 33333333-3333-4333-8333-333333333333` };
    expect(read(LISTED, env)).toBe(true);
    expect(read(OTHER, env)).toBe(false);
  });

  it('never turns the lane on while the flag is off', () => {
    expect(read(LISTED, { [list]: LISTED })).toBe(false);
    expect(read(LISTED, { [flag]: 'off', [list]: LISTED })).toBe(false);
  });

  it.each(['', ' ', ',', ' , ,'])('empty (%j) is not set: every family as today', (value) => {
    expect(read(OTHER, { [flag]: on, [list]: value })).toBe(true);
    expect(read(OTHER, { [list]: value })).toBe(false);
  });

  it('malformed is set and names nobody: every family off, never everyone on', () => {
    for (const value of [`${LISTED} ${OTHER}`, LISTED.toUpperCase(), `${LISTED};${OTHER}`]) {
      expect(read(LISTED, { [flag]: on, [list]: value })).toBe(false);
      expect(read(OTHER, { [flag]: on, [list]: value })).toBe(false);
    }
  });

  it('asks PostHog with no family, as with no list, so the list only takes families away', () => {
    const asked: string[] = [];
    setFlagEvaluatorForTests(({ distinctId }) => {
      asked.push(distinctId);
      return true;
    });
    const env = {
      [flag]: on,
      [list]: LISTED,
      POSTHOG_FLAGS_ENABLED: 'true',
      POSTHOG_ID_SALT: 'salt-fixture',
    };
    expect(read(LISTED, env)).toBe(true);
    expect(read(OTHER, env)).toBe(false);
    expect(asked).toEqual(['hale-process', 'hale-process']);
    setFlagEvaluatorForTests(() => false);
    expect(read(LISTED, env)).toBe(false);
  });
});

describe('the plan sweep reads the same list', () => {
  it('names the listed families, and none while the list is unset or empty', () => {
    expect(registrationPlanRunFamilies({ REGISTRATION_PLAN_RUN_FAMILIES: ` ${LISTED} ,` })).toEqual(
      [LISTED],
    );
    expect(registrationPlanRunFamilies({ REGISTRATION_PLAN_RUN_FAMILIES: ' , ' })).toEqual([]);
    expect(registrationPlanRunFamilies({})).toEqual([]);
  });

  it('the cron gate, read with no family, is the flag alone', () => {
    const env = { REGISTRATION_PLAN_RUN_ENABLED: 'true', REGISTRATION_PLAN_RUN_FAMILIES: LISTED };
    expect(registrationPlanRunEnabled(undefined, env)).toBe(true);
    expect(registrationPlanRunEnabled(undefined, { REGISTRATION_PLAN_RUN_FAMILIES: LISTED })).toBe(
      false,
    );
  });
});

describe('signupRunRecordEnabled', () => {
  it('is on only for exact true, and a PostHog yes does not light it', () => {
    setFlagEvaluatorForTests(() => true);
    const posthog = { POSTHOG_FLAGS_ENABLED: 'true', POSTHOG_ID_SALT: 'salt-fixture' };
    expect(signupRunRecordEnabled(posthog)).toBe(false);
    for (const value of ['true\n', 'TRUE', 'on', '1', '']) {
      expect(signupRunRecordEnabled({ ...posthog, SIGNUP_RUN_RECORD_ENABLED: value })).toBe(false);
    }
    expect(signupRunRecordEnabled({ ...posthog, SIGNUP_RUN_RECORD_ENABLED: 'true' })).toBe(true);
  });
});

describe('signupProviderEmailEnabled', () => {
  it('is on only for exact true, and a PostHog yes does not light it', () => {
    setFlagEvaluatorForTests(() => true);
    const posthog = { POSTHOG_FLAGS_ENABLED: 'true', POSTHOG_ID_SALT: 'salt-fixture' };
    expect(signupProviderEmailEnabled(posthog)).toBe(false);
    for (const value of ['true\n', 'TRUE', 'on', '1', '']) {
      expect(signupProviderEmailEnabled({ ...posthog, SIGNUP_PROVIDER_EMAIL_ENABLED: value })).toBe(
        false,
      );
    }
    expect(signupProviderEmailEnabled({ ...posthog, SIGNUP_PROVIDER_EMAIL_ENABLED: 'true' })).toBe(
      true,
    );
    setFlagEvaluatorForTests(() => false);
    expect(signupProviderEmailEnabled({ ...posthog, SIGNUP_PROVIDER_EMAIL_ENABLED: 'true' })).toBe(
      true,
    );
  });
});

describe('signupVerifiedConfirmationEnabled', () => {
  it('is on only for exact true, and a PostHog yes does not light it', () => {
    setFlagEvaluatorForTests(() => true);
    const posthog = { POSTHOG_FLAGS_ENABLED: 'true', POSTHOG_ID_SALT: 'salt-fixture' };
    expect(signupVerifiedConfirmationEnabled(posthog)).toBe(false);
    for (const value of ['true\n', 'TRUE', 'on', '1', '']) {
      expect(
        signupVerifiedConfirmationEnabled({
          ...posthog,
          SIGNUP_VERIFIED_CONFIRMATION_ENABLED: value,
        }),
      ).toBe(false);
    }
    expect(
      signupVerifiedConfirmationEnabled({
        ...posthog,
        SIGNUP_VERIFIED_CONFIRMATION_ENABLED: 'true',
      }),
    ).toBe(true);
  });
});
