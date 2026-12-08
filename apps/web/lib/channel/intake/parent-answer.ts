import { acceptCalendarDate } from './calendar-date';
import type { FriendStep } from './friend-voice';
import { type OnboardingCapture, foldMessage } from './onboarding-turn';

/**
 * A name the parent offered for a child. A greeting, a yes or a no, or a
 * question is not one. An ordinary word (True, Hope, Sunny, River) is.
 * A lone word counts only while the kids' names or ages are the open ask,
 * so a dark place turn keeps the bytes it had.
 */
const NOT_A_CHILD_NAME =
  /^(?:yes|no|ok|okay|hi|hey|hello|thanks|thank|nope|nah|yep|yeah|yup|sure|fine|stop|help|later|maybe|what|who|why|how)$/i;

const EXPLICIT_CHILD_NAME =
  /\b(?:kid|child|baby|son|daughter|his|her|their)(?:['’]s)?(?:\s+\p{L}+){0,4}\s+name\s+is\s+(\p{L}[\p{L}'’-]*)/iu;

const NAME_REJECTION =
  /does(?:n['’]t| not) look like (?:a )?(?:first )?name|\bnot a (?:first )?name\b|isn['’]t a (?:first )?name/i;

const ACK = /\b(?:got it|no problem|take your time|thanks|thank you)\b/i;

const MONTH_INDEX: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

export interface ParentAnswerInput {
  parentWords: string;
  step: FriendStep;
  now?: Date;
  /** The place already read from these words. That word is the city, not a child. */
  placeLabel?: string | null;
  recentTurns?: readonly { role: string; body: string }[];
}

function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function questionSentences(text: string): string[] {
  return sentences(text).filter((sentence) => sentence.includes('?'));
}

export function givenChildName(
  input: Pick<ParentAnswerInput, 'parentWords' | 'step'>,
): string | null {
  const explicit = EXPLICIT_CHILD_NAME.exec(input.parentWords);
  const explicitName = explicit?.[1];
  if (explicitName && !NOT_A_CHILD_NAME.test(explicitName)) return explicitName;
  if (input.step !== 'kids_names' && input.step !== 'ages') return null;
  const trimmed = input.parentWords.trim().replace(/[.!]+$/u, '');
  if (!/^\p{L}[\p{L}'’-]*$/u.test(trimmed)) return null;
  if (NOT_A_CHILD_NAME.test(trimmed)) return null;
  const place = input.placeLabel?.trim() ?? '';
  if (place && foldMessage(place) === foldMessage(trimmed)) return null;
  return trimmed;
}

export function replyRejectsGivenName(reply: string): boolean {
  return NAME_REJECTION.test(reply);
}

function asksNames(reply: string): boolean {
  return questionSentences(reply).some((sentence) => /\b(?:names?|called)\b/i.test(sentence));
}

export function replyAsksAge(reply: string): boolean {
  return questionSentences(reply).some((sentence) =>
    /\b(?:how old|what age|âge|how many (?:months|years))\b/i.test(sentence),
  );
}

/** The ages ask is the open one: this step, or Hale's last text asked an age. */
export function agesTurn(input: ParentAnswerInput): boolean {
  if (input.step === 'ages' || input.step === 'nudge_ages' || input.step === 'kids_names') {
    return true;
  }
  const last = [...(input.recentTurns ?? [])].reverse().find((turn) => turn.role === 'hale');
  return last != null && /\bhow old\b|\bâge\b|\bages?\b/i.test(last.body);
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function nextOccurrence(month: number, day: number, now: Date): string | null {
  const today = now.toISOString().slice(0, 10);
  const thisYear = acceptCalendarDate(`${now.getUTCFullYear()}-${pad(month)}-${pad(day)}`);
  if (thisYear && thisYear >= today) return thisYear;
  return acceptCalendarDate(`${now.getUTCFullYear() + 1}-${pad(month)}-${pad(day)}`);
}

function dueDateFromWords(words: string, now: Date): string | null {
  const iso = /\b(\d{4}-\d{2}-\d{2})\b/u.exec(words);
  if (iso?.[1]) {
    const civil = acceptCalendarDate(iso[1]);
    if (civil) return civil;
  }
  const full =
    /\bdue(?:\s+date)?(?:\s+is|\s+on)?\s+(?:the\s+)?([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/iu.exec(
      words,
    );
  if (!full?.[1] || !full[2]) return null;
  const month = MONTH_INDEX[full[1].toLowerCase()];
  const day = Number(full[2]);
  if (!month || !Number.isInteger(day)) return null;
  if (full[3]) return acceptCalendarDate(`${full[3]}-${pad(month)}-${pad(day)}`);
  return nextOccurrence(month, day, now);
}

/**
 * An unborn baby, in the parent's words. A month with no day is the expecting
 * marker only: a day is not invented. `dueDate` is a civil day, never a birth date.
 */
export function expectingFromWords(
  words: string,
  now: Date = new Date(),
): { dueDate: string | null } | null {
  const text = words.trim();
  if (!text) return null;
  const expecting =
    /\b(?:hasn['’]t|has not)\s+(?:come|arrived|been born)\b/i.test(text) ||
    /\bnot born yet\b/i.test(text) ||
    /\b(?:isn['’]t|is not)\s+(?:here|born)\s+yet\b/i.test(text) ||
    /\bstill pregnant\b/i.test(text) ||
    /\bexpecting\b/i.test(text) ||
    (/\bdue(?:\s+date)?\b/i.test(text) &&
      (/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/i.test(text) ||
        /\b\d{4}-\d{2}-\d{2}\b/u.test(text) ||
        /\bdue\s+in\b/i.test(text)));
  if (!expecting) return null;
  return { dueDate: dueDateFromWords(text, now) };
}

/**
 * The addendum rides only on a turn whose words are a child name or an
 * expecting answer. Every other turn keeps the system bytes it had.
 */
export function namesExpectingSkillInPlay(input: {
  parentWords?: string;
  step?: FriendStep;
  placeLabel?: string | null;
}): boolean {
  const words = input.parentWords?.trim() ?? '';
  if (!words || !input.step) return false;
  if (expectingFromWords(words)) return true;
  return (
    givenChildName({ parentWords: words, step: input.step, placeLabel: input.placeLabel }) != null
  );
}

/** A number in the message is an age they gave. An unborn baby is handled on its own. */
function gaveNumericAge(words: string): boolean {
  return /\b\d{1,2}\b/u.test(words);
}

/**
 * They acknowledged an answer and asked that same question again.
 * An off-script aside ("what's next") is not an answer, so the open question stays.
 */
export function acknowledgesAndReasks(input: ParentAnswerInput, reply: string): boolean {
  if (!ACK.test(reply)) return false;
  const offered = givenChildName(input);
  if (offered && asksNames(reply) && (input.step === 'kids_names' || input.step === 'ages')) {
    return true;
  }
  return (
    agesTurn(input) &&
    replyAsksAge(reply) &&
    (gaveNumericAge(input.parentWords) || expectingFromWords(input.parentWords) != null)
  );
}

export type ParentAnswerProblem = 'argued_name' | 'reasked' | 'expecting_age';

export function parentAnswerProblem(
  input: ParentAnswerInput,
  reply: string,
): ParentAnswerProblem | null {
  if (agesTurn(input) && expectingFromWords(input.parentWords) && replyAsksAge(reply)) {
    return 'expecting_age';
  }
  if (givenChildName(input) && replyRejectsGivenName(reply)) return 'argued_name';
  if (acknowledgesAndReasks(input, reply)) return 'reasked';
  return null;
}

/** Keep a name they gave, and an unborn baby, even when the draft omitted them. */
export function applyParentAnswer(
  capture: OnboardingCapture,
  input: ParentAnswerInput,
): OnboardingCapture {
  let next = capture;
  const name = givenChildName(input);
  if (name) {
    if (next.parentName && foldMessage(next.parentName) === foldMessage(name)) {
      next = { ...next, parentName: null };
    }
    const has = next.children.some(
      (child) => child.name != null && foldMessage(child.name) === foldMessage(name),
    );
    if (!has) {
      next = {
        ...next,
        children: [...next.children, { name, ageMonths: null, agePrecision: null }],
      };
    }
  }
  const heard = expectingFromWords(input.parentWords, input.now ?? new Date());
  if (!heard) return next;
  const dueDate = heard.dueDate;
  const children = next.children.map((child) => ({ ...child }));
  if (dueDate) {
    if (children.length === 0) {
      children.push({ name: name ?? null, ageMonths: null, agePrecision: null, dueDate });
    } else {
      const named = name
        ? children.findIndex(
            (child) => child.name != null && foldMessage(child.name) === foldMessage(name),
          )
        : 0;
      const index = named >= 0 ? named : 0;
      const current = children[index];
      if (current) children[index] = { ...current, dueDate };
    }
  }
  return {
    ...next,
    expecting: true,
    ...(dueDate ? { dueDate } : {}),
    children,
  };
}
