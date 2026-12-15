import { acceptCalendarDate } from './calendar-date';
import type { FriendStep } from './friend-voice';
import { type OnboardingCapture, foldMessage } from './onboarding-turn';

/**
 * The kids' names or the ages are the open ask. The live composer loads the
 * addendum on those turns, and only while the friend-read skill is off, so a
 * recorded system prompt keeps its bytes. Nothing here reads the parent's words.
 */
export function namesExpectingSkillInPlay(input: { step?: FriendStep }): boolean {
  return input.step === 'kids_names' || input.step === 'ages' || input.step === 'nudge_ages';
}

export type ParentAnswerProblem = 'argued_name' | 'reasked' | 'expecting_age';

/**
 * The draft's own fields. An omitted field is not a miss: only an explicit
 * flag is sent back. The parent's words are not read.
 */
export function draftAnswerProblem(draft: {
  arguedName?: boolean;
  reasked?: boolean;
  /** They asked something this step was not asking, and the reply answers it. */
  parentQuestion?: boolean;
  expecting?: boolean;
  stillAsksAge?: boolean;
}): ParentAnswerProblem | null {
  if (draft.arguedName === true) return 'argued_name';
  // An answer plus the one still-open ask is not a bare repeat. The flag alone
  // is, when they did not ask a side question.
  if (draft.reasked === true && draft.parentQuestion !== true) return 'reasked';
  if (draft.expecting === true && draft.stillAsksAge === true) return 'expecting_age';
  return null;
}

/** What the model returned about the name, the due date, and the ages answer. */
export interface ModelAnswerFields {
  childName?: string | null;
  expecting?: boolean;
  /** YYYY-MM-DD. Checked as a civil day. Never written as a birth date. */
  dueDate?: string | null;
  ageGiven?: boolean;
  /**
   * The model says `parentName` holds the child's name because it was filed
   * in the wrong place. A parent and a child who share a name is not this.
   */
  parentNameMisfiled?: boolean;
}

function sameName(left: string | null | undefined, right: string): boolean {
  return left != null && foldMessage(left) === foldMessage(right);
}

/**
 * Stores the name, the due date, and the ages answer the model returned.
 * A due date that is not a real civil day is dropped. No age is invented.
 */
export function applyModelAnswer(
  capture: OnboardingCapture,
  fields: ModelAnswerFields,
): OnboardingCapture {
  let next = capture;
  const childName = fields.childName?.trim() ?? '';
  // Cleared only when the model marks parentName as the child's name filed in the wrong place.
  if (fields.parentNameMisfiled === true) next = { ...next, parentName: null };
  if (childName) {
    if (!next.children.some((child) => sameName(child.name, childName))) {
      next = {
        ...next,
        children: [...next.children, { name: childName, ageMonths: null, agePrecision: null }],
      };
    }
  }
  const dueDate = acceptCalendarDate(fields.dueDate);
  const expecting = fields.expecting === true || Boolean(dueDate);
  const ageGiven = fields.ageGiven === true;
  if (!expecting && !ageGiven) return next;
  const children = next.children.map((child) => ({ ...child }));
  if (dueDate) {
    if (children.length === 0) {
      children.push({ name: childName || null, ageMonths: null, agePrecision: null, dueDate });
    } else {
      const named = childName ? children.findIndex((child) => sameName(child.name, childName)) : 0;
      const index = named >= 0 ? named : 0;
      const current = children[index];
      if (current) children[index] = { ...current, dueDate };
    }
  }
  return {
    ...next,
    children,
    ...(expecting ? { expecting: true } : {}),
    ...(dueDate ? { dueDate } : {}),
    ...(ageGiven ? { ageGiven: true } : {}),
  };
}
