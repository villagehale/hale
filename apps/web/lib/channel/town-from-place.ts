import { searchPlaceOf } from './off-domain/place';

/**
 * The city the postal tables name for this row, or null when they name none.
 *
 * A rural code that spans several towns is null until the parent names one of them.
 * A US ZIP is the table's city. The GTA hint is not read, and a missing city is
 * null — never a sentence about who is served.
 */
export async function townFromPlace(
  row: Parameters<typeof searchPlaceOf>[0],
): Promise<string | null> {
  const place = await searchPlaceOf(row);
  if (place.status !== 'known' || place.city === undefined) return null;
  return place.city;
}
