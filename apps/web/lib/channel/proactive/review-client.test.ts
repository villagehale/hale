import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const src = readFileSync(new URL('./review.ts', import.meta.url), 'utf8');

describe('proactive review model client budget', () => {
  it('uses the cron sweep budget, not the 30s SMS voice client', () => {
    expect(src).toMatch(/PROACTIVE_REVIEW_CLIENT_OPTIONS = CRON_SWEEP_CLIENT_OPTIONS/);
    expect(src).toMatch(/client: reviewModelClient\(\)/);
    expect(src).not.toMatch(/client: voiceClient\(\)/);
  });
});
