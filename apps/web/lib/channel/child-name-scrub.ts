/**
 * Takes the household's child names out of text that is about to cross the border to
 * Anthropic's US web_search (rule #1). The intake search paths are chosen by the model's
 * read in any language (VIL-555), so this has to hold in every alphabet a family writes.
 *
 * Where a name starts and ends is {@link nameAnywhereSource}'s to say: 小明什么时候…, 带Emma去游泳
 * and Zoé all went to the search intact under a boundary of their own.
 *
 * A name that survives the scrub in a looser form (Zoe for Zoé) is a refusal, not a
 * search: the caller does not search and names the outcome.
 */

import { nameAnywhereSource } from '@hale/types';

export type ChildNameScrub = { ok: true; text: string } | { ok: false; refusal: 'names_a_child' };

function canonical(value: string): string {
  return value.normalize('NFKC').replace(/\p{Cf}/gu, '');
}

function folded(value: string): string {
  return canonical(value).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Stands where a name was until every name is out. Not a letter, or Emma小明Leo would become
 * the one word EmmaLeo; a noncharacter, so no text holds it and no normalisation changes it. */
const TAKEN_OUT = '\uFDD0';

function nameMatcher(name: string): RegExp {
  return new RegExp(nameAnywhereSource(name), 'giu');
}

/** Longest first, or はる would take the start of はるか and leave the rest in the search. */
function wantedNames(names: readonly string[]): string[] {
  return names
    .map((name) => canonical(name).trim())
    .filter((name) => name !== '')
    .sort((a, b) => b.length - a.length);
}

/** True when `text` holds any of `names` in any form this file reads as that name: in any
 * alphabet, without its accents, in any case. */
export function namesAChild(text: string, names: readonly string[]): boolean {
  const residue = folded(text);
  return wantedNames(names).some((name) => nameMatcher(folded(name)).test(residue));
}

export function scrubChildNames(text: string, names: readonly string[]): ChildNameScrub {
  const wanted = wantedNames(names);
  let out = canonical(text);
  for (const name of wanted) out = out.replace(nameMatcher(name), TAKEN_OUT);
  const scrubbed = out.replaceAll(TAKEN_OUT, '');
  if (namesAChild(out, wanted) || namesAChild(scrubbed, wanted))
    return { ok: false, refusal: 'names_a_child' };
  return { ok: true, text: scrubbed };
}
