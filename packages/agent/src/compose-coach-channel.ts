import type { Skill } from './skill.js';

/**
 * The channel-coach prefix production sends, and the prefix a degraded retry
 * keeps. Live conditions and the place rules are part of the skill
 * `loadCronSkill('coach-channel-sms')` returns, not extras appended after it.
 * Nearby-find and the per-turn addenda stay extras.
 *
 * Evals that load `coach-channel-sms.md` on its own do not see this. The four
 * coach suites call this function so they test the prefix production runs.
 */
export function composeCoachChannelSkill(
  channel: Skill,
  liveConditions: Skill,
  homePlace: Skill,
): Skill {
  const tools = channel.meta.tools.includes('lookup_conditions')
    ? channel.meta.tools
    : [...channel.meta.tools, 'lookup_conditions'];
  return {
    ...channel,
    meta: { ...channel.meta, tools },
    instructions: `${channel.instructions}\n\n${liveConditions.instructions}\n\n${homePlace.instructions}`,
  };
}
