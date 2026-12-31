import { getFlag, syncFlags } from '@hale/flags';
import { describe, expect, it, vi } from 'vitest';
import { signupPlanNoticePerAttemptEnabled } from './flag';

describe('signup plan notice per attempt flag', () => {
  it('is env-only and on only for the exact value true', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('a dry sync makes no request');
    }) as unknown as typeof fetch;
    const { flags } = await syncFlags({ dry: true, env: {}, fetchImpl });
    expect(flags.map((flag) => flag.key)).not.toContain('signup-plan-notice-per-attempt');
    expect(getFlag('signup-plan-notice-per-attempt').envOnly).toBe(true);
    expect(
      signupPlanNoticePerAttemptEnabled({ SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED: 'true' }),
    ).toBe(true);
    expect(signupPlanNoticePerAttemptEnabled({})).toBe(false);
    expect(
      signupPlanNoticePerAttemptEnabled({ SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED: 'TRUE' }),
    ).toBe(false);
    expect(
      signupPlanNoticePerAttemptEnabled({ SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED: 'true\n' }),
    ).toBe(false);
    expect(signupPlanNoticePerAttemptEnabled({ SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED: '1' })).toBe(
      false,
    );
  });
});
