import { BROWSER_USE_SIGNUP_GEMINI_MODEL_ENV } from '@hale/flags';
import { describe, expect, it } from 'vitest';
import { signupRunModel, signupWorkerPin } from './worker-model';

const FLAG = 'BROWSER_USE_SIGNUP_GEMINI_GCP_ENABLED';

describe('signup worker model', () => {
  it('stays on hosted deepseek when the flag is unset', () => {
    expect(signupWorkerPin({})).toEqual({
      route: 'browser-use',
      model: 'deepseek-v4.1-flash',
    });
    expect(signupRunModel({})).toEqual({ model: 'deepseek-v4.1-flash' });
  });

  it.each(['', 'true\n', 'TRUE', '1', 'on'])(
    'stays on hosted deepseek when the flag is %j, even if a Gemini model is named',
    (flag) => {
      const env = {
        [FLAG]: flag,
        [BROWSER_USE_SIGNUP_GEMINI_MODEL_ENV]: 'gemini-4-neon',
      };
      expect(signupWorkerPin(env)).toEqual({
        route: 'browser-use',
        model: 'deepseek-v4.1-flash',
      });
      expect(signupRunModel(env)).toEqual({ model: 'deepseek-v4.1-flash' });
    },
  );

  it('routes exact true to Gemini 4 hydrogen on hale-499819', () => {
    const env = { [FLAG]: 'true' };
    expect(signupWorkerPin(env)).toEqual({
      route: 'gcp',
      project: 'hale-499819',
      location: 'global',
      model: 'gemini-4-hydrogen',
    });
    expect(signupRunModel(env)).toEqual({ model: 'gemini-4-hydrogen' });
    expect(Object.keys(signupRunModel(env))).toEqual(['model']);
  });

  it('accepts gemini-4-neon only as an exact model id', () => {
    const pin = signupWorkerPin({
      [FLAG]: 'true',
      [BROWSER_USE_SIGNUP_GEMINI_MODEL_ENV]: 'gemini-4-neon',
    });
    expect(pin).toMatchObject({
      route: 'gcp',
      project: 'hale-499819',
      model: 'gemini-4-neon',
    });
    expect(
      signupRunModel({
        [FLAG]: 'true',
        [BROWSER_USE_SIGNUP_GEMINI_MODEL_ENV]: 'gemini-4-neon',
      }),
    ).toEqual({ model: 'gemini-4-neon' });
  });

  it.each([
    'gemini-3.8-flash',
    'gpt-6-luna',
    'claude-sonnet-5',
    'claude-opus-5',
    'deepseek-v4.1-flash',
    'gemini-4-hydrogen\n',
  ])('refuses %j and stays on gemini-4-hydrogen when the flag is on', (model) => {
    expect(
      signupWorkerPin({
        [FLAG]: 'true',
        [BROWSER_USE_SIGNUP_GEMINI_MODEL_ENV]: model,
      }),
    ).toEqual({
      route: 'gcp',
      project: 'hale-499819',
      location: 'global',
      model: 'gemini-4-hydrogen',
    });
  });
});
