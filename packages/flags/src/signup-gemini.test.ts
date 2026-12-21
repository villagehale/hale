import { afterEach, describe, expect, it } from 'vitest';
import { FLAG_BY_KEY } from './catalog.js';
import { isEnabled, setFlagEvaluatorForTests } from './evaluate.js';
import {
  BROWSER_USE_SIGNUP_GEMINI_MODEL_ENV,
  SIGNUP_GEMINI_GCP_LOCATION,
  SIGNUP_GEMINI_GCP_PROJECT,
  browserUseSignupGeminiModel,
} from './signup-gemini.js';

afterEach(() => {
  setFlagEvaluatorForTests(null);
});

const ON = { POSTHOG_FLAGS_ENABLED: 'true', POSTHOG_ID_SALT: 'test-salt' };

describe('browser-use-signup-gemini-gcp', () => {
  it('is env-only, default off, and PostHog cannot light or darken it', () => {
    expect(FLAG_BY_KEY['browser-use-signup-gemini-gcp'].envOnly).toBe(true);
    expect(FLAG_BY_KEY['browser-use-signup-gemini-gcp'].parser).toBe('exact-true');
    expect(FLAG_BY_KEY['browser-use-signup-gemini-gcp'].default).toBe(false);
    setFlagEvaluatorForTests(() => true);
    expect(isEnabled('browser-use-signup-gemini-gcp', 'family-1', ON)).toBe(false);
    expect(
      isEnabled('browser-use-signup-gemini-gcp', 'family-1', {
        ...ON,
        BROWSER_USE_SIGNUP_GEMINI_GCP_ENABLED: 'true\n',
      }),
    ).toBe(false);
    for (const raw of ['TRUE', '1', 'on', '']) {
      expect(
        isEnabled('browser-use-signup-gemini-gcp', 'family-1', {
          ...ON,
          BROWSER_USE_SIGNUP_GEMINI_GCP_ENABLED: raw,
        }),
      ).toBe(false);
    }
    setFlagEvaluatorForTests(() => false);
    expect(
      isEnabled('browser-use-signup-gemini-gcp', 'family-1', {
        ...ON,
        BROWSER_USE_SIGNUP_GEMINI_GCP_ENABLED: 'true',
      }),
    ).toBe(true);
  });

  it('allowlists gemini-4-hydrogen and gemini-4-neon on hale-499819', () => {
    expect(SIGNUP_GEMINI_GCP_PROJECT).toBe('hale-499819');
    expect(SIGNUP_GEMINI_GCP_LOCATION).toBe('global');
    expect(browserUseSignupGeminiModel({})).toBe('gemini-4-hydrogen');
    expect(
      browserUseSignupGeminiModel({
        [BROWSER_USE_SIGNUP_GEMINI_MODEL_ENV]: 'gemini-4-neon',
      }),
    ).toBe('gemini-4-neon');
    for (const raw of [
      'gemini-3.8-flash',
      'gpt-6-luna',
      'claude-sonnet-5',
      'claude-opus-5',
      'deepseek-v4.1-flash',
      'gemini-4-neon\n',
      'GEMINI-4-NEON',
      '',
    ]) {
      expect(browserUseSignupGeminiModel({ [BROWSER_USE_SIGNUP_GEMINI_MODEL_ENV]: raw })).toBe(
        'gemini-4-hydrogen',
      );
    }
  });
});
