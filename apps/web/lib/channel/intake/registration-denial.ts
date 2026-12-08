/**
 * VIL-943 · a reply that takes a registration date back.
 *
 * The page was read and a date was handed. "Hasn't been posted" and "can't tell
 * you" were the first two shapes. "Doesn't state an opening date" is the same
 * claim. A line that says there is no date is refused whenever the handed
 * opening states one. A page that truly states none does not hand a date, and
 * saying so stays allowed.
 */

const APOSTROPHE = /[\u2018\u2019\u201B]/g;

/** The first two shapes. Kept for a handed opening that states no date. */
const REGISTRATION_UNPOSTED =
  /\b(?:has(?:n't| not) been posted|not been posted|has(?:n't| not) been announced|can(?:not|'t) tell you|not something I can tell)\b/i;

const NO_DATE = [
  String.raw`no\s+(?:opening\s+|registration\s+)?dates?\b`,
  String.raw`(?:do(?:es)?(?:n't| not)|has(?:n't| not)|is(?:n't| not)|are(?:n't| not))\s+(?:yet\s+)?(?:state|list|show|give|have|post|announce|publish|include|mention|say)(?:s|ed|ing|d)?\s+(?:(?!dates?\b)\w+\s+){0,6}dates?\b`,
  String.raw`not\s+(?:yet\s+)?(?:posted|listed|announced|published)`,
].join('|');

/** Any wording that says there is no date, including the first two shapes. */
const REGISTRATION_DATE_DENIED = new RegExp(
  String.raw`\b(?:${NO_DATE}|has(?:n't| not) been posted|not been posted|has(?:n't| not) been announced|can(?:not|'t) tell you|not something I can tell)\b`,
  'i',
);

/** A month the opening states, short or full. "Decided" is not "Dec". */
const OPENING_STATES_DATE =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i;

function straight(text: string): string {
  return text.replace(APOSTROPHE, "'");
}

export function registrationUnposted(text: string): boolean {
  return REGISTRATION_UNPOSTED.test(straight(text));
}

export function registrationDateDenied(text: string): boolean {
  return REGISTRATION_DATE_DENIED.test(straight(text));
}

export function openingStatesDate(text: string): boolean {
  return OPENING_STATES_DATE.test(text);
}
