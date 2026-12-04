import type { PortalSource } from '../../matrix/types';

/**
 * Read-only. No account was created and nothing was submitted.
 * Both towns are in the US. The fixture uses one redirect for both: a town
 * host sends the browser to a different platform host.
 */
export const SPORTSPLUS_SOURCES: readonly PortalSource[] = [
  {
    country: 'US',
    town: 'Mullica Township, NJ',
    url: 'https://sportsplus.app/public/6673',
    observed:
      'Opening the SportsPlus address lands on mullicatownshiprec.playsports.plus. The program list has filters, View Details, Register, and Open.',
  },
  {
    country: 'US',
    town: 'Colorado City, CO',
    url: 'https://cocityparksandrec.colorado.gov/registration-info',
    observed:
      'The parks site says its link directs parents to the SportsPlus registration page, and it links to sportsplus.app/public/5925. A parent account is required. Swim and sports registrations live on that platform.',
  },
];
