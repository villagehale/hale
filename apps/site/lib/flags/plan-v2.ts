/**
 * Request-time plan_v2 read for the marketing site. `connection()` keeps a
 * page that calls this from being rendered at build. No page calls it yet, so
 * nothing visible changes. Copy and pricing tickets call `sitePlanV2Surface`.
 */

import {
  type PlanV2Marker,
  type PlanV2Read,
  type PlanV2Surface,
  planV2Surface,
  readPlanV2,
} from '@hale/flags/plan-v2';
import { connection } from 'next/server';

export type { PlanV2Marker, PlanV2Read, PlanV2Surface };

export { PLAN_V2_SURFACES, isPlanV2Marker, planV2Surface } from '@hale/flags/plan-v2';

export async function readSitePlanV2(): Promise<PlanV2Read> {
  await connection();
  return readPlanV2();
}

export async function sitePlanV2Surface<T>(
  surface: PlanV2Surface,
  today: T,
): Promise<T | PlanV2Marker> {
  const read = await readSitePlanV2();
  return planV2Surface(surface, today, read.enabled);
}
