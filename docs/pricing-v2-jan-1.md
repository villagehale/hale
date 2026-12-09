# Pricing on 1 January 2027

`PRICING_V2_ENABLED`, catalog key `pricing-v2`. Default off. Env-only. The exact bytes `true` arm it. `true\n` and `TRUE` stay off. A trimmed `false` (`false`, `FALSE`, `false` with a newline) is off. No PostHog flag. No Global Config item. Sync does not create it. `isEnabled('pricing-v2')` is that env word. `readPricingV2` is the request-time read.

`readPricingV2` stays off, `source: 'refused'`, while any of these is blank or whitespace:

- `STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD`
- `STRIPE_PRICE_V2_FAMILY_MONTHLY_USD`
- `STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD`
- `STRIPE_PRICE_V2_FAMILY_ANNUAL_USD`

Founding and Family+ ids are not required, and this reader does not sell them. `FAMILY_PLUS_ENABLED` is not part of the decision. A kill is `source: 'env-kill'`, not a refusal. The missing names are logged once per process as `pricing-v2 refused STRIPE_PRICE_V2_…`. The log and `GET /api/health` name presence only.

`PLAN_V2_ENABLED` does not read this flag and does not change a price, a checkout, or a grant. The 15 December flip leaves this unset. See `docs/plan-v2-flip.md`.

## Checkout after 1 January

`resolveCheckoutPrice` (`apps/web/lib/billing/prices.ts`) and `selectDirectCheckoutPrice` (`apps/site/lib/billing/direct-checkout.ts`) keep selling the Holiday Sale promo price ids after `2027-01-01 00:00` America/Toronto while `PRICING_V2_ENABLED` is off or refused. A missing promo id is unavailable. They do not select Plus or Max list ids because the date passed. Those two functions do not read the pricing flag. The web checkout routes do, and they are what leave the holiday path.

The marketing site and the Plan page may still paint list prices after that instant. That paint is unchanged. The charge from these two selectors is still the promo id.

`apps/site` `/api/checkout` does not read `readPricingV2`. It keeps creating a holiday session, including after 1 January, until a later change moves that route and the `/pricing` page together. Noah and Sloane own the page, the layout, the CSS, and the copy. A product change does not edit them. Do not set `PRICING_V2_ENABLED` until Barton's Family amount is chosen and that page ships in the same deploy. A holiday session created while the flag is on is `refund_ready` and the plan is not granted.

## Prices

Four Stripe Prices on the product Hale Family. Monthly and annual. CAD and USD. No trial. No first-year phase. The amount is TBD.

Stripe Prices are immutable. The cents in `PLAN_V2_PRICE_SPECS` (C$15 and C$129, US$12 and US$99, and the founding C$59 and US$39) are the old proposal. Do not reuse those Price ids unless Barton picks those amounts. A new amount is a new Price and a new env value.

Free has no Price.

Leave `STRIPE_PRICE_V2_FOUNDING_FAMILY_*` and `STRIPE_PRICE_V2_FAMILY_PLUS_*` unset for this switch. Leave `FAMILY_PLUS_ENABLED` unset. Do not claim `families.founding_number` on 1 January.

## Subscribers already on Plus or Max

They stay on the subscription they have. A promo or Black Friday price keeps its first-year schedule and then the list price that schedule already names. Do not migrate them. Do not drop their price ids from the grant map, the first-year schedule, or the promo lockdown keep-alive set.

A renewal of an old price still grants while this flag is on. A new checkout, a new subscription, or a `subscription_create` invoice whose price is not a v2 price is `refund_ready`: the plan is not granted, #ops is paged, and nothing is refunded automatically.

## Order

1. Barton names the Family amount.
2. Create the four Prices once. Test mode first.
3. Set the four env vars on hale-web and on site. Deploy. `GET /api/health` `pricingV2.ready` is true. The body is booleans only. It does not include a price id. `ready` is presence, not the switch. Leave `PRICING_V2_ENABLED` unset, so checkout stays on the holiday promo ids. The date does not move it to list prices.
4. Noah and Sloane ship the `/pricing` page that sells Family, in the same deploy that sets `PRICING_V2_ENABLED` to the exact bytes `true` on both projects. The card and the Stripe Price have to match. Until `apps/site` `/api/checkout` follows `readPricingV2`, do not turn the flag on: the site would still create a holiday session, and hale-web would mark that new payment `refund_ready` and not grant the plan.
5. Expire open Checkout Sessions before that deploy, or accept `refund_ready` pages for a promo payment already in flight.

## Kill

`PRICING_V2_ENABLED=false` on hale-web and on site, then redeploy both. `false`, `FALSE`, and `false` with a newline all kill. Checkout and grants return to the holiday path. `PLAN_V2_ENABLED` stays whatever the 15 December flip set.

## What this code does today

`POST /api/billing/checkout`, `POST /api/promo/join/checkout`, and `applyStripeBillingEvent` call `readPricingV2`. Off, or refused, they stay on the holiday path. On, with all four ids present, those two routes sell Family through the existing v2 checkout, and the webhook requires a v2 price on a new charge.

The site selector does not call this reader. It also no longer switches to list prices on 1 January. That gap is the section above.

`MAX_ENTITLEMENTS_ENABLED` stays off until Free and Family limits are decided. The portal still labels the stored `family` tier as Max until that label changes. Neither is this switch.
