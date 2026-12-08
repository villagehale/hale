/**
 * Site boot. Reports whether plan v2 can turn on. The web app reports its own
 * env. A missing connection string or price id is a name in one log line.
 */

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { reportPlanV2ReadinessAtBoot } = await import('@hale/flags/plan-v2');
  reportPlanV2ReadinessAtBoot();
}
