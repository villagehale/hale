# plan_v2 flip

One switch. `PLAN_V2_ENABLED`, catalog key `plan-v2`, default off. Noah flips it on Tuesday 15 December 2026 at about 9:00 AM ET. The feature freeze is Saturday 12 December. The date fallback on the epic is Thursday 17 December. This page is the pre-flip checklist, the flip, and the read-only checks (plan §3.2, §3.3, §3.4), plus the kill rule.

Sloane reviews this page before the Monday 14 December go/no-go. Prod stays off until Noah flips it. No PostHog change. No secret goes in this page, in the ticket, or in a log.

## Mechanism

Both apps read one boolean at request time. Production has no Global Config store, so the 15 December flip is the env: `PLAN_V2_ENABLED` set to the exact bytes `true` on `hale-web` and on `site`, then a deploy of both. SMS plan talk runs inside hale-web (`/api/cron/drain`), so it sees the hale-web value. There is no third deploy.

`GLOBAL_CONFIG` is the connection string for Vercel Global Config, the product formerly called Edge Config. The reader also accepts `EDGE_CONFIG` when `GLOBAL_CONFIG` is unset. Vercel writes that string when a store is connected to a project environment. The two shapes the reader accepts are `https://global-config.vercel.com/ecfg_<id>?token=<token>` (host `edge-config.vercel.com` is the other one) and `edge-config:id=ecfg_<id>&token=<token>`. The id must match `ecfg_` plus letters and digits. The token is sent as `Authorization: Bearer`, never on the URL and never in a log. The read is a `GET` of `/item/plan-v2?version=1` on that host only, with `cache: 'no-store'`. The item must be the JSON boolean `true` or `false`. The string `"true"` does not count. A missing item, a non-boolean, a bad connection string, or a failed read is off. There is no such store and no such string in Production. This flip does not create one.

When a store is connected, its item wins over the env arm. Changing the item does not need a deploy. Connecting the store does, because the connection string arrives as an env change. That path is not required for 15 December.

The reader is `readPlanV2` in `@hale/flags` (and `readSitePlanV2` / `sitePlanV2Surface` in `apps/site/lib/flags/plan-v2.ts`). Site code calls the site helper. That helper calls `connection()` from `next/server` before the read, so a page that uses it cannot be baked at build. Web and the SMS skills call `readPlanV2` or `planV2Enabled` from `@hale/flags`. `isEnabled('plan-v2')` is the env word only. It does not see the store and it does not apply the price gate.

### Why this, and not the others

Payment and pricing flags are env-only. Nothing in PostHog may turn a price on. `plan-v2` chooses the public price and the checkout SKUs, so it is `envOnly` in `packages/flags`. Sync does not create it. A PostHog click cannot light it, and it cannot kill it either.

An env var on Vercel changes on the next deployment. Production has no Global Config store and no connection string, so the 15 December flip does not use one. With no store connected, `readPlanV2` arms when `PLAN_V2_ENABLED` is the exact bytes `true`. `true\n` and `TRUE` stay off. A trimmed `false`, any case, kills and beats a store. The flag is env-only, so PostHog cannot light it. `readPlanV2` refuses an on decision while a required price id is blank. The required ids are the six Family and founding prices (`STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD`, `STRIPE_PRICE_V2_FAMILY_MONTHLY_USD`, `STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD`, `STRIPE_PRICE_V2_FAMILY_ANNUAL_USD`, `STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_CAD`, `STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_USD`). The four `STRIPE_PRICE_V2_FAMILY_PLUS_*` ids are required only while `FAMILY_PLUS_ENABLED` is the exact bytes `true`. A blank or whitespace-only value counts as missing. A missing connection string is not a refusal. The result of a refusal is `source: 'refused'` and `enabled: false`. The missing env names are logged once per process as `plan-v2 refused STRIPE_PRICE_V2_…`. The log and `GET /api/health` (`planV2`) name presence only. They do not include the connection string or a price id. `planV2.ready` is true when the required ids are present. `planV2.globalConfig` is whether `GLOBAL_CONFIG` or `EDGE_CONFIG` is non-blank, and it can be false while `ready` is true. `hale-web` and `site` each fail closed on their own env. A store that says `true` does not flip a project that is missing a required price id.

`TEXT_START_DOOR_ENABLED` (catalog key `text-start-door`) is a separate env-only flag, default off, exact `true`. It mints on `POST /api/text-start` and the /join already-paid door. It does not choose a price or a checkout. It stays off until someone sets the exact bytes `true`. It is not part of the 15 December flip. Sign-in still reads plan v2.

The current `@vercel/global-config` package is not used. Its Next.js entry imports `cacheLife` from `next/cache`. Next 15.5 exports `unstable_cacheLife`, not `cacheLife`. Loading that entry would throw, the reader would fail closed, and the flip would never light. The package also caches in development and can reuse a stale value for a week after an error, which is the wrong failure for a price. The direct read has neither.

### What the reader returns

Off returns the value the caller already had. On returns `{ plan: 'v2', surface }` and no parent-facing sentence. Callers branch with `isPlanV2Marker`. The surfaces are `site-copy`, `site-meta`, `site-og`, `site-json-ld`, `site-llms`, `site-share-cards`, `pricing`, `checkout-skus`, `sms-plan`, `success`, and `member`.

The site pages pass that result through `openSitePlanV2().hold`. While the v2 value is a marker and not a sentence, hold returns today's value, so the page a visitor sees does not change. `sitePlanV2Surface` still returns the marker for the copy ticket to branch on.

The on/off decision does not read `FAMILY_PLUS_ENABLED`, `MAX_ENTITLEMENTS_ENABLED`, the holiday promo, the Black Friday window, or any auto-registration flag. Those stay whatever they already are. Family+ and auto-registration stay off at the flip. The price gate reads `FAMILY_PLUS_ENABLED` only to decide whether the four Family+ price ids are required.

`POST /api/billing/checkout` and `POST /api/promo/join/checkout` call this reader (VIL-920). On, a new checkout sells Family, founding Family for `families.founding_number` 1–100, and Family+ only while `FAMILY_PLUS_ENABLED` is exact `true`. Plus, Max, promo, and BF return `sku_retired`. Off, both routes stay on the holiday path. The price ids are `STRIPE_PRICE_V2_*`, created in Stripe test mode with `pnpm stripe:create-plan-v2-prices`. A v2 price has no first-year renewal. Existing subscriptions keep granting.

`HOLIDAY_PROMO_ENABLED`, `PROMO_FOUNDING_ENDS_AT`, the Black Friday window, and `MAX_ENTITLEMENTS_ENABLED` are the old pricing switches. This flag does not turn them off. The pricing tickets retire them on the path this flag selects.

### Precedence

1. `PLAN_V2_ENABLED` trimmed, any case, equal to `false` (`false`, `FALSE`, `false\n`) → off. This beats the store. It needs a deploy. It is the kill.
2. The store item is a JSON boolean → that boolean.
3. No connection string, and `PLAN_V2_ENABLED` is the exact bytes `true` → on, once the required price ids are present. `true\n` and `TRUE` stay off. This is the 15 December flip. `hale-web` and `site` each need that exact value, and each needs a deploy. A connected store does not use this step.
4. Anything else → off. A connected store with a missing or mistyped item stays off even if the env is `true`.
5. After 1–4, an on decision is refused while a required price id is blank. Required means the six Family monthly, Family annual, and founding Family annual ids in CAD and USD. The four `STRIPE_PRICE_V2_FAMILY_PLUS_*` ids are required only while `FAMILY_PLUS_ENABLED` is exact `true`. A blank or whitespace-only value counts as missing. The kill in step 1 is not a refusal. A store `false` is not a refusal. A missing connection string is not a refusal.

A miss is logged once per process as `plan-v2 edge absent` (or `missing-key`, `unreadable`, `not-boolean <type>`). The result names the same edge state on every call. The log does not include the connection string or the item value.

## Pre-flip checklist

Do this before 15 December. There is no connection-string deploy.

- [ ] This reader is on main. Leave `PLAN_V2_ENABLED` unset on Production until the flip. Any `false` (`false`, `FALSE`, `false` with a newline) kills and would undo the flip. Exact `true` does not arm a checkout while a required price id is missing.
- [ ] `GET /api/health` on hale-web shows `planV2.ready: true` when the six Family and founding price ids are present and Family+ is off. `planV2.globalConfig` may be false. The same six must be present on `site` before that project's read can turn on. Boot logs missing required names once. Do not require the four Family+ ids while `FAMILY_PLUS_ENABLED` is off.
- [ ] Feature freeze, Saturday 12 December. After that, no product change except this flip.
- [ ] Sloane has reviewed this page.
- [ ] The copy, pricing, checkout, and SMS tickets call this reader. A surface that does not call it does not change when the switch changes. The site pages that call `openSitePlanV2` still paint today's sentence when the result is a v2 marker. The copy ticket replaces that branch. `/llms.txt` is request-time and holds today's body while the switch is off.
- [ ] Family+ is off. Auto-registration is off, including `BROWSER_USE_SIGNUP_ENABLED` and `BROWSER_USE_SIGNUP_PAYMENT_ENABLED`.
- [ ] PostHog has no flag named `plan-v2`. Do not create one. Sync will not create it.
- [ ] Live Prices from VIL-921 exist and are allowlisted. Nothing in Prod can sell them while `PLAN_V2_ENABLED` is unset.
- [ ] Do not create a Global Config store for this flip. Production has none, and no `GLOBAL_CONFIG` connection string. The env read above is the switch. A store connected later still wins over the env arm: the item must be the JSON boolean `true` or `false`, not the string `"true"`.
- [ ] After the six price ids are present, Production still shows today's site until `PLAN_V2_ENABLED` is the exact bytes `true` on the running deploy. Confirm by loading Production, not by reading the build log.
- [ ] 13–14 December, on Preview, in Stripe test mode: text-start, then a first answer, then checkout. Do not pay a live charge. Put the evidence on VIL-912.
- [ ] Monday 14 December go/no-go. No go, no flip.

## Flip

Tuesday 15 December, about 9:00 AM ET. Noah. No store.

1. Confirm the go from 14 December.
2. Confirm hale-web Production and site Production each have the six price ids, Family+ off, and `planV2.ready: true` on hale-web. `globalConfig: false` is expected. There is no connection string to set.
3. Set `PLAN_V2_ENABLED` to the exact bytes `true` on hale-web Production and on site Production. Do not set `GLOBAL_CONFIG`. Do not create a Global Config store. Do not turn on Family+ or auto-registration. Do not touch PostHog.
4. Redeploy both projects. The running process reads the env, so the deploy is the flip.
5. Wait for the next requests. Allow a minute, then do the checks below.

A connected store, if one is added later, replaces this env arm with the item boolean. A missing or non-boolean item stays off even when the env is `true`. That is not this flip.

## After the flip, read only

Do not complete a payment. Do not create a live charge. Hale has no paying subscriber. A new succeeded charge is a kill, not a check.

Read Production, not Preview.

- Home, pricing, meta, Open Graph, JSON-LD, `/llms.txt`, and the share card are the v2 copy. No Plus, no Max, no Black Friday, no holiday countdown, no first-year renewal story.
- Pricing matches VIL-920: Free (fair use); Family C$15/mo or C$129/yr (US$12 or US$99); founding Family C$59 or US$39 per year, permanent, first 100, then list. Family+ is not on the page.
- Start checkout only far enough to see the Stripe price. Do not pay. The price id is a v2 Price. If the button errors, checkout is down.
- Text the number and ask the price. The reply names Free, Family, and founding, in one or two short lines, with the pricing link in its own bubble. It does not name Plus, Max, Black Friday, or a first year.
- Success and member pages, as far as they can be read without paying, do not say Plus or Max.
- Family+ is still off. Auto-registration is still off.
- Stripe shows no new succeeded charge.

Today's site on any of those surfaces after a minute means the flip did not take. Check that the running deploy of that project has `PLAN_V2_ENABLED` as the exact bytes `true`, that `planV2.ready` is true, and that the surface calls `readPlanV2` or `readSitePlanV2`.

## Kill

Set `PLAN_V2_ENABLED` to `false` on both Production projects and redeploy only for one of these:

- a wrong price
- a wrong charge
- checkout down

Do not roll back for copy polish, a missing translation, analytics, or a slow page.

The kill is `PLAN_V2_ENABLED=false` on `hale-web` Production and on `site` Production, then a redeploy of both. Allow a minute. Production shows today's site again. `false`, `FALSE`, and `false` with a newline all kill. If a store is connected later, that same env kill beats the item, and rolling the item to JSON `false` is a kill that does not need a deploy. Do not kill this switch in PostHog. There is no PostHog flag to kill.

After a kill, fix the price or the checkout, then flip again. Do not flip on while the price is still wrong.
