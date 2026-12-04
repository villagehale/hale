import type { PortalSource } from '../../matrix/types';

/** Read-only. No account was created and nothing was submitted on these sites. */
export const RECDESK_SOURCES: readonly PortalSource[] = [
  {
    country: 'US',
    town: 'Tulsa, OK',
    url: 'https://tulsaparks.recdesk.com/Community/Program',
    observed:
      'The program list links to a detail page. That page shows the enrollment maximum, a resident fee, a non-resident fee, and a register link. Payment is the step that completes the registration.',
  },
  {
    country: 'CA',
    town: 'Penetanguishene, ON',
    url: 'https://top.recdesk.com/Community/Program',
    observed:
      'Community program list for Penetanguishene, Ontario. The table is drawn by a page script, and a row offers a register action once it has been drawn. This fixture still reads spots from the detail page.',
  },
];
