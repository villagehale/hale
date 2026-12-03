import { isEnabled } from '@hale/flags';

/** A stop reading keeps its text's hold until the stop is recorded. Exactly `true`. */
export const OPT_OUT_HOLD_UNTIL_STOP_COMMITS_ENV = 'OPT_OUT_HOLD_UNTIL_STOP_COMMITS_ENABLED';

export function optOutHoldUntilStopCommitsEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('opt-out-hold-until-stop-commits', undefined, env);
}
