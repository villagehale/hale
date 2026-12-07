import type { Skill } from '@hale/agent';
import { isEnabled } from '@hale/flags';

/**
 * Several short bubbles for one coach answer on a 1:1 iMessage chat. Lit, it also paces
 * the family's other multi-bubble iMessage sends (linq/bubble-gap.ts).
 *
 * A kill switch: on unless COACH_BUBBLES_ENABLED is `false` (trimmed), with no family
 * allowlist (`coach-bubbles` in packages/flags/src/catalog.ts).
 */
export function coachBubblesEnabled(familyId: string): boolean {
  return isEnabled('coach-bubbles', familyId);
}

/**
 * Kat style on Hale's own texts (reminders, nudges, alerts): each page code put on the text
 * a bubble of its own, one bubble per paragraph. Default off (`kat-proactive-bubbles` in
 * packages/flags/src/catalog.ts).
 */
export function katProactiveBubblesEnabled(familyId: string | null): boolean {
  return isEnabled('kat-proactive-bubbles', familyId ?? undefined);
}

/**
 * Kat style on a 1:1 reply: one best find, and no repeat of a question this thread
 * already answered or declined. Default off. Exact `true` lights every family; a
 * family on KAT_REPLY_FAMILY_ALLOWLIST is lit while the env is unset (`kat-reply`
 * in packages/flags/src/catalog.ts, allowlist mode arm).
 */
export function katReplyEnabled(familyId: string): boolean {
  return isEnabled('kat-reply', familyId);
}

/**
 * VIL-952 · the first bubble early: on a lit 1:1 iMessage reply, the first finished bubble
 * goes while the model writes the rest. Default off (`coach-early-bubble` in
 * packages/flags/src/catalog.ts, allowlist mode arm).
 */
export function coachEarlyBubbleEnabled(familyId: string): boolean {
  return isEnabled('coach-early-bubble', familyId);
}

/** Null returns the same skill object, so a dark turn's prompt bytes are unchanged. */
export function augmentCoachSkillForBubbles(skill: Skill, addendum: Skill | null): Skill {
  if (addendum === null) return skill;
  return { ...skill, instructions: `${skill.instructions}\n\n${addendum.instructions}` };
}
