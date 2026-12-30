import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const DIR = dirname(fileURLToPath(import.meta.url));

const SUITES = [
  'friend-marks-eval.mjs',
  'name-takeback-eval.mjs',
  'run-household-group-eval.mjs',
  'run-first-text-friend-eval.mjs',
  'thread-onboarding-v2-eval.mjs',
];

describe('intake recording route', () => {
  it('records every CI intake suite on the thread Gemini parent-reply client', () => {
    const helper = readFileSync(join(DIR, 'lib/parent-reply-gemini.mjs'), 'utf8');
    expect(helper).toContain('createRoutedClient');
    expect(helper).toContain("taskClass: 'parent_reply'");
    expect(helper).toContain('gemini-4-neon');
    expect(helper).toContain('JUDGE_MODEL');
    expect(helper).toContain('MODEL_ROUTE_EVAL_GRADER');
    expect(helper).toContain('failover: false');
    expect(helper).toContain('gemini-3.8-flash is not a recording route');
    for (const file of SUITES) {
      const source = readFileSync(join(DIR, file), 'utf8');
      expect(source, file).toContain('parentReplyGeminiClient');
      expect(source, file).not.toContain('lazyAnthropic');
      expect(source, file).not.toContain('evalGatewayOptions');
      expect(source, file).toContain('armIntakeAppendEval');
      expect(source, file).toContain('--append-on');
      expect(source, file).toContain('--append-off');
    }
    const firstText = readFileSync(join(DIR, 'run-first-text-friend-eval.mjs'), 'utf8');
    expect(firstText).toContain('--prod');
    expect(firstText).toContain('friendComposePrompt');
    expect(firstText).toContain('friendReplySchemaForTurn');
    expect(firstText).toContain("armExactForEval('intake-kat-walk')");
    expect(firstText).toContain("armExactForEval('thread-onboarding-v2')");
    expect(firstText).toContain("armExactForEval('cold-start-ladder')");
    expect(firstText).toContain("armExactForEval('friend-voice-keep-answering')");
    expect(firstText).toContain("armExactForEval('intake-stated-place')");
    expect(firstText).toContain("armExactForEval('friend-voice-model-fields')");
    expect(firstText).toContain("armExactForEval('first-touch-location-card')");
    expect(firstText).toContain('speakFriend');
  });

  it('lets a shared recording ledger run up to $13', () => {
    const helper = readFileSync(join(DIR, 'lib/intake-append-eval.mjs'), 'utf8');
    expect(helper).toContain('SHARED_RECORDING_CAP_USD');
    for (const file of SUITES) {
      const source = readFileSync(join(DIR, file), 'utf8');
      expect(source, file).toContain('SHARED_RECORDING_CAP_USD');
    }
  });

  it('judges the suites that grade replies on Gemini, not Claude', () => {
    for (const file of [
      'friend-marks-eval.mjs',
      'run-household-group-eval.mjs',
      'run-first-text-friend-eval.mjs',
    ]) {
      const source = readFileSync(join(DIR, file), 'utf8');
      expect(source, file).toContain('geminiJudgeEnv');
      expect(source, file).toContain('failover: false');
      expect(source, file).not.toContain('claude-haiku');
    }
  });

  it('prices neon judge cache reads at the full gemini-4-neon input rate', () => {
    const harness = readFileSync(join(DIR, 'lib/harness.mjs'), 'utf8');
    expect(harness).toContain('billedNeonClient');
    expect(harness).toContain('flatInput: true');
    const helper = readFileSync(join(DIR, 'lib/parent-reply-gemini.mjs'), 'utf8');
    expect(helper).toContain('flatInput: true');
  });
});
