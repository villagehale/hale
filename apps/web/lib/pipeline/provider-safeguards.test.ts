import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * VIL-556, Barton 2026-12-08. The allowlist permits Google-derived content to reach
 * Anthropic, Jev, Gemini, and Bedrock. These checks pin the safeguards that permission
 * does not relax: no training or retention option turned on, no raw Google body in a
 * log or a page, and the adult-only and vaccine/checkup rules left as they are.
 */

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '');

function source(path: string): string {
  return readFileSync(`${REPO_ROOT}/${path}`, 'utf8');
}

/** Options that would turn training or data retention on. `zeroDataRetention: true` is the opposite. */
const RETENTION_OR_TRAINING_ON = [
  /zeroDataRetention\s*:\s*false/,
  /dataRetention\s*:\s*true/,
  /training\s*:\s*true/,
  /allowTraining\s*:\s*true/,
  /\bstore\s*:\s*true/,
];

const TRANSPORTS = [
  'apps/web/lib/pipeline/jev.ts',
  'apps/web/lib/pipeline/client.ts',
  'packages/agent/src/gemini-provider.mjs',
  'packages/agent/src/claude-provider.mjs',
  'packages/agent/src/model-router.mjs',
  'packages/agent/src/model.ts',
];

describe('VIL-556 safeguards stay in place', () => {
  it('enables no training or data-retention option on a call', () => {
    for (const path of TRANSPORTS) {
      const text = source(path);
      for (const pattern of RETENTION_OR_TRAINING_ON) {
        expect(text, `${path} matches ${pattern}`).not.toMatch(pattern);
      }
    }
    // DeepSeek still asks the gateway to keep nothing. That option stays on.
    expect(source('packages/agent/src/model.ts')).toContain('zeroDataRetention: true');
  });

  it('writes no raw email, calendar, or Drive body to a log, PostHog, Sentry, or #ops', () => {
    const paths = [
      'apps/web/lib/pipeline/provider-clearance.ts',
      'apps/web/lib/pipeline/jev.ts',
      'apps/web/lib/pipeline/model-fallback.ts',
      'apps/web/lib/sentinel/triage.ts',
      'apps/web/lib/channel/intake/intent.ts',
    ];
    for (const path of paths) {
      expect(source(path), path).not.toMatch(/posthog|Sentry|pageOps|#ops/i);
    }
    expect(source('apps/web/lib/pipeline/provider-clearance.ts')).toContain(
      'console.warn({ stage, refusal, provider }, `${stage}: provider refused; Anthropic runs`)',
    );
    const fallback = source('apps/web/lib/pipeline/model-fallback.ts');
    expect(fallback).toContain(
      'console.warn({ errorCategory: category, fallbackCount }, `${stage}: using current model`)',
    );
    expect(fallback).not.toMatch(/console\.\w+\([\s\S]*error\.message/);
  });

  it("leaves the adult-only ignore and the vaccine and checkup don't-text rules unchanged", () => {
    const skill = source('packages/agent/skills/kid-item-classifier.md');
    expect(skill).toContain('own life and is private');
    expect(skill).toContain('a family outing, a game, a show, tickets');
    expect(skill).toContain('A stock trade, a work meeting, and a recruiting note are the parent');
    expect(skill).toContain(
      'Hale does not text it, list it, or remind about it unless the parent asks',
    );
    const judge = source('apps/web/lib/integrations/kid-relevance/judge.ts');
    expect(judge).toContain('answer.proactive !== false');
    expect(judge).toContain('A vaccine or checkup due-prompt comes back `unsure`');
  });
});
