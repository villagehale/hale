import { WEEKDAYS, weekdayOf } from '~/lib/channel/coach/weekday';
import { dayKeyOf } from '~/lib/format/datetime';
import { hasLinkShape } from '~/lib/format/link-shape';
import { addDaysToKey, zonedLocalInstant } from '~/lib/plan/spine';
import { TEXT_CHARS } from './tools';

/**
 * What one proactive send may put on the phone.
 *
 * The 2026-12-07 review joined every sweep-written line into one bubble. The lines
 * were the same mornings rewritten, a booking for a Wednesday that had passed, two
 * ways of asking about one haircut, and a Chinese paragraph in an English thread.
 * The decider can be asked to drop those. This still runs when it does not, and when
 * the batch writer is off, so a send_now cannot put that bubble on the phone.
 *
 * A follow-up about something that already happened stays. An offer is past only when
 * every date it mentions is past: a booking date and "today" are both dates, and one
 * current day keeps the line. "this Sunday" is the next Sunday on or after the queue
 * day, and "this weekend" is that Saturday and Sunday. A line that already names a
 * calendar date does not also take a weekday as a second day. What the parent asked
 * for is not dropped on that reading. It waits, and the text stays.
 */

/**
 * One review sends at most this many lines that are not email or calendar alerts.
 * Those fold into one message instead of waiting out a cap. The rest wait an hour.
 */
export const PROACTIVE_SEND_ITEM_CAP = 3;

const ALERT_GROUP_KINDS = new Set(['email_alert', 'calendar_alert']);

const CHECK_IN_KINDS = new Set([
  'followup',
  'plan_check_in',
  'evening_check_in',
  'mid_activity_ask',
  'next_day_checkback',
]);

/** A question about something that already happened, in the languages families use. */
const HOW_DID = /how did\b|how was\b|how['’]d\b|comment [cç]a s['’]est|怎么样|怎麼樣/i;

/**
 * The event the line is about, not the whole paragraph. A Croque Matin reminder that
 * also mentions a skate clash is still Croque Matin. The first pattern that matches wins.
 */
const TITLE_PATTERNS: readonly RegExp[] = [
  /how did\s+(.+?)\s+go\b/i,
  /google calendar reminder this morning is for\s+([^,]+)/i,
  /google calendar reminder this morning says\s+(.+?)\s+is today\b/i,
  /google calendar reminded you this morning that\s+(.+?)\s+is at\b/i,
  /google calendar sent a reminder this morning that\s+(.+?)\s+is today\b/i,
  /google calendar reminder came in this morning:\s+(.+?)\s+is today\b/i,
  /all set for the\s+(.+?)\s+on\b/i,
  /^(.+?)\s+starts at\b/i,
  /^(.+?)\s+is\s+(?:today|tonight|tomorrow|yesterday|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i,
  /^([\p{Script=Latin}][\p{Script=Latin}\s'’&.-]{2,80}?)\s+(?=[\p{Script=Han}])/u,
];

const STOP_TOKENS = new Set([
  'the',
  'a',
  'an',
  'with',
  'and',
  'for',
  'of',
  'to',
  'at',
  'on',
  'in',
  'it',
]);

/** A compound activity word splits here so "haircut" and "KidsCut" can meet. */
const TOKEN_SUFFIXES = ['time', 'cut'];

export interface BatchLine {
  id: string;
  kind: string;
  what: string;
  /** When the sweep queued the line. "today" in the text is this local day. */
  queuedAt: string;
  parentRequested: boolean;
}

export type BatchDropReason = 'past_event' | 'repeat_event';

export type BatchHoldReason = 'batch_cap' | 'past_event';

export interface ShapedBatch {
  /** Queue order. At most PROACTIVE_SEND_ITEM_CAP, with a parent-requested line taken first. */
  send: BatchLine[];
  drop: Array<{ id: string; reason: BatchDropReason }>;
  hold: Array<{ id: string; reason: BatchHoldReason }>;
}

interface Parsed {
  line: BatchLine;
  title: string;
  /** A title the line named. A note with no event in it is never the same event as another. */
  named: boolean;
  place: string | null;
  checkIn: boolean;
  past: boolean;
}

export function shapeProactiveBatch(input: {
  items: readonly BatchLine[];
  now: Date;
  timeZone: string;
}): ShapedBatch {
  const today = dayKeyOf(input.now, input.timeZone);
  const parsed = input.items.map((line) => parseLine(line, input.now, input.timeZone, today));
  const drop: ShapedBatch['drop'] = [];
  const heldPast: ShapedBatch['hold'] = [];
  const live: Parsed[] = [];
  for (const item of parsed) {
    if (!item.past || item.checkIn) {
      live.push(item);
      continue;
    }
    // A date reading is a guess. Dropping clears the text, so a line the parent
    // asked for waits instead of being thrown away.
    if (item.line.parentRequested) heldPast.push({ id: item.line.id, reason: 'past_event' });
    else drop.push({ id: item.line.id, reason: 'past_event' });
  }

  const survivors: Parsed[] = [];
  for (const cluster of clusters(live)) {
    const checks = cluster.filter((item) => item.checkIn);
    const notices = cluster.filter((item) => !item.checkIn);
    const keep = [best(checks), best(notices)].filter((item): item is Parsed => item !== null);
    const keepIds = new Set(keep.map((item) => item.line.id));
    for (const item of cluster) {
      if (keepIds.has(item.line.id)) survivors.push(item);
      else drop.push({ id: item.line.id, reason: 'repeat_event' });
    }
  }

  const capped = capSend(survivors);
  return {
    send: capped.send.map((item) => item.line),
    drop,
    hold: [
      ...heldPast,
      ...capped.hold.map((item) => ({ id: item.line.id, reason: 'batch_cap' as const })),
    ],
  };
}

/** Parent-requested lines take the seats. What is left goes to the newest of the rest. */
function capSend(survivors: readonly Parsed[]): { send: Parsed[]; hold: Parsed[] } {
  const alerts = survivors.filter((item) => ALERT_GROUP_KINDS.has(item.line.kind));
  const ranked = survivors
    .filter((item) => !ALERT_GROUP_KINDS.has(item.line.kind))
    .slice()
    .sort(byQueued);
  const requested = ranked.filter((item) => item.line.parentRequested);
  const rest = ranked.filter((item) => !item.line.parentRequested);
  const roomForRequested = Math.min(requested.length, PROACTIVE_SEND_ITEM_CAP);
  const sendRequested = requested.slice(requested.length - roomForRequested);
  const heldRequested = requested.slice(0, requested.length - roomForRequested);
  const room = PROACTIVE_SEND_ITEM_CAP - sendRequested.length;
  const sendRest = rest.slice(Math.max(0, rest.length - room));
  const heldRest = rest.slice(0, Math.max(0, rest.length - room));
  return {
    send: [...alerts, ...sendRequested, ...sendRest].sort(byQueued),
    hold: [...heldRequested, ...heldRest],
  };
}

/**
 * The form the Dec 7 bubble used five times: "Heads up, your Google Calendar …".
 * Two of those in one text is the stack. One, in its own bubble, is a reminder.
 */
export function stackedCalendarReminders(message: string): boolean {
  const paragraphs = message
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0);
  const echoes = paragraphs.filter((paragraph) =>
    /^\s*heads up,\s+your google calendar\b/i.test(paragraph),
  );
  return echoes.length >= 2;
}

/**
 * A combined note is short enough for one bubble: within the writer's own character
 * bound, and not a stack of calendar openers. One item is the line itself, which a
 * single-item send already delivers unchanged.
 */
export function combinedSendFits(message: string, itemCount: number): boolean {
  if (itemCount <= 1) return true;
  return message.length <= TEXT_CHARS && !stackedCalendarReminders(message);
}

/**
 * Why a writer's combined text cannot go out. One item is exempt from the length and
 * opener caps: that send is the line itself. A script the family does not read is never
 * exempt. Null means the text can be sent.
 */
export function sendShapeRefusal(
  message: string,
  itemCount: number,
  language: string | null | undefined,
): 'wrong_language' | 'stacked_openers' | 'over_length' | null {
  if (!draftInFamilyLanguage(message, language)) return 'wrong_language';
  if (itemCount <= 1) return null;
  if (stackedCalendarReminders(message)) return 'stacked_openers';
  if (message.length > TEXT_CHARS) return 'over_length';
  return null;
}

/**
 * Whether `text` is in the family's script. English and French are both Latin, so this
 * cannot tell them apart. It can tell the Chinese paragraph out of an English thread.
 * A link is not prose: Latin in a URL does not outvote the sentence.
 * An unknown tag is not a reason to hold.
 */
export function draftInFamilyLanguage(text: string, language: string | null | undefined): boolean {
  const expected = language ? expectedScript(language) : null;
  if (!expected) return true;
  const counts = scriptCounts(stripUrls(text));
  const max = Math.max(0, ...Object.values(counts));
  if (max === 0) return true;
  return counts[expected] === max;
}

function parseLine(line: BatchLine, now: Date, timeZone: string, today: string): Parsed {
  const days = eventDays(line.what, line.queuedAt, now, timeZone);
  const title = titleOf(line.what);
  return {
    line,
    title: title.title,
    named: title.named,
    place: placeOf(line.what),
    checkIn: CHECK_IN_KINDS.has(line.kind) || HOW_DID.test(line.what),
    past: days?.every((day) => day < today) === true,
  };
}

function eventDays(text: string, queuedAt: string, now: Date, timeZone: string): string[] | null {
  const prose = stripUrls(text);
  const explicit = explicitDayKeys(prose, queuedAt, now, timeZone);
  const relative = queuedAt ? relativeDayKeys(prose, queuedAt, timeZone, explicit.length > 0) : [];
  const days = [...new Set([...explicit, ...relative])];
  return days.length > 0 ? days : null;
}

/**
 * Sunday = 0, matching `WEEKDAYS`. Full names only: a short token like "sat" is too
 * easy to invent. French names are the same days.
 */
const WEEKDAY_SUN0: Readonly<Record<string, number>> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
  dimanche: 0,
  lundi: 1,
  mardi: 2,
  mercredi: 3,
  jeudi: 4,
  vendredi: 5,
  samedi: 6,
};

/**
 * Days the words name, measured from the queue day. "today" is that day. "this
 * Sunday", a bare "Sunday", and "dimanche" are the next one on or after that day, so
 * a Saturday's "this Sunday" is tomorrow. "weekend" is that Saturday and Sunday.
 * "next" is seven days after that. Once the line names a calendar date, a weekday is
 * a label for that date and is not another day.
 */
function relativeDayKeys(
  text: string,
  queuedAt: string,
  timeZone: string,
  dated: boolean,
): string[] {
  const anchor = dayKeyOf(queuedAt, timeZone);
  const keys = new Set<string>();
  for (const shift of relativeShifts(text)) keys.add(addDaysToKey(anchor, shift));
  if (dated) return [...keys];
  const words = foldedWords(text);
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? '';
    const which = laterWeek(words[i - 1] ?? '');
    if (word === 'weekend') {
      keys.add(weekdayAnchored(anchor, 6, which, timeZone));
      keys.add(weekdayAnchored(anchor, 0, which, timeZone));
      continue;
    }
    const index = WEEKDAY_SUN0[word];
    if (index === undefined) continue;
    keys.add(weekdayAnchored(anchor, index, which, timeZone));
  }
  return [...keys];
}

function laterWeek(prev: string): 'next' | 'onOrAfter' {
  return prev === 'next' || prev === 'prochain' ? 'next' : 'onOrAfter';
}

function weekdayAnchored(
  anchor: string,
  weekdaySun0: number,
  which: 'next' | 'onOrAfter',
  timeZone: string,
): string {
  const anchorDow = WEEKDAYS.indexOf(weekdayOf(anchor, timeZone));
  let delta = weekdaySun0 - anchorDow;
  if (delta < 0) delta += 7;
  const onOrAfter = addDaysToKey(anchor, delta);
  return which === 'next' ? addDaysToKey(onOrAfter, 7) : onOrAfter;
}

function relativeShifts(text: string): number[] {
  const shifts = new Set<number>();
  if (/\b(?:today|tonight|this morning|this afternoon|this evening)\b/i.test(text)) {
    shifts.add(0);
  }
  if (/\btomorrow(?:\s+(?:morning|afternoon|evening|night))?\b/i.test(text)) shifts.add(1);
  if (/\byesterday\b/i.test(text)) shifts.add(-1);
  if (/\baujourd['’]hui\b|\bce matin\b|\bce soir\b|\bcet apr[eè]s-midi\b/i.test(text)) {
    shifts.add(0);
  }
  if (/\bdemain\b/i.test(text)) shifts.add(1);
  if (/\bhier\b/i.test(text)) shifts.add(-1);
  if (/今天|今早|今晚|今晨/.test(text)) shifts.add(0);
  if (/明天/.test(text)) shifts.add(1);
  if (/昨天/.test(text)) shifts.add(-1);
  return [...shifts];
}

function titleOf(text: string): { title: string; named: boolean } {
  const flat = text.replace(/\s+/g, ' ').trim();
  for (const pattern of TITLE_PATTERNS) {
    const found = pattern.exec(flat);
    const title = found?.[1]?.trim();
    if (title) return { title, named: true };
  }
  return { title: flat.slice(0, 80), named: false };
}

function placeOf(text: string): string | null {
  const flat = text.replace(/\s+/g, ' ');
  // A clock is not a venue. "at 10 AM at the Gellert Centre" is the centre.
  for (const match of flat.matchAll(/\bat\s+/gi)) {
    const rest = flat.slice((match.index ?? 0) + match[0].length);
    if (/^\d/.test(rest)) continue;
    const raw = rest.split(/[,.;]/)[0]?.trim() ?? '';
    if (!raw || /^\d/.test(raw)) continue;
    return raw
      .replace(/^(?:the|a|an)\s+/i, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }
  return null;
}

function sameEvent(a: Parsed, b: Parsed): boolean {
  if (!a.named || !b.named) return false;
  const left = normalizeTitle(a.title);
  const right = normalizeTitle(b.title);
  if (!left || !right) return false;
  const titlesEqual = left === right;
  // Fuzzy only for check-ins. Two storytimes at two branches share words and are
  // not the same event; two haircut questions usually are.
  const fuzzy = a.checkIn && b.checkIn && fuzzySame(a.title, b.title);
  if (!titlesEqual && !fuzzy) return false;
  if (a.place && b.place && a.place !== b.place) return false;
  return true;
}

function normalizeTitle(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\u2019\u2018]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/^(?:the|a|an)\s+/, '')
    .replace(/^(?:\p{L}+)'s\s+/u, '');
}

function titleTokens(raw: string): Set<string> {
  const spaced = raw
    .normalize('NFKC')
    .replace(/[\u2019\u2018]/g, "'")
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  const lower = spaced
    .toLowerCase()
    .replace(/^(?:the|a|an)\s+/, '')
    .replace(/^(?:\p{L}+)'s\s+/u, '');
  const tokens = new Set<string>();
  for (const word of lower.match(/\p{L}[\p{L}\p{N}]*/gu) ?? []) {
    if (word.length < 3 || STOP_TOKENS.has(word)) continue;
    const suffix = TOKEN_SUFFIXES.find(
      (ending) => word.endsWith(ending) && word.length > ending.length + 2,
    );
    if (suffix) {
      tokens.add(word.slice(0, -suffix.length));
      tokens.add(suffix);
    } else {
      tokens.add(word);
    }
  }
  return tokens;
}

function fuzzySame(a: string, b: string): boolean {
  const left = titleTokens(a);
  const right = titleTokens(b);
  if (left.size === 0 || right.size === 0) return false;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  if (shared < 2) return false;
  const union = new Set([...left, ...right]).size;
  return shared / union >= 0.5;
}

function best(items: readonly Parsed[]): Parsed | null {
  return items.reduce<Parsed | null>((chosen, item) => {
    if (!chosen) return item;
    if (item.line.parentRequested !== chosen.line.parentRequested) {
      return item.line.parentRequested ? item : chosen;
    }
    if (item.line.queuedAt !== chosen.line.queuedAt) {
      return item.line.queuedAt > chosen.line.queuedAt ? item : chosen;
    }
    return item.line.what.length >= chosen.line.what.length ? item : chosen;
  }, null);
}

function byQueued(a: Parsed, b: Parsed): number {
  if (a.line.queuedAt !== b.line.queuedAt) return a.line.queuedAt < b.line.queuedAt ? -1 : 1;
  return a.line.id < b.line.id ? -1 : 1;
}

function clusters(items: readonly Parsed[]): Parsed[][] {
  const parent = items.map((_, index) => index);
  const find = (index: number): number => {
    let at = index;
    while (parent[at] !== at) at = parent[at] as number;
    return at;
  };
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const left = items[i];
      const right = items[j];
      if (left && right && sameEvent(left, right)) parent[find(j)] = find(i);
    }
  }
  const groups = new Map<number, Parsed[]>();
  items.forEach((item, index) => {
    const root = find(index);
    groups.set(root, [...(groups.get(root) ?? []), item]);
  });
  return [...groups.values()];
}

/** A link is not a date. `hasLinkShape` is the one link check (VIL-613). */
function stripUrls(text: string): string {
  return text
    .split(/(\s+)/)
    .map((part) => (part.trim().length > 0 && hasLinkShape(part) ? ' ' : part))
    .join('');
}

function foldedWords(text: string): string[] {
  return (
    text
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

let monthIndex: Map<string, number> | null = null;

function monthNames(): Map<string, number> {
  if (monthIndex) return monthIndex;
  const map = new Map<string, number>();
  for (const locale of ['en', 'en-CA', 'en-US', 'fr', 'fr-CA']) {
    for (let month = 0; month < 12; month++) {
      const date = new Date(Date.UTC(2026, month, 1));
      for (const width of ['long', 'short'] as const) {
        const name = new Intl.DateTimeFormat(locale, { month: width, timeZone: 'UTC' })
          .format(date)
          .normalize('NFD')
          .replace(/\p{M}/gu, '')
          .toLowerCase()
          .replace(/\.$/, '');
        if (name) map.set(name, month + 1);
      }
    }
  }
  const september = map.get('sep') ?? map.get('sept');
  if (september) {
    map.set('sep', september);
    map.set('sept', september);
  }
  monthIndex = map;
  return map;
}

/** A yearless slash date counts only this close to the day the line was queued. */
const SLASH_DATE_WINDOW_DAYS = 45;

function explicitDayKeys(text: string, queuedAt: string, now: Date, timeZone: string): string[] {
  const folded = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const names = monthNames();
  const words = foldedWords(folded);
  const queued = new Date(queuedAt);
  const anchor = queuedAt && !Number.isNaN(queued.getTime()) ? queued : now;
  const found: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? '';
    const month = names.get(word.replace(/\.$/, ''));
    if (month) {
      const day = dayNumberIn(words[i + 1] ?? '');
      if (day) {
        const key = closestDay(month, day, yearNumberIn(words[i + 2]), now, timeZone);
        if (key) found.push(key);
      }
      continue;
    }
    const day = dayNumberIn(word);
    const nextMonth = names.get((words[i + 1] ?? '').replace(/\.$/, ''));
    if (day && nextMonth) {
      const key = closestDay(nextMonth, day, yearNumberIn(words[i + 2]), now, timeZone);
      if (key) found.push(key);
    }
  }
  for (const match of folded.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    const key = `${match[1]}-${match[2]}-${match[3]}`;
    if (realDay(key, timeZone)) found.push(key);
  }
  // A year makes a slash pair a date. Without one, it counts only when that month
  // and day fall within 45 days of the queue day. A score or a ratio does not.
  for (const match of folded.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/g)) {
    const year = match[3] ? Number(match[3]) : null;
    const key = slashDay(Number(match[1]), Number(match[2]), year, anchor, timeZone);
    if (key) found.push(key);
  }
  for (const match of folded.matchAll(/(\d{4})年\s*(\d{1,2})月(\d{1,2})日/g)) {
    const key = closestDay(Number(match[2]), Number(match[3]), Number(match[1]), now, timeZone);
    if (key) found.push(key);
  }
  for (const match of folded.matchAll(/(?:^|[^年\d])(\d{1,2})月(\d{1,2})日/g)) {
    const key = closestDay(Number(match[1]), Number(match[2]), null, now, timeZone);
    if (key) found.push(key);
  }
  return [...new Set(found)];
}

function dayNumberIn(word: string): number | null {
  const match = /^(\d{1,2})(?:st|nd|rd|th)?$/i.exec(word);
  if (!match?.[1]) return null;
  const day = Number(match[1]);
  return day >= 1 && day <= 31 ? day : null;
}

function yearNumberIn(word: string | undefined): number | null {
  if (!word || !/^\d{4}$/.test(word)) return null;
  const year = Number(word);
  return year >= 1900 && year <= 2100 ? year : null;
}

function slashDay(
  month: number,
  day: number,
  year: number | null,
  queuedAt: Date,
  timeZone: string,
): string | null {
  const key = closestDay(month, day, year, queuedAt, timeZone);
  if (!key || year !== null) return key;
  const queueKey = dayKeyOf(queuedAt, timeZone);
  const distance = Math.abs(dayNumber(key) - dayNumber(queueKey));
  return distance <= SLASH_DATE_WINDOW_DAYS ? key : null;
}

function closestDay(
  month: number,
  day: number,
  year: number | null,
  now: Date,
  timeZone: string,
): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const today = dayKeyOf(now, timeZone);
  const thisYear = Number(today.slice(0, 4));
  const years = year === null ? [thisYear - 1, thisYear, thisYear + 1] : [year];
  let best: string | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of years) {
    const y = String(candidate).padStart(4, '0');
    const m = String(month).padStart(2, '0');
    const d = String(day).padStart(2, '0');
    const key = `${y}-${m}-${d}`;
    if (!realDay(key, timeZone)) continue;
    const distance = Math.abs(dayNumber(key) - dayNumber(today));
    if (distance < bestDistance) {
      bestDistance = distance;
      best = key;
    }
  }
  return best;
}

function realDay(key: string, timeZone: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
  try {
    return dayKeyOf(zonedLocalInstant(key, '12:00', timeZone), timeZone) === key;
  } catch {
    return false;
  }
}

function dayNumber(key: string): number {
  const [year, month, day] = key.split('-').map(Number);
  return Math.floor(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1) / 86_400_000);
}

const SCRIPT_COUNTS = {
  Han: /\p{Script=Han}/gu,
  Hangul: /\p{Script=Hangul}/gu,
  Hiragana: /\p{Script=Hiragana}/gu,
  Katakana: /\p{Script=Katakana}/gu,
  Cyrl: /\p{Script=Cyrillic}/gu,
  Arab: /\p{Script=Arabic}/gu,
  Hebr: /\p{Script=Hebrew}/gu,
  Latn: /\p{Script=Latin}/gu,
} as const;

function scriptCounts(text: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [script, pattern] of Object.entries(SCRIPT_COUNTS)) {
    counts[script] = text.match(pattern)?.length ?? 0;
  }
  const kana = (counts.Hiragana ?? 0) + (counts.Katakana ?? 0);
  if (kana > 0) {
    counts.Jpan = (counts.Han ?? 0) + kana;
    counts.Han = 0;
  }
  return counts;
}

function expectedScript(language: string): string | null {
  const tag = language.toLowerCase();
  if (tag === 'zh' || tag.startsWith('zh-')) return 'Han';
  if (tag === 'ja' || tag.startsWith('ja-')) return 'Jpan';
  if (tag === 'ko' || tag.startsWith('ko-')) return 'Hangul';
  const base = tag.split('-')[0] ?? tag;
  const latin = new Set(['en', 'fr', 'es', 'de', 'pt', 'it', 'nl', 'pl', 'sv', 'da', 'fi', 'ro']);
  if (latin.has(base)) return 'Latn';
  if (base === 'ru' || base === 'uk' || base === 'bg') return 'Cyrl';
  if (base === 'ar' || base === 'fa' || base === 'ur') return 'Arab';
  if (base === 'he') return 'Hebr';
  return null;
}
