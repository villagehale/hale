import { afterEach, describe, expect, it, vi } from 'vitest';
import { linqGroupFlagProbe, reportLinqGroupFlagsAtBoot } from './group-flag-probe';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('linq group flag probe', () => {
  it('reports the two resolved booleans and nothing else', () => {
    vi.stubEnv('LINQ_MULTI_FAMILY_GROUPS_ENABLED', 'true');
    vi.stubEnv('LINQ_GROUP_TURN_AI_ENABLED', 'false');
    vi.stubEnv('CRON_SECRET', 'not-a-flag');
    vi.stubEnv('LINQ_API_TOKEN', 'secret-value');

    const probe = linqGroupFlagProbe();

    expect(probe).toEqual({
      LINQ_MULTI_FAMILY_GROUPS_ENABLED: true,
      LINQ_GROUP_TURN_AI_ENABLED: false,
    });
    expect(Object.keys(probe)).toEqual([
      'LINQ_MULTI_FAMILY_GROUPS_ENABLED',
      'LINQ_GROUP_TURN_AI_ENABLED',
    ]);
    expect(JSON.stringify(probe)).not.toContain('secret');
    expect(JSON.stringify(probe)).not.toContain('not-a-flag');
  });

  it('logs the same booleans at boot', () => {
    vi.stubEnv('LINQ_MULTI_FAMILY_GROUPS_ENABLED', '');
    vi.stubEnv('LINQ_GROUP_TURN_AI_ENABLED', 'true');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});

    reportLinqGroupFlagsAtBoot();

    expect(info).toHaveBeenCalledWith(
      {
        outcome: 'linq_group_flags',
        LINQ_MULTI_FAMILY_GROUPS_ENABLED: false,
        LINQ_GROUP_TURN_AI_ENABLED: true,
      },
      'linq group flags',
    );
  });
});
