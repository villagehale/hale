import { type Database, schema } from '@hale/db';
import { waitUntil } from '@vercel/functions';
import { eq } from 'drizzle-orm';
import { isSyntheticProbeNumber } from '~/lib/channels/phone';
import { postOpsSlack } from '~/lib/monitoring/ops-slack';
import { isPreviewDeploy } from '~/lib/preview/family-scope';

/**
 * NHOE-158. Every new family created on Prod tells ops once, by a Slack post: time
 * (HST), city, partner source, onboarding stage. Never the parent's phone, names or
 * kids' names.
 *
 * The line is an ops signal. It is not a parent text. The founder's Hale number is a
 * parent 1:1, so texting this line from Hale's number lands it in that parent thread.
 * Slack is the ops surface (`postOpsSlack` does not text anyone).
 *
 * Best-effort: scheduled with waitUntil after the family row commits, so it never
 * blocks or delays the parent's reply, and nothing in here throws. No model call.
 * Dummy +1437555 numbers and synthetic probe families are skipped.
 */

export interface NewFamilyAlertInput {
  familyId: string;
  /** The number the family texted from, used only to skip dummy numbers. Never sent. */
  phoneE164?: string | null;
  sourceCode?: string | null;
  now: Date;
}

export function partnerSource(sourceCode: string | null | undefined): string {
  const code = sourceCode?.trim().toLowerCase() ?? '';
  if (!code) return 'direct';
  if (code.includes('eemf')) return 'eemf';
  if (code.includes('familyfun') || code.includes('family-fun') || code.includes('family_fun')) {
    return 'familyfun';
  }
  return code.replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'direct';
}

export function hstTime(at: Date): string {
  const text = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Pacific/Honolulu',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(at);
  return `${text} HST`;
}

export function newFamilyAlertLine(input: {
  at: Date;
  city: string | null;
  sourceCode: string | null | undefined;
  stage: string | null;
}): string {
  const city = input.city?.trim() || 'city unknown';
  return `New family: ${hstTime(input.at)} · ${city} · ${partnerSource(input.sourceCode)} · ${input.stage ?? 'unknown stage'}`;
}

export interface NewFamilyAlertPorts {
  postSlack: typeof postOpsSlack;
}

const defaultPorts: NewFamilyAlertPorts = {
  postSlack: postOpsSlack,
};

/** Posts the ops line. Never texts a parent thread. */
export async function sendNewFamilyAlert(
  database: Database,
  input: NewFamilyAlertInput,
  ports: NewFamilyAlertPorts = defaultPorts,
  options: { deliver?: boolean } = {},
): Promise<{ slack: 'posted' | 'withheld' | 'skipped_probe' }> {
  if (input.phoneE164 && isSyntheticProbeNumber(input.phoneE164)) {
    return { slack: 'skipped_probe' };
  }
  // Test runs stub production and capture every send; an alert there is noise in them.
  if (
    options.deliver !== true &&
    (process.env.VITEST || isPreviewDeploy() || process.env.VERCEL_ENV !== 'production')
  ) {
    console.info({ familyId: input.familyId }, 'new family alert: withheld outside production');
    return { slack: 'withheld' };
  }
  const [family] = await database
    .select({
      city: schema.families.city,
      areaCoarse: schema.families.areaCoarse,
      stage: schema.families.onboardingStage,
    })
    .from(schema.families)
    .where(eq(schema.families.id, input.familyId))
    .limit(1);
  const line = newFamilyAlertLine({
    at: input.now,
    city: family?.city ?? family?.areaCoarse ?? null,
    sourceCode: input.sourceCode,
    stage: family?.stage ?? null,
  });

  await ports
    .postSlack(line, fetch, {
      outsideProduction: false,
      channel: process.env.SLACK_NEW_FAMILIES_CHANNEL?.trim() || undefined,
    })
    .catch(() => 'failed' as const);

  return { slack: 'posted' };
}

async function sendAlert(database: Database, input: NewFamilyAlertInput): Promise<void> {
  await sendNewFamilyAlert(database, input);
}

/** Fire-and-forget. Never throws, never awaited by the parent's turn. */
export function alertNewFamily(database: Database, input: NewFamilyAlertInput): void {
  try {
    waitUntil(
      sendAlert(database, input).catch((err: unknown) => {
        console.error(
          { familyId: input.familyId, name: err instanceof Error ? err.name : 'unknown' },
          'new family alert: failed',
        );
      }),
    );
  } catch {
    // Outside a request context waitUntil can throw; the alert is best-effort.
  }
}
