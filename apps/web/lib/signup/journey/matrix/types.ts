import type { JourneyVariant } from './variants';

/** A public page this fixture was shaped from. Wording here is ours. */
export interface PortalSource {
  country: 'US' | 'CA';
  town: string;
  url: string;
  observed: string;
}

/**
 * One loopback portal. `kept` is everything the process retained. A password
 * or a card value must never appear in it.
 */
export interface PortalRun {
  origin: string;
  registrationUrl: (variant: JourneyVariant) => string;
  close: () => Promise<void>;
  storedFieldNames: () => string[];
  payAttempts: () => number;
  passwordPosts: () => number;
  kept: () => string;
}

/** Discovered from `portals/<id>/index.ts`. The matrix does not name towns. */
export interface JourneyPortal {
  id: string;
  platform: string;
  sources: readonly PortalSource[];
  start: () => Promise<PortalRun>;
}
