import { SHARED_SIGNUP_PLATFORMS } from './plan/towns';

/** Case, width and spacing aside: what a copied quote is compared on. */
export function foldWords(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** True when `quote` is the parent's own words, copied. A model cannot invent a quote. */
export function quotesParent(parentWords: string, quote: string | null): boolean {
  if (quote === null) return false;
  const q = foldWords(quote);
  return q.length > 0 && foldWords(parentWords).includes(q);
}

const WORD = /[\p{L}\p{N}]+/gu;
/** A shorter word (`gym`, `art`, `the`, `anc`, `app`) is too common to name a program alone. */
const MIN_NAME_WORD = 4;
/** Unicode word boundaries, used only on a run of a script written without spaces. */
const WORD_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'word' });
/** Scripts written with no space between words. Other scripts keep the letter-run split. */
const UNSPACED_SCRIPT =
  /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Thai}|\p{Script=Lao}|\p{Script=Khmer}|\p{Script=Myanmar}/u;

/**
 * The whole words of `text`, folded, in order. Used by naming, which treats an unspaced
 * script as one word so a name fails closed unless it is written whole and set off.
 */
function words(text: string): string[] {
  return foldWords(text).match(WORD) ?? [];
}

/**
 * The whole words of a copied quote, folded, in order. A run with no unspaced-script
 * letter stays the old letter-and-digit token, so `don't`, `9.50` and `ok_go` split as
 * they always did. A run of Han, Hiragana, Katakana, Thai, Lao, Khmer or Myanmar is
 * split by Unicode word segmentation, so a copied prefix of an unspaced sentence is
 * still whole words of what the parent wrote.
 */
function quotedWords(text: string): string[] {
  const out: string[] = [];
  for (const run of foldWords(text).match(WORD) ?? []) {
    if (!UNSPACED_SCRIPT.test(run)) {
      out.push(run);
      continue;
    }
    for (const part of WORD_SEGMENTER.segment(run)) {
      if (part.isWordLike) out.push(part.segment);
    }
  }
  return out;
}

function isLongWord(word: string): boolean {
  return [...word].length >= MIN_NAME_WORD;
}

/**
 * The labels of a registration site's host that name its provider. The top-level label
 * goes, then every label too short to name anything (`www`, `on` in `.on.ca`, `co`, `apm`);
 * the next label in is the registrable name. On a shared platform that name is the
 * platform's, so the provider is named by a subdomain instead (`cityofkingston` in
 * `cityofkingston.perfectmind.com`). Elsewhere a subdomain is a section of the provider's
 * own site (`register`, `booking`), and only the registrable name names it.
 */
function providerLabels(host: string): string[] {
  const labels = host.toLowerCase().split('.').filter(Boolean).slice(0, -1);
  const at = labels.findLastIndex(isLongWord);
  const registrable = labels[at];
  if (registrable === undefined) return [];
  return SHARED_SIGNUP_PLATFORMS.includes(registrable) ? labels.slice(0, at) : [registrable];
}

/** `run`'s words appear in `said` one after another, in order. */
function containsRun(said: readonly string[], run: readonly string[]): boolean {
  return said.some((_, start) => run.every((word, i) => said[start + i] === word));
}

/** True when `quote` is whole words of the parent's, copied in order: never part of one. */
export function quotesParentWords(parentWords: string, quote: string): boolean {
  const run = quotedWords(quote);
  return run.length > 0 && containsRun(quotedWords(parentWords), run);
}

/**
 * A name is named by one of its words of four letters or more, written whole. A name made
 * only of shorter words (`Art & Me`) is named by all of them, written in order.
 */
function nameWritten(name: readonly string[], said: readonly string[]): boolean {
  const long = name.filter(isLongWord);
  if (long.length > 0) return long.some((word) => said.includes(word));
  return name.length >= 2 && containsRun(said, name);
}

/**
 * True when `text` names the program by its public name, or its site's provider, in whole
 * words: never a fragment of a word (`anc` in cancel, `app` in happy), never the platform a
 * site is hosted on, never a section of a site (`register`). Shape only: what the words
 * mean is the model's to read. `activity` is untrusted page text: clean it before it gets
 * here.
 *
 * Letters written with no space between them (Chinese, Japanese, Thai) are one word, so
 * such a name is named only when it is written whole and set off on its own: 游泳 never
 * names 儿童游泳课, and a name in another script than the label's names nothing. That
 * fails closed: the ask is not moved, and Hale asks which one the parent means.
 */
export function namesFacts(
  text: string,
  facts: { activity: string | null; host: string },
): boolean {
  const said = words(text);
  const names = [facts.activity ?? '', ...providerLabels(facts.host)].map(words);
  return names.some((name) => nameWritten(name, said));
}
