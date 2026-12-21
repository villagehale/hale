import { linkRef } from './activity-links';

/**
 * A model instruction, the same class as a rejected last attempt. It is not
 * parent copy. The parent has not heard the draft it names.
 */
export const FIND_REASONING_REJECTION = [
  'That reply was your own search talk, and the parent has not heard it.',
  'Write the finds you were handed, or say plainly that nothing fits and what you will do next.',
  'Do not narrate the search.',
].join(' ');

/** A program this turn's search handed over. `url` is null when the page was not read. */
export interface NamedFind {
  title: string;
  url: string | null;
}

/** Same floor as a registration-page stamp: a shorter string is not a program name. */
const MIN_TITLE = 6;

/**
 * True when the draft contains a program title this turn handed over.
 * The needle is that title, not a list of intent words.
 */
export function draftNamesHandedFind(draft: string, titles: readonly string[]): boolean {
  const text = draft.toLowerCase();
  for (const title of titles) {
    const needle = title.trim().toLowerCase();
    if (needle.length < MIN_TITLE) continue;
    if (text.includes(needle)) return true;
  }
  return false;
}

/**
 * Cite the page of a named find the draft has not already cited, so
 * {@link attachLinks} can append it. A title shorter than {@link MIN_TITLE}
 * is left alone. A draft that does not name the program is left alone.
 */
export function citeNamedFinds(draft: string, finds: readonly NamedFind[]): string {
  let text = draft;
  for (const find of finds) {
    const title = find.title.trim();
    if (!find.url || title.length < MIN_TITLE) continue;
    if (!text.toLowerCase().includes(title.toLowerCase())) continue;
    const ref = linkRef(find.url);
    if (text.toLowerCase().includes(ref)) continue;
    text = `${text} [${ref}]`;
  }
  return text;
}
