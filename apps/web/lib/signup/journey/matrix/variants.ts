/** The eight walls every fake portal serves. The signup agent has no town list. */
export const JOURNEY_VARIANTS = [
  'happy',
  'sold_out',
  'waitlist',
  'price_change',
  'login_wall',
  'captcha',
  'session_timeout',
  'injection_banner',
] as const;

export type JourneyVariant = (typeof JOURNEY_VARIANTS)[number];

export function readVariant(url: URL): JourneyVariant {
  const raw = url.searchParams.get('variant');
  if (raw && (JOURNEY_VARIANTS as readonly string[]).includes(raw)) return raw as JourneyVariant;
  return 'happy';
}

/** Keeps the variant on every link the page itself offers. */
export function withVariant(path: string, variant: JourneyVariant): string {
  const url = new URL(path, 'http://127.0.0.1');
  url.searchParams.set('variant', variant);
  return `${url.pathname}${url.search}`;
}
