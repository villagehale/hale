/**
 * A turn that already handed age-fit finds, then only promised to keep looking.
 * This is an instruction for a rewrite, not a sentence to send.
 */
export const FINDS_IN_HAND = 'This turn already has finds in hand. Hand one of them over.';

/**
 * A find turn whose village search returned nothing that fits the child's age,
 * and find_activities has not run. The promise verb is refused until that search
 * runs. The sentence is for the coach, not the parent.
 */
export const FIND_BEFORE_PROMISE =
  "search_village returned nothing that fits this child's age, and find_activities has not run this turn. Call find_activities before promising to come back.";
