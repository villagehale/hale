import type { EventProperties } from './events';

const DOOR = '[data-cta]';
const FAQ_ROW = 'details.hs-acc > summary';
const LABEL_MAX = 80;

/**
 * The named parts of /pricing a tap is counted on: a buy button or a "Text Hale" door
 * (whatever carries `data-cta`), and an FAQ row. Anything else is null. The label is the
 * site's own words on that element, never something a visitor typed.
 */
export function pricingTap(target: EventTarget | null): EventProperties | null {
  if (!(target instanceof Element)) return null;
  const element = target.closest<HTMLElement>(`${DOOR}, ${FAQ_ROW}`);
  if (!element) return null;
  const label = (element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, LABEL_MAX);
  if (element.matches(FAQ_ROW)) {
    const row = element.parentElement as HTMLDetailsElement;
    // The click comes before the row moves.
    return { tap: 'faq', cta_label: label, faq_id: row.id, opens: !row.open };
  }
  const { cta = '', ctaPlacement = '' } = element.dataset;
  return { tap: cta, cta_label: label, cta_placement: ctaPlacement };
}
