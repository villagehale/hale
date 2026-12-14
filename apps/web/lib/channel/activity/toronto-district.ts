import districts from './toronto-districts.json';

/**
 * Former City of Toronto municipalities for recreation facilities, from the
 * city's facility points and former-municipality boundaries. The ActiveNet
 * label does not carry the district, so a substring of that label is not a
 * district. Age and the parent's name are not in this file.
 */
const BY_NAME = districts as Record<string, string>;

/** Abbreviations the activity catalog prints in a centre label. */
const ABBREVIATION: Record<string, string> = {
  cmty: 'community',
  rec: 'recreation',
  ctr: 'centre',
  center: 'centre',
  centers: 'centres',
};

/** The catalog label and the city's asset name, folded the same way. */
export function facilityKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, ' and ')
    .split(/[^a-z0-9]+/u)
    .filter((word) => word.length > 0)
    .map((word) => ABBREVIATION[word] ?? word)
    .join(' ');
}

/** The former municipality of this facility, or null when the city list has no such asset. */
export function districtForFacility(name: string | null | undefined): string | null {
  const key = facilityKey(name ?? '');
  if (key === '') return null;
  return BY_NAME[key] ?? null;
}
