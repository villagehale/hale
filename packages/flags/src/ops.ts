/**
 * VIL-955. Env flags ops can read back after a deploy. Prod stores them as
 * Vercel Sensitive, so the dashboard will not show the value.
 *
 * This array is the only place a flag joins that read. Each boolean is the
 * catalog reader for that env (`isEnabled`, or `paymentEnvEnabled` for a
 * payment row): exact `true`, with no second parse. A product helper that
 * also requires another flag is not used here, so a lit env still reads true
 * when its companion is dark.
 *
 * `PLAN_V2_ENABLED` is the env fallback `isEnabled('plan-v2')`. The
 * request-time switch is `readPlanV2`, which also reads the store, and this
 * list does not call it. `PRICING_V2_ENABLED` is `isEnabled('pricing-v2')`.
 * The request-time switch is `readPricingV2`, which also fails closed while a
 * Family price id is blank, and this list does not call it.
 *
 * `MODEL_HEDGE_ENABLED` is not in the catalog yet. Add it here when it is.
 */

import {
  type FLAGS,
  FLAG_BY_ENV,
  type FlagSpec,
  PAYMENT_ENV_ONLY,
  paymentEnvEnabled,
} from './catalog.js';
import { type EnvBag, isEnabled } from './evaluate.js';

type KnownFlagEnv = (typeof FLAGS)[number]['env'] | (typeof PAYMENT_ENV_ONLY)[number]['env'];

export const OPS_FLAG_ENVS = [
  'GOOGLE_DECLINE_KEPT_ENABLED',
  'THREAD_ONBOARDING_V2_ENABLED',
  'EMAIL_HANDLE_INTAKE_ENABLED',
  'LOOP_LIVENESS_ALERT_ENABLED',
  'GOOGLE_CONNECT_CAP_ENABLED',
  'CONNECT_LINK_FAMILY_ENABLED',
  'CONNECT_LINK_CODE_ENABLED',
  'QUEUED_LINE_CONTENT_CLASS_ENABLED',
  'ONE_LINQ_KEY_PER_MESSAGE_ENABLED',
  'PARENT_SEND_RECEIPT_ENABLED',
  'SITE_AGENT_SEARCH_ENABLED',
  'PLAN_V2_ENABLED',
  'PRICING_V2_ENABLED',
  'FAMILY_PLUS_ENABLED',
] as const satisfies readonly KnownFlagEnv[];

export type OpsFlagName = (typeof OPS_FLAG_ENVS)[number];

function assertRegistry(): void {
  const seen = new Set<string>();
  for (const name of OPS_FLAG_ENVS) {
    if (seen.has(name)) throw new Error(`ops flag ${name} is listed twice`);
    seen.add(name);
    const spec = FLAG_BY_ENV[name];
    if (spec) {
      if (spec.parser !== 'exact-true' || spec.envOnly !== true) {
        throw new Error(`ops flag ${name} is not an env-only exact-true flag`);
      }
      continue;
    }
    if (!PAYMENT_ENV_ONLY.some((row) => row.env === name)) {
      throw new Error(`ops flag ${name} is not in the catalog`);
    }
  }
}

assertRegistry();

function readOne(name: OpsFlagName, env: EnvBag): boolean {
  const spec: FlagSpec | undefined = FLAG_BY_ENV[name];
  if (spec) return isEnabled(spec.key, undefined, env);
  for (const row of PAYMENT_ENV_ONLY) {
    if (row.env === name) return paymentEnvEnabled(row.env, undefined, env);
  }
  throw new Error(`ops flag ${name} is not in the catalog`);
}

/** One boolean per {@link OPS_FLAG_ENVS} name. Nothing else is copied out of `env`. */
export function readOpsFlags(env: EnvBag = process.env): Record<OpsFlagName, boolean> {
  const body = {} as Record<OpsFlagName, boolean>;
  for (const name of OPS_FLAG_ENVS) {
    const value = readOne(name, env);
    if (typeof value !== 'boolean') {
      throw new Error(`ops flag ${name} did not read as a boolean`);
    }
    body[name] = value;
  }
  return body;
}
