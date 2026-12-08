/**
 * Client stub. A price is decided on the server. The browser bundle does not
 * fetch the store.
 */

export {
  PLAN_V2_CONNECTION_ENVS,
  PLAN_V2_EDGE_KEY,
  PLAN_V2_FETCH_CACHE,
  PLAN_V2_PRICE_ENV_NAMES,
  PLAN_V2_SURFACES,
  classifyPlanV2Edge,
  closePlanV2UnlessReady,
  isPlanV2Marker,
  planV2ConnectionString,
  planV2Missing,
  planV2Readiness,
  planV2Surface,
  resolvePlanV2,
  type PlanV2Edge,
  type PlanV2EdgeState,
  type PlanV2Marker,
  type PlanV2PriceEnvName,
  type PlanV2Read,
  type PlanV2Ready,
  type PlanV2Source,
  type PlanV2Surface,
} from './plan-v2.js';

export type PlanV2EdgeReader = () => Promise<unknown>;

export function setPlanV2EdgeReaderForTests(_reader: PlanV2EdgeReader | null): void {}

export function resetPlanV2ForTests(): void {}

export async function readPlanV2(): Promise<never> {
  throw new Error('@hale/flags: plan-v2 is read on the server');
}

export async function planV2Enabled(): Promise<never> {
  throw new Error('@hale/flags: plan-v2 is read on the server');
}

export function reportPlanV2ReadinessAtBoot(): never {
  throw new Error('@hale/flags: plan-v2 readiness is reported on the server');
}
