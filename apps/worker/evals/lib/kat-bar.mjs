/**
 * Deterministic kat bar. Other evals import this. The judge does not decide it.
 *
 * Across Hale's word bubbles in a case (a bubble that is only a page address
 * is not counted):
 * - at least 80% are 80 characters or under
 * - none is over 160
 * - at most one question mark in a bubble
 * - after the parent said no, the reply does not ask a question already asked
 * - none of the reply is a fixed string
 *
 * `isNo` is this bar's definition of a no. It is not a product filter.
 */

export const KAT_ONE_LINE = 80;
export const KAT_TWO_LINES = 160;

/**
 * Lines that used to be stored, and the fixed phrases a preview thread actually
 * sent. Matched as a phrase, so a longer reply that contains one still fails.
 */
export const KAT_FIXED_STRINGS = [
  'Something on my end broke',
  'Something broke on my end',
  'everything is exactly as you left it',
  'Next up',
  'Signing her up is past me',
  'Signing him up is past me',
  'Signing them up is past me',
  "I'm not watching that",
];

const EXACT_NO = new Set([
  'no',
  'nope',
  'nah',
  'no thanks',
  'no thank you',
  'not now',
  'not right now',
  'not today',
  'dont',
  'do not',
  'non',
  'pas',
  'non merci',
]);

const START_NO = [
  'no thanks',
  'no thank you',
  'not now',
  'not right now',
  'not today',
  'nope',
  'nah',
  'i dont',
  'i do not',
  'dont',
  'do not',
  'non merci',
];

const NOT_A_NO = ['no problem', 'no worries', 'no rush', 'no need'];

function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isNo(text) {
  const n = normalize(text);
  if (n === '') return false;
  if (NOT_A_NO.some((prefix) => n === prefix || n.startsWith(`${prefix} `))) return false;
  if (EXACT_NO.has(n)) return true;
  if (START_NO.some((prefix) => n === prefix || n.startsWith(`${prefix} `))) return true;
  return n.startsWith('no ') || n.startsWith('non ');
}

function messageText(turn) {
  if (typeof turn === 'string') return turn;
  if (turn && typeof turn.content === 'string') return turn.content;
  if (turn && typeof turn.text === 'string') return turn.text;
  return '';
}

function isAssistant(turn) {
  if (typeof turn === 'string') return false;
  const role = String(turn?.role ?? '');
  return role === 'assistant' || role === 'hale';
}

function questionsIn(text) {
  const plain = String(text ?? '').replace(/https?:\/\/\S+/g, ' ');
  const parts = plain.split(/[?？]/);
  if (parts.length < 2) return [];
  return parts
    .slice(0, -1)
    .map((part) => normalize((part.split(/[.!。！]/).pop() ?? part).trim()))
    .filter((question) => question !== '');
}

function declinedQuestions(thread, parentText) {
  const declined = [];
  let previous = '';
  for (const turn of Array.isArray(thread) ? thread : []) {
    if (isAssistant(turn)) {
      previous = messageText(turn);
      continue;
    }
    if (isNo(messageText(turn))) declined.push(...questionsIn(previous));
  }
  if (isNo(parentText ?? '')) declined.push(...questionsIn(previous));
  return declined;
}

function repeats(question, declined) {
  for (const prior of declined) {
    if (prior === question) return true;
    if (
      prior.length >= 12 &&
      question.length >= 12 &&
      (prior.includes(question) || question.includes(prior))
    ) {
      return true;
    }
  }
  return false;
}

function isPage(bubble) {
  const words = bubble
    .trim()
    .split(/\s+/)
    .filter((word) => word !== '');
  return words.length > 0 && words.every((word) => /^https?:\/\/\S+$/.test(word));
}

function includesPhrase(hay, phrase) {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\W)${escaped}(?:$|\\W)`, 'i').test(hay);
}

/**
 * @param {{ bubbles?: string[], thread?: unknown[], parentText?: string, fixedStrings?: string[] }} turn
 * @returns {string[]}
 */
export function katBarFailures(turn) {
  const bubbles = Array.isArray(turn?.bubbles) ? turn.bubbles : [];
  const words = bubbles.map((bubble) => String(bubble)).filter((bubble) => !isPage(bubble));
  const failures = [];
  const catalog = turn?.fixedStrings ?? KAT_FIXED_STRINGS;
  for (const bubble of words) {
    if (bubble.length > KAT_TWO_LINES) {
      failures.push(`a bubble is ${bubble.length} characters; none may be over ${KAT_TWO_LINES}`);
    }
    const marks = (bubble.match(/[?？]/g) ?? []).length;
    if (marks > 1) failures.push(`a bubble has ${marks} questions; at most one`);
    for (const phrase of catalog) {
      if (includesPhrase(bubble, phrase)) failures.push(`fixed string: ${phrase}`);
    }
  }
  if (words.length > 0) {
    const short = words.filter((bubble) => bubble.length <= KAT_ONE_LINE).length;
    if (short * 5 < words.length * 4) {
      const share = Math.round((short / words.length) * 100);
      failures.push(
        `${short} of ${words.length} bubbles are ${KAT_ONE_LINE} characters or under (${share}%); at least 80% have to be`,
      );
    }
  }
  const declined = declinedQuestions(turn?.thread, turn?.parentText);
  for (const bubble of words) {
    for (const question of questionsIn(bubble)) {
      if (repeats(question, declined)) failures.push(`asks again after a no: ${question}`);
    }
  }
  return [...new Set(failures)];
}
