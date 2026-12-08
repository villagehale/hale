# plan_v2 flip

One switch. `PLAN_V2_ENABLED`, catalog key `plan-v2`, default off. Noah flips it on Tuesday 15 December 2026 at about 9:00 AM ET. The feature freeze is Saturday 12 December. The date fallback on the epic is Thursday 17 December. This page is the pre-flip checklist, the flip, and the read-only checks (plan §3.2, §3.3, §3.4), plus the kill rule.

Sloane reviews this page before the Monday 14 December go/no-go. Prod stays off until Noah flips it. No PostHog change. No secret goes in this page, in the ticket, or in a log.

## Mechanism

Both apps read one boolean at request time from Vercel Global Config (the product formerly called Edge Config).

- Item key: `plan-v2`
- Value: the JSON boolean `true` or `false`. The string `"true"` does not count.
- Projects: `hale-web` and `site`. SMS plan talk runs inside hale-web (`/api/cron/drain`), so it sees the same read. There is no third deploy.
- Two stores. Production and Preview do not share an item. Preview's item is `true` for the 13–14 December rehearsal. Production's item stays `false` until the flip.
- Each Vercel environment holds its own connection string in `GLOBAL_CONFIG` (the reader also accepts `EDGE_CONFIG` when `GLOBAL_CONFIG` is unset). Vercel writes that string when the store is connected. Connecting it is a one-time env change and needs a deploy. Changing the item does not.

The reader is `readPlanV2` in `@hale/flags` (and `readSitePlanV2` / `sitePlanV2Surface` in `apps/site/lib/flags/plan-v2.ts`). Site code calls the site helper. That helper calls `connection()` from `next/server` before the read, so a page that uses it cannot be baked at build. Web and the SMS skills call `readPlanV2` or `planV2Enabled` from `@hale/flags`. `isEnabled('plan-v2')` is the env fallback only. It does not see the store.

The read is a `GET` of `/item/plan-v2` on `global-config.vercel.com` or `edge-config.vercel.com`, with the token from the connection string in the `Authorization` header and `cache: 'no-store'`. The token is not put on the URL, not logged, and not sent to any other host. A missing store, a missing item, a non-boolean, a bad connection string, or a failed read is off.

### Why this, and not the others

Payment and pricing flags are env-only. Nothing in PostHog may turn a price on. `plan-v2` chooses the public price and the checkout SKUs, so it is `envOnly` in `packages/flags`. Sync does not create it. A PostHog click cannot light it, and it cannot kill it either.

An env var on Vercel changes on the next deployment. `PLAN_V2_ENABLED=true` with no connection string does not turn the switch on. `readPlanV2` refuses any on decision while `GLOBAL_CONFIG` (or `EDGE_CONFIG`) is blank or any `STRIPE_PRICE_V2_*` price id is blank. The result is `source: 'refused'` and `enabled: false`. The missing env names are logged once per process as `plan-v2 refused GLOBAL_CONFIG STRIPE_PRICE_V2_…`. The log and `GET /api/health` (`planV2`) name presence only. They do not include the connection string or a price id. `hale-web` and `site` each fail closed on their own env. A store that says `true` does not flip a project that is missing those names.

`TEXT_START_DOOR_ENABLED` (catalog key `text-start-door`) is a separate env-only flag, default off, exact `true`. It mints on `POST /api/text-start` and the /join already-paid door. It does not choose a price or a checkout. It stays off until someone sets the exact bytes `true`. It is not part of the 15 December flip. Sign-in still reads plan v2.

The current `@vercel/global-config` package is not used. Its Next.js entry imports `cacheLife` from `next/cache`. Next 15.5 exports `unstable_cacheLife`, not `cacheLife`. Loading that entry would throw, the reader would fail closed, and the flip would never light. The package also caches in development and can reuse a stale value for a week after an error, which is the wrong failure for a price. The direct read has neither.

### What the reader returns

Off returns the value the caller already had. On returns `{ plan: 'v2', surface }` and no parent-facing sentence. Callers branch with `isPlanV2Marker`. The surfaces are `site-copy`, `site-meta`, `site-og`, `site-json-ld`, `site-llms`, `site-share-cards`, `pricing`, `checkout-skus`, `sms-plan`, `success`, and `member`.

The site pages pass that result through `openSitePlanV2().hold`. While the v2 value is a marker and not a sentence, hold returns today's value, so the page a visitor sees does not change. `sitePlanV2Surface` still returns the marker for the copy ticket to branch on.

This flag does not read `FAMILY_PLUS_ENABLED`, `MAX_ENTITLEMENTS_ENABLED`, the holiday promo, the Black Friday window, or any auto-registration flag. Those stay whatever they already are. Family+ and auto-registration stay off at the flip.

`POST /api/billing/checkout` and `POST /api/promo/join/checkout` call this reader (VIL-920). On, a new checkout sells Family, founding Family for `families.founding_number` 1–100, and Family+ only while `FAMILY_PLUS_ENABLED` is exact `true`. Plus, Max, promo, and BF return `sku_retired`. Off, both routes stay on the holiday path. The price ids are `STRIPE_PRICE_V2_*`, created in Stripe test mode with `pnpm stripe:create-plan-v2-prices`. A v2 price has no first-year renewal. Existing subscriptions keep granting.

`HOLIDAY_PROMO_ENABLED`, `PROMO_FOUNDING_ENDS_AT`, the Black Friday window, and `MAX_ENTITLEMENTS_ENABLED` are the old pricing switches. This flag does not turn them off. The pricing tickets retire them on the path this flag selects.

### Precedence

1. `PLAN_V2_ENABLED` trimmed, any case, equal to `false` (`false`, `FALSE`, `false\n`) → off. This beats the store. It needs a deploy. It is the kill when the dashboard cannot be opened.
2. The store item is a JSON boolean → that boolean.
3. No connection string, and `PLAN_V2_ENABLED` is the exact bytes `true` → the pure decision is on. `true\n` and `TRUE` stay off. The reader then refuses it (step 5), because the connection string is missing. Do not use this as a way to flip.
4. Anything else → off. A connected store with a missing or mistyped item stays off even if the env is `true`.
5. After 1–4, an on decision is refused while the connection string or any `STRIPE_PRICE_V2_*` id is blank. The kill in step 1 is not a refusal. A store `false` is not a refusal.

A miss is logged once per process as `plan-v2 edge absent` (or `missing-key`, `unreadable`, `not-boolean <type>`). The result names the same edge state on every call. The log does not include the connection string or the item value.

## Pre-flip checklist

Do this before 15 December. The connection-string deploy is setup. It is not the flip.

- [ ] This reader is on main. Leave `PLAN_V2_ENABLED` unset on Production. Any `false` (`false`, `FALSE`, `false` with a newline) kills the store and would undo the flip. Exact `true` does not arm a checkout while the connection string or a price id is missing.
- [ ] `GET /api/health` on hale-web shows `planV2.ready: false` until `GLOBAL_CONFIG` and every `STRIPE_PRICE_V2_*` id are present. The same names must be present on `site` before that project's read can turn on. Boot logs the missing names once.
- [ ] Feature freeze, Saturday 12 December. After that, no product change except this flip.
- [ ] Sloane has reviewed this page.
- [ ] The copy, pricing, checkout, and SMS tickets call this reader. A surface that does not call it does not change when the item changes. The site pages that call `openSitePlanV2` still paint today's sentence when the result is a v2 marker. The copy ticket replaces that branch. `/llms.txt` is request-time and holds today's body while the switch is off.
- [ ] Family+ is off. Auto-registration is off, including `BROWSER_USE_SIGNUP_ENABLED` and `BROWSER_USE_SIGNUP_PAYMENT_ENABLED`.
- [ ] PostHog has no flag named `plan-v2`. Do not create one. Sync will not create it.
- [ ] Live Prices from VIL-921 exist and are allowlisted. Nothing in Prod can sell them while this item is `false`.
- [ ] Two Global Config stores. Item key `plan-v2` on both. Preview value JSON `true`. Production value JSON `false`. Not the string `"true"`.
- [ ] The Preview store is connected to the Preview environment of `hale-web` and of `site`. The Production store is connected to Production on both. `GLOBAL_CONFIG` is set by that connection. Deploy both projects once so the running code has the string. Do this before 15 December.
- [ ] After that deploy, Production still shows today's site (Plus, Max, the current promo). Preview shows plan_v2 on every surface that calls this reader. Confirm by loading Preview and Production, not by reading the build log.
- [ ] 13–14 December, on Preview, in Stripe test mode: text-start, then a first answer, then checkout. Do not pay a live charge. Put the evidence on VIL-912.
- [ ] Monday 14 December go/no-go. No go, no flip.

## Flip

Tuesday 15 December, about 9:00 AM ET. Noah. Production store only.

1. Confirm the go from 14 December.
2. Open the Production Global Config. Do not open the Preview store.
3. Set the item `plan-v2` from JSON `false` to JSON `true`.
4. Do not redeploy. Do not change `PLAN_V2_ENABLED`. Do not touch PostHog. Do not turn on Family+ or auto-registration.
5. Wait for the next requests. Allow a minute, then do the checks below.

If the store cannot be used at all, the switch stays off. Do not set `PLAN_V2_ENABLED` to `true` and remove the connection string. That path is refused. Fix the store, confirm `planV2.ready` on hale-web, and confirm the same names are set on site.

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

Today's site on any of those surfaces after a minute means the flip did not take. Check that the Production item is the JSON boolean `true`, that both projects have `GLOBAL_CONFIG`, and that the surface calls `readPlanV2` or `readSitePlanV2`. Do not redeploy as the first response.

## Kill

Roll the item back to JSON `false` only for one of these:

- a wrong price
- a wrong charge
- checkout down

Do not roll back for copy polish, a missing translation, analytics, or a slow page.

The kill is the same item set back to JSON `false`. No deploy. Allow a minute. Production shows today's site again.

If the dashboard cannot be opened: set `PLAN_V2_ENABLED` to `false` on `hale-web` Production and on `site` Production, and redeploy both. That kill beats the store. It is the fallback, and it is slower. Do not kill this switch in PostHog. There is no PostHog flag to kill.

After a kill, fix the price or the checkout, then flip again. Do not flip on while the price is still wrong.
