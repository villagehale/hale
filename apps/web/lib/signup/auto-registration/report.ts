import { platformMeetsBar } from './bar';
import { foldTown } from './flag';
import type { DryRunRecord } from './types';

export interface PlatformReport {
  platform: string;
  runs: number;
  passed: number;
  towns: string[];
  kinds: Record<string, number>;
  meetsBar: boolean;
  blocker: string | null;
  results: {
    town: string;
    country: string;
    kind: string;
    passed: boolean;
    reason: string;
    cart: string;
  }[];
}

export function redactReportText(text: string): string {
  return text.replace(/\b\d{13,19}\b/g, '[redacted]');
}

/** Per-platform pass rate. No page body, no address, no card digits. */
export function renderReport(
  runs: readonly DryRunRecord[],
  usTowns: ReadonlySet<string>,
): { markdown: string; reports: PlatformReport[] } {
  const groups = new Map<string, DryRunRecord[]>();
  for (const run of runs) {
    const list = groups.get(run.platform) ?? [];
    list.push(run);
    groups.set(run.platform, list);
  }
  const reports: PlatformReport[] = [];
  for (const [platform, group] of groups) {
    const verdict =
      platform === 'unknown'
        ? { meets: false, blocker: 'unknown_platform' as const }
        : platformMeetsBar(group, usTowns);
    const kinds: Record<string, number> = {};
    for (const run of group) kinds[run.kind] = (kinds[run.kind] ?? 0) + 1;
    const towns = [
      ...new Set(group.map((run) => foldTown(run.town)).filter((town) => town.length > 0)),
    ];
    reports.push({
      platform,
      runs: group.length,
      passed: group.filter((run) => run.passed).length,
      towns,
      kinds,
      meetsBar: verdict.meets,
      blocker: verdict.blocker,
      results: group.map((run) => ({
        town: foldTown(run.town),
        country: run.country,
        kind: run.kind,
        passed: run.passed,
        reason: redactReportText(run.reason),
        cart: run.cart,
      })),
    });
  }
  const lines = ['# Auto-registration dry runs', ''];
  for (const report of reports) {
    lines.push(
      `## ${report.platform}`,
      '',
      `- runs: ${report.runs}`,
      `- passed: ${report.passed}`,
      `- towns: ${report.towns.length}`,
      `- meetsBar: ${report.meetsBar}`,
      `- blocker: ${report.blocker ?? 'none'}`,
      '',
    );
  }
  return { markdown: redactReportText(lines.join('\n')), reports };
}
