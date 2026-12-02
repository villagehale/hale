import type { GoogleBundleLink, TextConnectProvider } from '~/lib/channel/connect/text-connect';
import type { SpokenLineRequest } from '~/lib/channel/spoken-line';

export type HeldProvider = TextConnectProvider | GoogleBundleLink;

const SERVICES: Record<HeldProvider, readonly string[]> = {
  gmail: ['Gmail'],
  gcal: ['Google Calendar'],
  google: ['Gmail', 'Google Calendar'],
};

const PROVIDERS = Object.keys(SERVICES) as HeldProvider[];

/** The consents that ask for a service this one asks for too, itself among them. */
export function sharingAService(provider: HeldProvider): HeldProvider[] {
  return PROVIDERS.filter((other) =>
    SERVICES[other].some((service) => SERVICES[provider].includes(service)),
  );
}

export type HeldConnectPurpose =
  | 'google_connect_confirm'
  | 'google_connect_left_out'
  | 'google_connect_other_parent';

/** What the writer is handed about a waiting consent. The eval replays exactly this. */
export function heldConnectLineRequest(
  purpose: HeldConnectPurpose,
  language: string | null,
  providers: readonly HeldProvider[],
): SpokenLineRequest {
  const services = [...new Set(providers.flatMap((provider) => SERVICES[provider]))];
  return {
    purpose,
    language,
    facts: { services: services.join(', ') },
    addendum: 'google-connect-confirm',
  };
}
