# Pricing on 1 January 2027

From `2027-01-01 00:00` America/Toronto, Hale sells only Family: CAD $129/yr or $15/mo, USD $99/yr or $12/mo. The clock is the switch. `PRICING_V2_ENABLED` does not have to be set for that sale. A trimmed `false` on `PRICING_V2_ENABLED` kills Family checkout and does not reopen Plus, Max, or the holiday promo.

`PLAN_V2_ENABLED` does not choose a price. Founding Family is not sold. Family+ stays hidden until Gate 1, including when `FAMILY_PLUS_ENABLED` is on after the cutoff.

## Checkout

Site `POST /api/checkout` before the cutoff keeps the holiday sale. `plan=family` is 404. From the cutoff, only `plan=family` sells. Monthly is `interval=monthly`. The charge is `STRIPE_PRICE_V2_FAMILY_{MONTHLY,ANNUAL}_{CAD,USD}`. A missing id is 501.

Signed-in `POST /api/billing/checkout` and join checkout follow the same clock. After the cutoff they sell Family monthly and annual. Plus, Max, promo, founding, and Family+ are refused.

`HOLIDAY_PROMO_ENABLED` stays required for the public sale, same as today.

## Display

`FAMILY_PRICE_DISPLAY` in `@hale/types` holds the four amounts. The site helper `familyCheckoutPath` builds `/api/checkout?plan=family` and, for monthly, adds `interval=monthly`.

Site, Plan, FAQ, llms.txt, JSON-LD, and share cards describe Family at those prices after the cutoff. SMS onboarding still does not quote a Hale price.

## Grants

A Family price grants stored `family`. While `MAX_ENTITLEMENTS_ENABLED` is off, that tier gets today's entitlements, the same as Free and Plus. The permanent comp family stays on `family` and keeps Max entitlements.

Existing Plus and Max subscriptions keep the price they already have. Renewals of those prices still grant.

## Kill

Set `PRICING_V2_ENABLED=false` on hale-web and on site, then redeploy both. After the cutoff that stops new Family checkouts. It does not bring the holiday sale back.
