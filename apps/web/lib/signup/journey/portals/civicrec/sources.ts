import type { PortalSource } from '../../matrix/types';

/**
 * Read-only. No account was created and nothing was submitted on these sites.
 * Both towns are in the US: a public Canadian CivicRec catalog was not part
 * of this fixture list.
 */
export const CIVICREC_SOURCES: readonly PortalSource[] = [
  {
    country: 'US',
    town: 'Kirkland, WA',
    url: 'https://secure.rec1.com/WA/city-of-kirkland/catalog',
    observed:
      'The catalog is on secure.rec1.com. The city tells parents to create an account, and the fee is due at registration. A full activity can offer a waitlist. Resident and non-resident rates differ. A waiver is emailed after registration, so this form does not ask for one before payment.',
  },
  {
    country: 'US',
    town: 'Palm Coast, FL',
    url: 'https://secure.rec1.com/FL/palm-coast-fl/catalog',
    observed:
      'The catalog page has filters, a cart, and checkout. Activity cards show a fee and whether registration is open. The list is filled in by the page script.',
  },
];
