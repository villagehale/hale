# plan_v2 flip

`PLAN_V2_ENABLED`, catalog key `plan-v2`, default off. Noah flips it on Tuesday 15 December 2026 at about 9:00 AM ET. The feature freeze is Saturday 12 December. The date fallback on the epic is Thursday 17 December. This page is the pre-flip checklist, the flip, and the read-only checks, plus the kill rule.

This flip is positioning and product. It does not change a price, a checkout SKU, or a grant. Holiday Sale Plus and Max stay the checkout while `PRICING_V2_ENABLED` is off, including after 1 January. The date does not switch those checkouts to list prices. The price switch is `PRICING_V2_ENABLED`. It stays unset. The 1 January steps are `docs/pricing-v2-jan-1.md`.

Sloane reviews this page before the Monday 14 December go/no-go. Prod stays off until Noah flips it. No PostHog change. No secret goes in this page, in the ticket, or in a log.

## Mechanism

Both apps read one boolean at request time. Production has no Global Config store, so the 15 December flip is the env: `PLAN_V2_ENABLED` set to the exact bytes `true` on `hale-web` and on `site`, then a deploy of both. There is no third deploy.

`GLOBAL_CONFIG` is the connection string for Vercel Global Config, the product formerly called Edge Config. The reader also accepts `EDGE_CONFIG` when `GLOBAL_CONFIG` is unset. Vercel writes that string when a store is connected to a project environment. The two shapes the reader accepts are `https://global-config.vercel.com/ecfg_<id>?token=<token>` (host `edge-config.vercel.com` is the other one) and `edge-config:id=ecfg_<id>&token=<token>`. The id must match `ecfg_` plus letters and digits. The token is sent as `Authorization: Bearer`, never on the URL and never in a log. The read is a `GET` of `/item/plan-v2?version=1` on that host only, with `cache: 'no-store'`. The item must be the JSON boolean `true` or `false`. The string `"true"` does not count. A missing item, a non-boolean, a bad connection string, or a failed read is off. There is no such store and no such string in Production. This flip does not create one.

When a store is connected, its item wins over the env arm. Changing the item does not need a deploy. Connecting the store does, because the connection string arrives as an env change. That path is not required for 15 December.

The reader is `readPlanV2` in `@hale/flags` (and `readSitePlanV2` / `sitePlanV2Surface` in `apps/site/lib/flags/plan-v2.ts`). Site code calls the site helper. That helper calls `connection()` from `next/server` before the read, so a page that uses it cannot be baked at build. `isEnabled('plan-v2')` is the env word only. It does not see the store. Neither reader reads a price id.

### Why this, and not the others

`plan-v2` is `envOnly` in `packages/flags`. Sync does not create it. A PostHog click cannot light it, and it cannot kill it either. It does not choose the public price. The price switch is `pricing-v2` (`PRICING_V2_ENABLED`), also env-only, with no store. Checkout and the billing webhook read `readPricingV2`, not this flag.

An env var on Vercel changes on the next deployment. Production has no Global Config store and no connection string, so the 15 December flip does not use one. With no store connected, `readPlanV2` arms when `PLAN_V2_ENABLED` is the exact bytes `true`. `true\n` and `TRUE` stay off. A trimmed `false`, any case, kills and beats a store. A blank `STRIPE_PRICE_V2_*` id does not keep it off.

`GET /api/health` still reports `planV2` and `pricingV2`. Both are booleans. Neither body includes a price id or a connection string. `planV2.ready` is true when the six Family and founding ids are present (the four Family+ ids count only while `FAMILY_PLUS_ENABLED` is exact `true`). That report does not gate `readPlanV2` and is not required for this flip. `planV2.globalConfig` is whether `GLOBAL_CONFIG` or `EDGE_CONFIG` is non-blank. `pricingV2.ready` is whether the four Family list ids are present. It is not the switch. Boot logs `pricing-v2 refused` plus those four env names, once, when one is blank. It does not log `plan-v2 refused`.

`TEXT_START_DOOR_ENABLED` (catalog key `text-start-door`) is a separate env-only flag, default off, exact `true`. It mints on `POST /api/text-start` and the /join already-paid door. It does not choose a price or a checkout. It stays off until someone sets the exact bytes `true`. It is not part of the 15 December flip. Sign-in and the demo door still read `planV2Enabled`, which is `readPlanV2`.

The current `@vercel/global-config` package is not used. Its Next.js entry imports `cacheLife` from `next/cache`. Next 15.5 exports `unstable_cacheLife`, not `cacheLife`. Loading that entry would throw, the reader would fail closed, and the flip would never light. The package also caches in development and can reuse a stale value for a week after an error. The direct read has neither.

### What the reader returns

Off returns the value the caller already had. On returns `{ plan: 'v2', surface }` and no parent-facing sentence. Callers branch with `isPlanV2Marker`. The surfaces are `site-copy`, `site-meta`, `site-og`, `site-json-ld`, `site-llms`, `site-share-cards`, `pricing`, `checkout-skus`, `sms-plan`, `success`, and `member`.

The site pages pass that result through `openSitePlanV2().hold`. While the v2 value is a marker and not a sentence, hold returns today's value, so the page a visitor sees does not change. `sitePlanV2Surface` still returns the marker for the copy ticket to branch on. Flipping this flag does not change a sentence on the site until that ticket lands.

The on/off decision does not read `PRICING_V2_ENABLED`, `FAMILY_PLUS_ENABLED`, `MAX_ENTITLEMENTS_ENABLED`, the holiday promo, the Black Friday window, or any auto-registration flag. Those stay whatever they already are. Family+ and auto-registration stay off at the flip. `PRICING_V2_ENABLED` stays unset.

`POST /api/billing/checkout` and `POST /api/promo/join/checkout` do not call this reader. They call `readPricingV2`. While that flag is unset, both routes stay on the holiday path, including when this flag is on. A blank Family price id keeps them there too. The webhook grant check is the same read.

`HOLIDAY_PROMO_ENABLED`, `PROMO_FOUNDING_ENDS_AT`, the Black Friday window, and `MAX_ENTITLEMENTS_ENABLED` are unchanged by this flip.

### Precedence

1. `PLAN_V2_ENABLED` trimmed, any case, equal to `false` (`false`, `FALSE`, `false\n`) → off. This beats the store. It needs a deploy. It is the kill.
2. The store item is a JSON boolean → that boolean.
3. No connection string, and `PLAN_V2_ENABLED` is the exact bytes `true` → on. `true\n` and `TRUE` stay off. This is the 15 December flip. `hale-web` and `site` each need that exact value, and each needs a deploy. A connected store does not use this step.
4. Anything else → off. A connected store with a missing or mistyped item stays off even if the env is `true`.

A miss is logged once per process as `plan-v2 edge absent` (or `missing-key`, `unreadable`, `not-boolean <type>`). The result names the same edge state on every call. The log does not include the connection string or the item value.

## Pre-flip checklist

Do this before 15 December. There is no connection-string deploy.

- [ ] This reader is on main. Leave `PLAN_V2_ENABLED` unset on Production until the flip. Leave `PRICING_V2_ENABLED` unset. Any `false` (`false`, `FALSE`, `false` with a newline) on `PLAN_V2_ENABLED` kills the product switch and would undo the flip. It does not change a price.
- [ ] `pricingV2` on `GET /api/health` may be ready or not. Do not set `PRICING_V2_ENABLED` to make it matter. `planV2.ready` is a price-id report, not this switch.
- [ ] Feature freeze, Saturday 12 December. After that, no product change except this flip.
- [ ] Sloane has reviewed this page.
- [ ] The copy and SMS tickets call `readPlanV2` or `readSitePlanV2`. Checkout does not. A surface that does not call the product reader does not change when the switch changes. The site pages that call `openSitePlanV2` still paint today's sentence when the result is a v2 marker. The copy ticket replaces that branch. `/llms.txt` is request-time and holds today's body while the switch is off.
- [ ] Family+ is off. Auto-registration is off, including `BROWSER_USE_SIGNUP_ENABLED` and `BROWSER_USE_SIGNUP_PAYMENT_ENABLED`.
- [ ] PostHog has no flag named `plan-v2` and no flag named `pricing-v2`. Do not create either. Sync will not create them.
- [ ] Nothing in Prod sells a v2 Price while `PRICING_V2_ENABLED` is unset, including after this flip.
- [ ] Do not create a Global Config store for this flip. Production has none, and no `GLOBAL_CONFIG` connection string. The env read above is the switch. A store connected later still wins over the env arm: the item must be the JSON boolean `true` or `false`, not the string `"true"`.
- [ ] Confirm Production by loading it, not by reading the build log. After this flip the site still paints today's sentences, and checkout is still the holiday sale.
- [ ] 13–14 December, on Preview: text-start, then a first answer. Do not expect checkout to change. Do not pay a live charge.
- [ ] Monday 14 December go/no-go. No go, no flip.

## Flip

Tuesday 15 December, about 9:00 AM ET. Noah. No store.

1. Confirm the go from 14 December.
2. Confirm `PRICING_V2_ENABLED` is unset on hale-web Production and on site Production. Do not set it. There is no connection string to set.
3. Set `PLAN_V2_ENABLED` to the exact bytes `true` on hale-web Production and on site Production. Do not set `GLOBAL_CONFIG`. Do not create a Global Config store. Do not turn on Family+, pricing v2, or auto-registration. Do not touch PostHog.
4. Redeploy both projects. The running process reads the env, so the deploy is the flip.
5. Wait for the next requests. Allow a minute, then do the checks below.

A connected store, if one is added later, replaces this env arm with the item boolean. A missing or non-boolean item stays off even when the env is `true`. That is not this flip.

## After the flip, read only

Do not complete a payment. Do not create a live charge.

Read Production, not Preview.

- Home, pricing, meta, Open Graph, JSON-LD, `/llms.txt`, and the share card still show today's sentences. Hold paints today while the v2 result is a marker. Plus and Max copy on those pages is that hold, not a failed flip.
- Checkout is still the holiday sale. Plus and Max promo checkout still works. A new Checkout Session is not a v2 Price. Family C$15 is not this flip.
- A text that asks the price can still name Plus and Max. SMS price talk does not follow this flag. Do not treat that answer as a failed flip.
- Family+ is still off. Auto-registration is still off. `PRICING_V2_ENABLED` is still unset.
- Stripe shows no new succeeded charge from this flip.

A product surface that calls `readPlanV2` or `readSitePlanV2` and still returns today's value after a minute means that project's running deploy does not have `PLAN_V2_ENABLED` as the exact bytes `true`. `planV2.ready` does not decide that.

## Kill

Set `PLAN_V2_ENABLED` to `false` on both Production projects and redeploy for a product or positioning failure. Do not roll back for copy polish, a missing translation, analytics, or a slow page.

A wrong price or a wrong charge is not this switch. This switch does not choose a price. That kill is `PRICING_V2_ENABLED=false` in `docs/pricing-v2-jan-1.md`, and that flag is off for this flip.

The kill is `PLAN_V2_ENABLED=false` on `hale-web` Production and on `site` Production, then a redeploy of both. Allow a minute. `false`, `FALSE`, and `false` with a newline all kill. If a store is connected later, that same env kill beats the item, and rolling the item to JSON `false` is a kill that does not need a deploy. Do not kill this switch in PostHog. There is no PostHog flag to kill. Do not set `PRICING_V2_ENABLED` as part of this kill.
