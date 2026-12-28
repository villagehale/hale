import type { SignupChangeReader } from './change-reader';

/**
 * Default for the suite: a planned or running signup is not treated as a change
 * unless the test injects its own reading. The model's judgment has its own
 * skill; this stub only keeps a turn from opening a model call.
 */
export function scriptedSignupChangeReader(): SignupChangeReader {
  return {
    async read() {
      return { verdict: 'unrelated' };
    },
  };
}
