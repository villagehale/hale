import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const DIR = dirname(fileURLToPath(import.meta.url));
const RUNNER = join(DIR, 'thread-onboarding-v2-eval.mjs');
const SOURCE = readFileSync(RUNNER, 'utf8');

function run(args, env = {}) {
  const {
    GEMINI_API_KEY: _gemini,
    GOOGLE_GENERATIVE_AI_API_KEY: _google,
    ANTHROPIC_API_KEY: _anthropic,
    AI_GATEWAY_API_KEY: _gateway,
    ...rest
  } = process.env;
  return spawnSync(process.execPath, [RUNNER, ...args], {
    env: {
      ...rest,
      THREAD_ONBOARDING_V2_ENABLED: 'true',
      COLD_START_LADDER_ENABLED: 'true',
      ...env,
    },
    encoding: 'utf8',
    timeout: 120_000,
  });
}

describe('thread-onboarding-v2 eval subject', () => {
  it('calls Gemini through the routed parent-reply client, not Claude', () => {
    const helper = readFileSync(join(DIR, 'lib/parent-reply-gemini.mjs'), 'utf8');
    expect(SOURCE).toContain('parentReplyGeminiClient');
    expect(helper).toContain('createRoutedClient');
    expect(helper).toContain("taskClass: 'parent_reply'");
    expect(helper).toContain('gemini-4-neon');
    expect(helper).toContain('gemini-4-carbon');
    expect(helper).toContain('gemini-3.8-flash is not a recording route');
    expect(helper).toContain('failover: false');
    expect(SOURCE).not.toContain('lazyAnthropic');
    expect(SOURCE).not.toContain('evalGatewayOptions');
    expect(SOURCE).not.toContain('second-speak:missing');
    expect(SOURCE).toContain('held: heldFirstSpeak');
    expect(SOURCE).toContain('!heldFirstSpeak &&');
  });

  it('--estimate prices the Gemini parent reply and writes nothing', () => {
    const out = run(['--estimate']);
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('on gemini-4-neon');
    expect(out.stdout).toContain('live API calls: 0');
    expect(out.stdout).not.toContain('claude-');
  });

  it('--cached-only replays the recorded replies, with no live call and no key', () => {
    const out = run(['--cached-only']);
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('PASS  google-question');
    expect(out.stdout).toContain('live API calls this run: 0');
    expect(`${out.stdout}\n${out.stderr}`).not.toContain('GEMINI_API_KEY is not set');
    expect(`${out.stdout}\n${out.stderr}`).not.toContain('Claude is not sent through the AI Gateway');
  });
});
