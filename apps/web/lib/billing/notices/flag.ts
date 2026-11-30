import { isEnabled } from '@hale/flags';

/**
 * VIL-729 · who hears about a plan change (PLAN_CHANGE_PAYER_ENABLED). On, the payer is the
 * adult bound to that subscription and nobody else, and the other parent is told when the
 * plan they have goes down. BILLING_THREAD_NOTICES stays the outer gate.
 */
export function planChangePayerEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('plan-change-payer', undefined, env);
}
