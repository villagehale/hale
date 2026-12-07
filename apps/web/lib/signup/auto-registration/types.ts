/** Platforms Hale can fill. `other` is a page we read that matched none of them. */
export const NAMED_PLATFORMS = [
  'activenet',
  'perfectmind',
  'civicrec',
  'recdesk',
  'amilia',
  'sportsplus',
] as const;

export type NamedPlatform = (typeof NAMED_PLATFORMS)[number];
export type Platform = NamedPlatform | 'other';
/** `unknown` is a page we did not read, or whose signals disagreed. It still auto-fills. */
export type DetectedPlatform = Platform | 'unknown';

export type RunKind = 'real_site' | 'guest_browse' | 'fake_portal';
export type ParentCountry = 'US' | 'CA';

/**
 * Country, region, city, and postal code, plus a street when the family has
 * given one. A street is never invented.
 */
export interface ParentAddress {
  country: ParentCountry | null;
  region: string | null;
  city: string | null;
  postalCode: string | null;
  street?: string | null;
}

export type CartOutcome = 'released' | 'not_offered' | 'failed' | 'not_attempted';

export interface DryRunRecord {
  platform: DetectedPlatform;
  town: string;
  /** Only exact `US` or `CA`. A spelled-out country does not count. */
  country: ParentCountry;
  kind: RunKind;
  passed: boolean;
  reason: string;
  /** The page we stopped on, when the parent finishes it themselves. */
  handoffUrl: string | null;
  cart: CartOutcome;
}
