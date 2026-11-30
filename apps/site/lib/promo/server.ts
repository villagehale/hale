import { headers } from 'next/headers';
import type { Locale } from '~/i18n/routing';
import { type BlackFridayOffer, resolveBlackFridayFromSearch } from './black-friday';
import { type HolidayPromo, promoOverrides, resolveHolidayPromo } from './holiday';

type Search = Record<string, string | string[] | undefined>;

/**
 * The holiday promo for this request, in every locale. Copy is localized at
 * render time. Outside a request (unit renders) the geo header is absent and
 * CAD is used. The FAQ keeps French and Chinese on the list price itself.
 */
export async function requestHolidayPromo(
  _locale: Locale,
  searchParams?: Promise<Search> | Search,
): Promise<HolidayPromo | null> {
  let country: string | null = null;
  try {
    country = (await headers()).get('x-vercel-ip-country');
  } catch {
    country = null;
  }
  const search = searchParams ? await searchParams : undefined;
  return resolveHolidayPromo({ now: new Date(), country, overrides: promoOverrides(search) });
}

/**
 * The one-day price for this request, in every locale.
 * Null outside the window. Production ignores ?bf and ?bf_now.
 */
export async function requestBlackFridayOffer(
  _locale: Locale,
  searchParams?: Promise<Search> | Search,
): Promise<BlackFridayOffer | null> {
  let country: string | null = null;
  try {
    country = (await headers()).get('x-vercel-ip-country');
  } catch {
    country = null;
  }
  const search = searchParams ? await searchParams : undefined;
  // Preview only. promoOverrides returns {} in production, so ?promo_cc= cannot
  // change a live visitor's one-day price. The IP header is what Vercel sets.
  const countryOverride = promoOverrides(search).country;
  return resolveBlackFridayFromSearch({
    now: new Date(),
    country: countryOverride ?? country,
    search,
  });
}
