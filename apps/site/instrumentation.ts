/**
 * Site boot. Reports whether pricing v2 can turn on. The web app reports its
 * own env. A missing Family price id is a name in one log line.
 */

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { reportPricingV2ReadinessAtBoot } = await import('@hale/flags/pricing-v2');
  reportPricingV2ReadinessAtBoot();
}
