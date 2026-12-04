import type { PortalSource } from '../../matrix/types';

/**
 * Read-only. No account was created and nothing was added to a cart.
 * Urbana, IL was the alternate if Montreal West could not be read. The
 * Montreal West store loaded, so Urbana is not a source here.
 */
export const AMILIA_SOURCES: readonly PortalSource[] = [
  {
    country: 'US',
    town: 'Boulder, CO',
    url: 'https://app.amilia.com/store/en/city-of-boulder/shop/programs',
    observed:
      'The store is titled Register. It shows a cart count, a login link, and program categories such as aquatics. Each category links to its own program page.',
  },
  {
    country: 'CA',
    town: 'Montreal West, QC',
    url: 'https://app.amilia.com/store/en/ville-de-montreal-ouest/shop/programs',
    observed:
      'The store is titled Programs and is offered in English and French. It shows a cart count, a login link, and program categories. Each category links to its own program page. The public list does not show checkout, so this fixture adds the cart hold, the email confirmation, and the postal step where the fee first appears.',
  },
];
