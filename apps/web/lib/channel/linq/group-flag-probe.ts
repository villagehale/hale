import { linqMultiFamilyGroupsEnabled } from './config';
import { linqGroupTurnAiEnabled } from './group-turn-reader';

/**
 * The two group flags ops needs to read in production. Booleans only.
 * Never a secret, never the raw env string.
 */
export function linqGroupFlagProbe(): {
  LINQ_MULTI_FAMILY_GROUPS_ENABLED: boolean;
  LINQ_GROUP_TURN_AI_ENABLED: boolean;
} {
  return {
    LINQ_MULTI_FAMILY_GROUPS_ENABLED: linqMultiFamilyGroupsEnabled(),
    LINQ_GROUP_TURN_AI_ENABLED: linqGroupTurnAiEnabled(),
  };
}

/** One boot line so a deploy log shows the resolved flags. */
export function reportLinqGroupFlagsAtBoot(): void {
  console.info({ outcome: 'linq_group_flags', ...linqGroupFlagProbe() }, 'linq group flags');
}
