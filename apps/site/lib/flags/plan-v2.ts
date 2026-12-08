/**
 * Request-time plan_v2 read for the marketing site. `connection()` keeps a
 * page that calls this from being rendered at build. `hold` paints today's
 * value when the switch is off, and also when the v2 result is still a marker
 * with no parent-facing sentence. The copy ticket replaces that branch.
 */

import {
  type PlanV2Marker,
  type PlanV2Read,
  type PlanV2Surface,
  isPlanV2Marker,
  planV2Surface,
  readPlanV2,
} from '@hale/flags/plan-v2';
import type { Metadata } from 'next';
import { connection } from 'next/server';

export type { PlanV2Marker, PlanV2Read, PlanV2Surface };

export { PLAN_V2_SURFACES, isPlanV2Marker, planV2Surface } from '@hale/flags/plan-v2';

/** Next uses a string `digest` to bail out of static rendering. Tests throw plain errors. */
function rethrowNextControlFlow(error: unknown): void {
  if (
    typeof error === 'object' &&
    error !== null &&
    'digest' in error &&
    typeof (error as { digest?: unknown }).digest === 'string'
  ) {
    throw error;
  }
}

export async function readSitePlanV2(): Promise<PlanV2Read> {
  try {
    await connection();
  } catch (error) {
    rethrowNextControlFlow(error);
  }
  return readPlanV2();
}

export async function sitePlanV2Surface<T>(
  surface: PlanV2Surface,
  today: T,
): Promise<T | PlanV2Marker> {
  const read = await readSitePlanV2();
  return planV2Surface(surface, today, read.enabled);
}

export interface SitePlanV2 {
  read: PlanV2Read;
  /** Today's value. A v2 marker is not painted until the copy ticket replaces it. */
  hold<T>(surface: PlanV2Surface, today: T): T;
}

export async function openSitePlanV2(): Promise<SitePlanV2> {
  const read = await readSitePlanV2();
  return {
    read,
    hold(surface, today) {
      const next = planV2Surface(surface, today, read.enabled);
      if (isPlanV2Marker(next)) return today;
      return next;
    },
  };
}

/** Holds the strings a visitor sees in a metadata object. Other fields stay put. */
export function holdSiteMetadata(plan: SitePlanV2, meta: Metadata): Metadata {
  if (typeof meta.title === 'string') meta.title = plan.hold('site-meta', meta.title);
  if (typeof meta.description === 'string') {
    meta.description = plan.hold('site-copy', meta.description);
  }
  const og = meta.openGraph;
  if (og && typeof og.title === 'string') og.title = plan.hold('site-meta', og.title);
  if (og && typeof og.description === 'string') {
    og.description = plan.hold('site-og', og.description);
  }
  const twitter = meta.twitter;
  if (twitter && 'title' in twitter && typeof twitter.title === 'string') {
    twitter.title = plan.hold('site-meta', twitter.title);
  }
  if (twitter && 'description' in twitter && typeof twitter.description === 'string') {
    twitter.description = plan.hold('site-og', twitter.description);
  }
  return meta;
}
