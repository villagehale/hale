/**
 * VIL-560 · one mark for untrusted email, calendar and web content in a prompt.
 *
 * Spotlighting: an untrusted field at a wired call site enters the prompt wrapped the
 * same way, so the model can tell data from instructions. Not every prompt is wired
 * yet (VIL-560). Callers pass `enabled` from `isEnabled('untrusted-field-marking')`.
 * Off, the value is returned unchanged, so a dark flag does not re-key a cached prompt.
 */

export type UntrustedSource = 'email' | 'calendar' | 'web' | 'other';

/**
 * ASCII `<` and what a model could read as it: angle brackets and ornaments, the invisible
 * tag-block `<`, and the look-alikes U+02C2 and U+1438. A character that decomposes to one
 * of these (full-width, small and vertical forms, U+226E) is caught by its NFKD form.
 * Not `«`, which is ordinary French punctuation and folds to none of these.
 */
const TAG_OPENERS = new Set(
  '<\u2039\u3008\u300A\u27E8\u27EA\u276C\u276E\u2770\u2991\u29FC\u{E003C}\u02C2\u1438',
);
const MAY_OPEN_TAG = /[<\u0080-\u{10FFFF}]/gu;
const ESCAPED_OPENER = '&lt;';

function opensTag(character: string): boolean {
  return [...character.normalize('NFKD')].some((folded) => TAG_OPENERS.has(folded));
}

/**
 * Every character that could open a tag becomes `&lt;`, so a value holds no tag and so no
 * closer, in any spelling. Nothing else changes: `&` stays, so "Parks & Rec" never comes
 * back as `&amp;`.
 */
export function escapeTagOpeners(value: string): string {
  return value.replace(MAY_OPEN_TAG, (character) =>
    opensTag(character) ? ESCAPED_OPENER : character,
  );
}

/** An escaped `<` or `>`, named or numeric, escaped once or many times over (`&amp;lt;`). */
const ESCAPED_BRACKET = /&(?:(?:amp|#0*38|#x0*26);)*(?:(lt|#0*60|#x0*3c)|gt|#0*62|#x0*3e);/gi;

const NOTHING_AS_WRITTEN: ReadonlySet<string> = new Set();

function unescapeBrackets(text: string, asWritten = NOTHING_AS_WRITTEN): string {
  return text.replace(ESCAPED_BRACKET, (escaped: string, opener?: string) => {
    if (asWritten.has(escaped)) return escaped;
    return opener === undefined ? '>' : '<';
  });
}

/** What stands for a character of the mark's own tags, after NFKD. */
const MARK_SPELLING = new Map([
  ...[...'\u203A\u3009\u300B\u27E9\u27EB\u276D\u276F\u2771\u2992\u29FD\u02C3\u1433'].map(
    (character): [string, string] => [character, '>'],
  ),
  ['\u2044', '/'],
  ['\u2215', '/'],
  ['\u201C', '"'],
  ['\u201D', '"'],
  ['\u2018', "'"],
  ['\u2019', "'"],
]);
/** Not seen by a reader, and markdown a text is flattened of after the undo. */
const UNSEEN = /[\p{Cf}\p{Cc}\p{M}\u115F\u1160\u3164\uFFA0\u2800`*]/u;

function foldCharacter(character: string): string {
  if (opensTag(character)) return '<';
  if (/\s/u.test(character)) return ' ';
  return [...character.normalize('NFKD')]
    .filter((folded) => !UNSEEN.test(folded))
    .map((folded) => MARK_SPELLING.get(folded) ?? folded.toLowerCase())
    .join('');
}

/** A character written as an entity, escaped once or many times over, in the place it sits. */
const ENTITY =
  /&(?:(?:amp|#0*38|#x0*26);)*(?:(quot|apos|sol|equals|nbsp)|#0*(\d{1,7})|#x0*([\da-f]{1,6}));/iy;
const NAMED_CHARACTERS: Readonly<Record<string, string>> = {
  quot: '"',
  apos: "'",
  sol: '/',
  equals: '=',
  nbsp: ' ',
};
const LAST_CODE_POINT = 0x10ffff;

/** The entity at `at` as its character, or null. Not a bracket: what `unescapeBrackets` left
 * escaped is the parent's own. */
function entityAt(text: string, at: number): { character: string; length: number } | null {
  ENTITY.lastIndex = at;
  const entity = ENTITY.exec(text);
  if (entity === null) return null;
  const [written, name, decimal, hex] = entity;
  if (name !== undefined) {
    return { character: NAMED_CHARACTERS[name.toLowerCase()] as string, length: written.length };
  }
  const point = decimal === undefined ? Number.parseInt(hex as string, 16) : Number(decimal);
  if (point > LAST_CODE_POINT) return null;
  const character = String.fromCodePoint(point);
  return character === '<' || character === '>' ? null : { character, length: written.length };
}

/**
 * The mark's own tags, read off the folded text: a closer in any form, and an opener up to the
 * end of its attributes, closed or not. An opener spaced from its bracket must close or hold
 * an attribute, so "x < untrusted sources" is not one.
 */
const MARK_NAME = `${[...'untrusted'].join(' *')}(?:_email_body)?(?![a-z0-9_])`;
/** One way to read each separator, or a long run of attributes backtracks without end. */
const ATTRIBUTE_NAME = '(?: +|(?<=["\'])(?:, *)?(?! ))[a-z_:][a-z0-9_:.-]*';
const ATTRIBUTE_VALUE = `(?:\\\\*"[^"<>]*"|\\\\*'[^'<>]*'|[^ "'<>]+)`;
const VALUED_ATTRIBUTE = `${ATTRIBUTE_NAME} *= *${ATTRIBUTE_VALUE}`;
const TAG_END = '[\\\\/ ]*>';
const MARK_TAG = new RegExp(
  `< *([\\\\/][\\\\/ ]*)${MARK_NAME}(?:${VALUED_ATTRIBUTE})*(?:${TAG_END})?` +
    `|<(?:${MARK_NAME}| +${MARK_NAME}(?=${TAG_END}|${ATTRIBUTE_NAME} *=))` +
    `(?:(?:${ATTRIBUTE_NAME}(?: *= *${ATTRIBUTE_VALUE})?)*${TAG_END}|(?:${VALUED_ATTRIBUTE})*)`,
  'g',
);

const CLOSES_A_PHRASE = /^["'\u201D\u2019\u00BB)\]},.;:!?]+(?:\s|$)/u;
/** What builds a host, a path or an address between two words, and what hides beside it. */
const LINK_JOINT =
  '[./:@\\\\\\u3002\\uFF0E\\uFF61\\uFE52\\u00B7\\u2027\\u30FB\\uFF65\\u2024\\uFF0F\\uFF1A\\uFF20\\p{Cf}\\p{Cc}\\p{M}\\u115F\\u1160\\u3164\\uFFA0\\u2800`*]';
const ONE_LINK_JOINT = new RegExp(LINK_JOINT, 'u');
const LINK_JOINTS_AT_START = new RegExp(`^${LINK_JOINT}+`, 'u');
const LINKED_WORD = new RegExp(`[\\p{L}\\p{N}]${LINK_JOINT}+[\\p{L}\\p{N}]`, 'u');

/** Where the run of `belongs` at the end of `text` starts. Walked from the end: a regex tried
 * from every start is quadratic on text a stranger wrote. */
function startOfEnd(text: string, belongs: RegExp): number {
  let at = text.length;
  while (at > 0) {
    const size = (text.codePointAt(at - 2) ?? 0) > 0xffff ? 2 : 1;
    if (!belongs.test(text.slice(at - size, at))) break;
    at -= size;
  }
  return at;
}

/** Two ends that met at a tag. A word a tag had split reads whole again, so a name check sees
 * it. A host or an address does not: its joint goes and a space stays, because a later tidy
 * of "evil .com" would close it up after the link check. */
function closeUp(before: string, after: string): string {
  if (!/\S/u.test(before.slice(-1)) || !/^\S/u.test(after) || CLOSES_A_PHRASE.test(after)) {
    return before + after;
  }
  const head = before.slice(0, startOfEnd(before, ONE_LINK_JOINT));
  const tail = after.replace(LINK_JOINTS_AT_START, '');
  const word = `${head.slice(startOfEnd(head, /\S/u))}${/^\S*/u.exec(tail)?.[0] ?? ''}`;
  const whole = head === before && tail === after && !LINKED_WORD.test(word);
  return whole ? before + after : `${head} ${tail}`;
}

type Join = (before: string, after: string) => string;

/** Every tag of the mark taken out, with the space the mark pads its value with. */
function dropMarkTags(text: string, join: Join): string {
  let folded = '';
  const starts: number[] = [];
  const ends: number[] = [];
  for (let at = 0; at < text.length; ) {
    const entity = text[at] === '&' ? entityAt(text, at) : null;
    const character = entity?.character ?? String.fromCodePoint(text.codePointAt(at) as number);
    const end = at + (entity?.length ?? character.length);
    for (const unit of foldCharacter(character)) {
      folded += unit;
      for (let i = 0; i < unit.length; i += 1) {
        starts.push(at);
        ends.push(end);
      }
    }
    at = end;
  }
  let out = text;
  for (const tag of [...folded.matchAll(MARK_TAG)].reverse()) {
    const start = starts[tag.index] as number;
    const end = ends[tag.index + tag[0].length - 1] as number;
    const closes = tag[1] !== undefined;
    const before = closes ? out.slice(0, start).replace(/ $/, '') : out.slice(0, start);
    const after = closes ? out.slice(end) : out.slice(end).replace(/^ /, '');
    out = join(before, after);
  }
  return out;
}

/** Until nothing is left to undo: a tag taken out can leave an escape or a tag behind. */
function plainText(text: string, asWritten: ReadonlySet<string>, join: Join = closeUp): string {
  let plain = text;
  for (;;) {
    const once = dropMarkTags(unescapeBrackets(plain, asWritten), join);
    if (once === plain) return plain;
    plain = once;
  }
}

function plainValue(value: unknown, asWritten: ReadonlySet<string>): unknown {
  if (typeof value === 'string') return plainText(value, asWritten);
  if (Array.isArray(value)) return value.map((item) => plainValue(item, asWritten));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      plainText(key, asWritten),
      plainValue(item, asWritten),
    ]),
  );
}

/**
 * The form a gate compares a model's copy and its source in. The model read `&lt;` for `<`
 * and every look-alike, so it may hand back either: both sides take the one spelling `<`.
 */
export function comparableToMarked(enabled: boolean, text: string): string {
  return enabled ? unescapeBrackets(escapeTagOpeners(text)) : text;
}

/**
 * The one way out of a marked prompt: a model's answer with the escape undone and the mark's
 * tags taken out of every string. Run it on the answer BEFORE any gate reads it, so a link
 * or name check sees what is sent. `asWritten` is what the parent wrote themselves: an escape
 * they typed is theirs, not the mark's, and stays in the spelling they typed.
 */
export function withoutMark<T>(enabled: boolean, answer: T, asWritten: readonly string[] = []): T {
  if (!enabled) return answer;
  const theirs = new Set(asWritten.flatMap((text) => text.match(ESCAPED_BRACKET) ?? []));
  return plainValue(answer, theirs) as T;
}

const asOneWord: Join = (before, after) => before + after;

/**
 * Every way a copy of `text` can read once the mark is undone in the answer, for a gate that
 * must know what a marked source gave. Each undo is read with the ends at a tag closed up and
 * with them joined: what `closeUp` does hangs on the words around a tag, which a copy changes.
 */
export function readingsOfMarked(text: string): string[] {
  const seen = comparableToMarked(true, text);
  const undone = [text, seen].flatMap((spelling) =>
    [closeUp, asOneWord].map((join) => plainText(spelling, NOTHING_AS_WRITTEN, join)),
  );
  return [...new Set([text, seen, ...undone])];
}

/** Quotes, brackets and newlines in a field name must not end the attribute or the tag. */
function escapeField(field: string): string {
  return field
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\r', ' ')
    .replaceAll('\n', ' ');
}

/** Maps where a row came from (`events.source`), so a label never comes from content. */
export function untrustedSourceFor(origin: string): UntrustedSource {
  switch (origin) {
    case 'gmail':
    case 'email':
      return 'email';
    case 'gcal':
    case 'calendar':
      return 'calendar';
    case 'web':
    case 'page':
    case 'pdf':
      return 'web';
    default:
      return 'other';
  }
}

/**
 * A space, not a newline, around the value. In a JSON-encoded prompt a newline becomes a
 * literal `\n`, and its `n` removes the word boundary the telemetry scrubbers need to
 * catch an address or phone number at the start of the value.
 */
export function markUntrusted(source: UntrustedSource, field: string, value: string): string {
  return `<untrusted source="${source}" field="${escapeField(field)}"> ${escapeTagOpeners(value)} </untrusted>`;
}

/** The bytes a prompt should carry: marked when the flag is on, unchanged when it is off. */
export function presentUntrusted(
  enabled: boolean,
  source: UntrustedSource,
  field: string,
  value: string,
): string {
  return enabled ? markUntrusted(source, field, value) : value;
}

/** One mark around a JSON-able value, so its keys sit inside the mark with its strings. */
export function presentUntrustedJson(
  enabled: boolean,
  source: UntrustedSource,
  field: string,
  value: unknown,
): unknown {
  return enabled ? markUntrusted(source, field, JSON.stringify(value)) : value;
}
