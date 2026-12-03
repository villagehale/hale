import { describe, expect, it } from 'vitest';
import { PROD_COACH_APOLOGIES, coachPathCanaryEnabled, coachPathReplyProblem } from './coach-path';

describe('coach path canary', () => {
  it('stays off unless the env is exactly true', () => {
    expect(coachPathCanaryEnabled({})).toBe(false);
    expect(coachPathCanaryEnabled({ COACH_PATH_CANARY_ENABLED: 'TRUE' })).toBe(false);
    expect(coachPathCanaryEnabled({ COACH_PATH_CANARY_ENABLED: 'true\n' })).toBe(false);
    expect(coachPathCanaryEnabled({ COACH_PATH_CANARY_ENABLED: 'true' })).toBe(true);
  });

  it('reads a real reply, and fails an empty one or either Prod apology whole', () => {
    expect(coachPathReplyProblem('EarlyON is 5 to 7 at Acton.')).toBeNull();
    expect(coachPathReplyProblem(null)).toBe('empty');
    expect(coachPathReplyProblem('  ')).toBe('empty');
    for (const line of PROD_COACH_APOLOGIES) {
      expect(coachPathReplyProblem(line)).toBe('apology');
      expect(coachPathReplyProblem(`  ${line}  `)).toBe('apology');
    }
    expect(coachPathReplyProblem(`EarlyON tonight. ${PROD_COACH_APOLOGIES[0]}`)).toBeNull();
  });
});
