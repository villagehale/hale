// Do not mock the Anthropic SDK. Model behaviour is recorded and replayed.
// A fake at a client port may still test request mechanics. That is not this.

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const SDK_MOCK = /(?:vi|jest)\.mock\(\s*['"]@anthropic-ai\/(?:sdk|bedrock-sdk)['"]/;

/**
 * @param {string} source
 * @returns {boolean}
 */
export function mocksAnthropicSdk(source) {
  return SDK_MOCK.test(source);
}

/**
 * Tracked files that mock the Anthropic SDK.
 * @param {string} [root]
 * @returns {string[]}
 */
export function anthropicSdkMockHits(root = REPO_ROOT) {
  let out = '';
  try {
    out = execFileSync(
      'git',
      [
        'grep',
        '-n',
        '-I',
        '-e',
        '@anthropic-ai/sdk',
        '-e',
        '@anthropic-ai/bedrock-sdk',
        '--',
        ':!apps/worker/evals/cache',
      ],
      {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      },
    );
  } catch (error) {
    if (error && error.status === 1) return [];
    throw error;
  }
  return out.split('\n').filter((line) => {
    if (line.length === 0) return false;
    // The guard's own example strings are the violation on purpose.
    if (line.startsWith('scripts/ci/no-sdk-model-mock.')) return false;
    return mocksAnthropicSdk(line);
  });
}
