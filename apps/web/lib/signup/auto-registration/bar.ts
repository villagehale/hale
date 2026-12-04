import { foldTown } from './flag';
import type { DryRunRecord } from './types';

export interface BarVerdict {
  meets: boolean;
  blocker:
    | null
    | 'us_towns_unconfigured'
    | 'too_few_runs'
    | 'pass_rate'
    | 'too_few_towns'
    | 'real_us_town_missing';
}

function townsOf(runs: readonly DryRunRecord[]): Set<string> {
  const towns = new Set<string>();
  for (const run of runs) {
    const town = foldTown(run.town);
    if (town.length > 0) towns.add(town);
  }
  return towns;
}

function realUsTown(run: DryRunRecord, usTowns: ReadonlySet<string>): boolean {
  const town = foldTown(run.town);
  const configured = new Set([...usTowns].map((item) => foldTown(item)));
  return (
    run.passed &&
    run.kind === 'real_site' &&
    run.country === 'US' &&
    town.length > 0 &&
    configured.has(town)
  );
}

/**
 * A platform may be listed once it passes at least 90% of at least 10 runs
 * across at least 2 towns, and at least one passing run is a real-site dry run
 * (hard-stopped before submit or pay) in a configured US town. Guest-browse
 * and fake-portal runs count toward the ten and the towns. They do not satisfy
 * the real US town. 90% is integer: passed * 10 >= runs * 9.
 */
export function platformMeetsBar(
  runs: readonly DryRunRecord[],
  usTowns: ReadonlySet<string>,
): BarVerdict {
  if (usTowns.size === 0) return { meets: false, blocker: 'us_towns_unconfigured' };
  if (runs.length < 10) return { meets: false, blocker: 'too_few_runs' };
  const passed = runs.filter((run) => run.passed).length;
  if (passed * 10 < runs.length * 9) return { meets: false, blocker: 'pass_rate' };
  if (townsOf(runs).size < 2) return { meets: false, blocker: 'too_few_towns' };
  if (!runs.some((run) => realUsTown(run, usTowns))) {
    return { meets: false, blocker: 'real_us_town_missing' };
  }
  return { meets: true, blocker: null };
}
