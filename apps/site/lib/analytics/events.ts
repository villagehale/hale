/**
 * The acquisition-funnel event catalog and its privacy gate (hard rule #1).
 *
 * Nothing identifying may reach product analytics. The site is ANONYMOUS: no
 * identify, no autocapture, no session replay, no PostHog cookies (see
 * posthog-provider.tsx). Google Ads is a separate document-head tag for advertising
 * measurement, not this catalog.
 * Every event below is fired by hand from a named call site, and its properties are
 * coarse, non-identifying primitives. `buildEvent` is the single chokepoint every
 * capture goes through: it drops any property whose key looks identifying or whose
 * value is a non-primitive, so an accidental `{ email }` can never leave the client.
 * Pure + exported so the redaction is unit-tested.
 *
 * The funnel is one question — WHICH SOURCE PRODUCED A TEXT — so `source_code` and
 * `locale` are stamped on every event by the provider rather than by each call site;
 * a call site cannot override them (posthog-provider.tsx).
 */

export type AnalyticsEvent =
  // Retired. Kept in the union because the names are DATA — historical rows in
  // PostHog carry them — but nothing fires them any more; a new CTA must not reuse
  // one.
  //   *_cta_signin / _preview — the sign-up funnel F14 deleted.
  //   *_cta_text              — three names for one act (tapping through to the SMS
  //                             composer), which made "how many people texted us"
  //                             a three-query question. Replaced by cta_text_click
  //                             with a `cta_placement` property.
  | 'landing_cta_preview'
  | 'landing_cta_signin'
  | 'faq_cta_signin'
  | 'activities_cta_text'
  | 'answers_cta_text'
  | 'landing_cta_text'
  // Plus/Family waitlist form submitted (coarse event only — never the email).
  | 'waitlist_signup'
  // ── The messaging-first funnel ────────────────────────────────────────────
  // THE conversion: a tap on an `sms:` deep link, anywhere on the site.
  // `cta_placement` names which one (hero, header, faq, a reply chip…), so the
  // whole site is one funnel with a breakdown rather than one event per page.
  // NOTE for dashboards: the hero's placement was renamed mid-week during the
  // 2026-08 ad launch — historical rows carry `hero_chip` where current ones say
  // `hero`, so any query reading the hero's clicks must OR the two values.
  | 'cta_text_click'
  // A step BEFORE the conversion: an internal navigation to the /text chooser
  // (the header pill, the hero, the closing band). Deliberately NOT
  // cta_text_click — that event's contract is "a composer opened" and the funnel
  // dashboards read it that way; a nav click inside the site would silently
  // inflate it. Composer events fired from the chooser carry a coarse `channel`
  // property ('sms' today, 'amb' after the Apple Messages for Business swap).
  // DASHBOARD NOTES:
  //   1. 2026-08 chooser ship: placements `hero`/`closing`/`header` moved from
  //      cta_text_click to cta_message_click — the composer opened on /text.
  //   2. copy_number_click placements `hero`/`closing` went quiet the same day
  //      (the chip moved to the chooser, placement `text_entry`).
  //   3. VIL-385: on a phone those three doors open the composer again
  //      (cta_text_click, channel sms) after hydration. Desktop and the
  //      no-JS first paint stay cta_message_click to /text. A query that
  //      wants "tapped Text Hale" must read both events for those placements.
  | 'cta_message_click'
  // The desktop path to the same act — the number onto the clipboard, because
  // `sms:` is a silent no-op on a laptop. Counted separately: it is an intention
  // to text later, not a composer that opened.
  | 'copy_number_click'
  // Hale's contact card saved (/hale.vcf). The one thing a parent does on the
  // site that changes what every LATER Hale text looks like on their phone.
  | 'save_contact_click'
  // The /text entry page (VIL-240) — which physical spot actually starts
  // conversations. Attribution rides on the provider's `source_code`.
  | 'text_entry_viewed'
  // How far down the landing a reader got: 25/50/75/100, at most once per depth
  // per view. The only signal the page has about whether the scroll earns the
  // CTA at the bottom of it.
  | 'landing_scroll'
  // The same milestones on /pricing, any locale: 25/50/75/100, at most once per depth per
  // view (components/landing-scroll-analytics.tsx). Its own name so a pricing read never
  // counts as landing engagement. Added 2026-12-01 after the ad-funnel read.
  | 'pricing_scroll'
  // Holiday promo: a tap on a Plus or Max sale button, which opens Stripe
  // Checkout on this site. Properties: cta_placement, promo_phase
  // (black_friday / holiday), currency (CAD / USD), plan (plus / max). The promo's
  // Text Hale doors stay cta_text_click / cta_message_click with promo_* placements.
  | 'promo_cta_click'
  // The web funnel's first step after the landing: one per arrival on /pricing in any
  // locale (lib/analytics/funnel-views.ts). Carries the provider's attribution keys.
  | 'pricing_viewed'
  // What was tapped on /pricing, in any locale: a buy button or a Text Hale door (beside
  // its own event) or an FAQ row, with the words on it
  // (lib/analytics/pricing-tap.ts). It counts taps on that page. The funnel still reads
  // promo_cta_click, cta_text_click and cta_message_click, so never add the two.
  | 'pricing_tap'
  // A tap from a homepage (any locale) through to pricing (any locale), once per tap, on
  // whichever door. The ads' secondary signal: the same tap goes to Google Ads and Meta
  // (lib/analytics/homepage-pricing-click.ts). It says nothing of the page opening, which
  // is pricing_viewed. Dark unless HOMEPAGE_PRICING_CLICK_EVENT_ENABLED.
  | 'homepage_pricing_click'
  // The /pricing headline test (PRICING_HEADLINE_FLAG): this tab was shown its headline.
  // Once per assignment. Which one is on every event of the tab, stamped by the provider
  // (lib/analytics/pricing-headline.ts). Nothing fires it while the flag is off.
  | 'pricing_headline_exposed'
  // Server-only, from /api/checkout, after Stripe returns a session id.
  // Distinct id is the browser's when the click sent one and a session id.
  // Otherwise it is an fb_ fallback marked identity_fallback and is_internal.
  // Emits when the funnel flag is on, or when this site's web analytics flag
  // is already on. A bot or a datacenter city emits nothing.
  | 'checkout_started'
  // Cookieless count of the banner choice. Distinct id is the constant `consent`,
  // not a visitor. No cookie is set. Dark unless FUNNEL_ATTRIBUTION_ENABLED.
  | 'consent_choice';

/**
 * PostHog's own pageview. Not ours to name, but it goes through the same gate as
 * everything else so the funnel's base properties land on it too — a pageview with
 * no `source_code` is a visit nothing can be attributed to.
 */
export const PAGEVIEW = '$pageview';

/** Everything the site sends: the catalog plus the pageview. */
export type CapturedEvent = AnalyticsEvent | typeof PAGEVIEW;

/** A coarse, non-identifying property value. No objects, no arrays — only primitives. */
export type EventProperty = string | number | boolean;
export type EventProperties = Record<string, EventProperty>;

const ATTRIBUTION_PROPERTY_KEYS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'gclid',
  'fbclid',
  'msclkid',
  'source_code',
]);

const FORBIDDEN_KEY_FRAGMENTS = [
  'name',
  'email',
  'phone',
  'address',
  'dob',
  'birth',
  'child',
  'teen',
  'message',
  'content',
  'body',
  'text',
  'location',
  'lat',
  'lng',
  'postal',
  'ip',
  'token',
] as const;

function isForbiddenKey(key: string): boolean {
  const lower = key.toLowerCase();
  return FORBIDDEN_KEY_FRAGMENTS.some((fragment) => lower.includes(fragment));
}

function isCoarseValue(value: unknown): value is EventProperty {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

export interface BuiltEvent {
  event: CapturedEvent;
  properties: EventProperties;
}

export function buildEvent(
  event: CapturedEvent,
  properties: Record<string, unknown> = {},
): BuiltEvent {
  const safe: EventProperties = {};
  for (const [key, value] of Object.entries(properties)) {
    if (!ATTRIBUTION_PROPERTY_KEYS.has(key) && isForbiddenKey(key)) continue;
    if (!isCoarseValue(value)) continue;
    safe[key] = value;
  }
  return { event, properties: safe };
}
