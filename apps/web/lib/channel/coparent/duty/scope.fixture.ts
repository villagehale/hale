import { installDutyKidScope } from './scope';

/**
 * The stubbed duty judge vitest installs. Fixture titles the suites treat as the
 * parent's own come back adult. Everything else the suites speak comes back kid.
 * This is not a product list: production leaves the scope uninstalled.
 */
export function installStubbedDutyJudge(): void {
  installDutyKidScope((title) => {
    const lower = title.toLowerCase();
    if (
      ['quarterly', 'offsite', 'classic rock', 'standup'].some((needle) => lower.includes(needle))
    ) {
      return 'adult';
    }
    return 'kid';
  });
}
