/**
 * What the free tier limits today, and the fair-use number proposed for Sloane.
 *
 * There is no per-family model-spend cap. `anthropic-credit.ts` sums spend for
 * the whole Anthropic account. `RATE_LIMITS` in `lib/rate-limit/config.ts` are
 * bot and abuse guards, not a fair-use line a parent is shown:
 *   sms-agent-turn 20/hour per parent (a model turn),
 *   sms-inbound, email-handle-inbound, linq-group-inbound, email-inbound 30/hour,
 *   email-forward 20/hour per family.
 * With max-entitlements off, free matches every tier (`TODAY_ENTITLEMENTS`).
 * With it on, free matches Plus (`PLUS_ENTITLEMENTS`).
 *
 * Proposed, not enforced, and not a parent-facing wall: log and page #ops when
 * one family's model spend in a month passes this. Sloane confirms the number
 * before any fair-use line is shown or charged against. The Oct 1 note also
 * named a slowdown at three times the line; that is not a second constant here.
 */
export const FREE_TIER_FAIR_USE_PROPOSAL_USD_CENTS_PER_MONTH = 200;
