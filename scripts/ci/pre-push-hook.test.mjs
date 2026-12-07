import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HOOK = fileURLToPath(new URL('../../.githooks/pre-push', import.meta.url));

/**
 * @param {string} stdin
 * @returns {number}
 */
function runHook(stdin) {
  try {
    execFileSync('bash', [HOOK], { input: stdin, encoding: 'utf8' });
    return 0;
  } catch (error) {
    return typeof error.status === 'number' ? error.status : 1;
  }
}

describe('pre-push hook', () => {
  it('refuses main and production and allows every other ref', () => {
    expect(runHook('refs/heads/topic abc refs/heads/main def\n')).toBe(1);
    expect(runHook('refs/heads/topic abc refs/heads/production def\n')).toBe(1);
    expect(runHook('refs/heads/topic abc refs/heads/cursor/agent-prose-ablation-4cc5 def\n')).toBe(
      0,
    );
    expect(runHook('refs/tags/v1 abc refs/tags/v1 def\n')).toBe(0);
    expect(runHook('')).toBe(0);
  });
});
