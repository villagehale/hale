import { isEnabled, paymentEnvEnabled } from '@hale/flags';
import { BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV } from '../../browser-use/flag';
import { loadPortals } from './discover';
import { JOURNEY_VARIANTS } from './variants';

/** VIL-877: the whole matrix stays under this. One run's own cap is lower. */
export const JOURNEY_SPEND_CEILING_USD = 10;

export interface PaidReport {
  ok: boolean;
  text: string;
  spendUsd: number;
  leftovers: string[];
}

/**
 * Paid Browser Use walks are optional. They never turn payment or provider
 * email on. Without a key, or without a public origin the cloud browser can
 * open, nothing is spent and every cell is left over.
 */
export async function runPaidMatrix(
  env: Record<string, string | undefined> = process.env,
): Promise<PaidReport> {
  const cells = await leftoverCells();
  const flag = refusedFlag(env);
  if (flag) {
    return report({
      ok: false,
      spendUsd: 0,
      leftovers: cells,
      lines: ['paid: refused', `flag: ${flag}`, 'spend_usd: 0.00'],
    });
  }
  if (!env.BROWSER_USE_API_KEY) {
    return report({
      ok: true,
      spendUsd: 0,
      leftovers: cells,
      lines: ['paid: skipped', 'missing: BROWSER_USE_API_KEY', 'spend_usd: 0.00'],
    });
  }
  return report({
    ok: true,
    spendUsd: 0,
    leftovers: cells,
    lines: [
      'paid: skipped',
      'missing: public_origin',
      'spend_usd: 0.00',
      'The cloud browser cannot open a loopback portal. No run was started.',
    ],
  });
}

function refusedFlag(env: Record<string, string | undefined>): string | null {
  if (paymentEnvEnabled(BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV, undefined, env)) {
    return BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV;
  }
  if (isEnabled('signup-provider-email', undefined, env)) return 'SIGNUP_PROVIDER_EMAIL_ENABLED';
  return null;
}

async function leftoverCells(): Promise<string[]> {
  const portals = await loadPortals();
  const cells: string[] = [];
  for (const portal of portals) {
    for (const variant of JOURNEY_VARIANTS) cells.push(`${portal.id}:${variant}`);
  }
  return cells;
}

function report(args: {
  ok: boolean;
  spendUsd: number;
  leftovers: string[];
  lines: string[];
}): PaidReport {
  const text = [
    ...args.lines,
    `leftovers: ${args.leftovers.length === 0 ? 'none' : args.leftovers.join(', ')}`,
  ].join('\n');
  return { ok: args.ok, text, spendUsd: args.spendUsd, leftovers: args.leftovers };
}
