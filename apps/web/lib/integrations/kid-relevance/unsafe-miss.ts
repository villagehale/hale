import type { KidRelevanceItem } from './skill-contract';

/**
 * Titles the founder-family eval showed a model will call `kid` when it should not
 * track them. This runs only while `FIRST_PASS_HYBRID_ENABLED` is on, and only on
 * the title and the sender. A place alone never matches. The flag-off judge has no
 * keyword list (REVIEW.md).
 */
export type UnsafeKidMiss =
  | { kind: 'due_prompt' }
  | { kind: 'bare_registration' }
  | { kind: 'bare_waitlist' }
  | { kind: 'kids_eat_free' }
  | { kind: 'kids_retail_promo' };

const BARE_TITLES: ReadonlyMap<string, UnsafeKidMiss['kind']> = new Map([
  ['registration confirmed', 'bare_registration'],
  ['waitlist spot', 'bare_waitlist'],
]);

const HEALTH =
  /\b(?:vaccines?|vaccinations?|immunizations?|immunisations?|checkups?|check ups?|flu shots?)\b/;
const DUE = /\b(?:due|overdue)\b|\bplease book\b|\bbook (?:your|a|an|the)\b|\btime to book\b/;
const EAT_FREE = /\b(?:kids|children) eat free\b/;
const PROMO =
  /\b(?:sale|clearance|coupon|promo|shop now|new arrivals|free shipping)\b|\b\d+(?: percent)? off\b/;
const RETAIL =
  /\b(?:kids clothes|kids clothing|childrens clothes|childrens clothing|kidswear|pajamas|pyjamas|gap kids|old navy|carters|childrens place|hanna andersson)\b/;

function fold(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/ +/g, ' ');
}

function duePrompt(text: string): boolean {
  const folded = fold(text);
  return HEALTH.test(folded) && DUE.test(folded);
}

/** A known miss, or null when the item is left to the model. */
export function knownUnsafeKidMiss(
  item: Pick<KidRelevanceItem, 'title' | 'place' | 'sender'>,
): UnsafeKidMiss | null {
  const title = fold(item.title);
  const sender = fold(item.sender ?? '');
  if (duePrompt(item.title) || (sender.length > 0 && duePrompt(item.sender ?? ''))) {
    return { kind: 'due_prompt' };
  }
  const bare = BARE_TITLES.get(title);
  if (bare) return { kind: bare };
  if (EAT_FREE.test(title) || (sender.length > 0 && EAT_FREE.test(sender))) {
    return { kind: 'kids_eat_free' };
  }
  const retailText = `${title} ${sender}`.trim();
  if (PROMO.test(retailText) && RETAIL.test(retailText)) return { kind: 'kids_retail_promo' };
  return null;
}
