/**
 * The signed-in founding checkout and the public join page. The join page
 * redirects a signed-in family here. Callers that text a link build the
 * absolute URL with appBaseUrl(); this file only names the path.
 */

type FoundingSearch = Record<string, string | string[] | undefined>;

/** Signed-in checkout, keeping attribution and a Stripe cancel. Never the preview secret. */
export function settingsFoundingHref(search: FoundingSearch = {}): string {
  const qs = new URLSearchParams();
  for (const [key, raw] of Object.entries(search)) {
    if (key === 'preview') continue;
    const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    if (value) qs.set(key, value);
  }
  const encoded = qs.toString();
  return encoded ? `/settings/founding?${encoded}` : '/settings/founding';
}

/** Ads new-visitor join. The page itself decides whether checkout is live. */
export function joinHref(): string {
  return '/join';
}
