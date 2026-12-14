import { join } from 'node:path';
import { type Skill, composeCoachChannelSkill, loadSkill } from '@hale/agent';
import { resolveRepoFile } from '~/lib/coach/resolve-repo-file';

/**
 * Loads a SKILL — an agent's system instructions — from the single source of
 * truth in `packages/agent/skills/<name>.md` (rule #2: prompts by reference,
 * never inline). A Next serverless bundle relocates the package-relative skills
 * dir, so we resolve the absolute path (next.config.ts ships the skill files via
 * outputFileTracingIncludes) and hand it to loadSkill. Cached per skill name.
 */
const cache = new Map<string, Skill>();

export async function loadCronSkill(name: string): Promise<Skill> {
  const existing = cache.get(name);
  if (existing) return existing;
  const skill = await loadSkill(resolveRepoFile(join('packages', 'agent', 'skills', `${name}.md`)));
  if (name !== 'coach-channel-sms') {
    cache.set(name, skill);
    return skill;
  }
  // Live conditions and the place rules are the prefix, not extras. A degraded
  // retry keeps `loadedSkill.instructions` and drops everything appended after
  // it, so both have to be composed here. The cache is set after the recursive
  // loads, which return the addenda under their own names.
  const [liveConditions, homePlace] = await Promise.all([
    loadCronSkill('coach-live-conditions'),
    loadCronSkill('coach-home-place'),
  ]);
  const composed = composeCoachChannelSkill(skill, liveConditions, homePlace);
  cache.set(name, composed);
  return composed;
}

export function loadInferMemorySkill(): Promise<Skill> {
  return loadCronSkill('infer-memory');
}

export function loadRadarVoiceSkill(): Promise<Skill> {
  return loadCronSkill('radar-voice');
}

export function loadNudgeVoiceSkill(): Promise<Skill> {
  return loadCronSkill('nudge-voice');
}

export function loadReplyCopySkill(): Promise<Skill> {
  return loadCronSkill('reply-copy');
}

export function loadIntakeVoiceSkill(): Promise<Skill> {
  return loadCronSkill('intake-voice');
}

export function loadOnboardingFriendSkill(): Promise<Skill> {
  return loadCronSkill('onboarding-friend');
}

/** The smaller, step-aware prompt for the one retry after a failed onboarding reply. */
export function loadOnboardingFriendShortSkill(): Promise<Skill> {
  return loadCronSkill('onboarding-friend-short');
}

/** The retry after a draft was not sent. Fixes that draft. Not a new long compose. */
export function loadOnboardingFriendRewriteSkill(): Promise<Skill> {
  return loadCronSkill('onboarding-friend-rewrite');
}

/** Which calendar and mail items are about the kids, before a wow moment is written. */
export function loadKidItemClassifierSkill(): Promise<Skill> {
  return loadCronSkill('kid-item-classifier');
}
