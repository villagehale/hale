import { type BEDROCK_MODELS, resolveTaskRoute } from '@hale/agent';

/**
 * The Preview background default. It aborts on a fresh parent's first text
 * (FriendAttemptTimeout, then first_touch_unsent). Intake triage does not call it.
 */
const RETIRED_INTAKE_GEMINI_MODEL = 'gemini-3.8-flash';

/**
 * Fast GCP Gemini for the intake client. The Gemini provider keeps
 * thinkingLevel at low for this model on background_classify_extract.
 */
export const INTAKE_TRIAGE_MODEL = 'gemini-4-hydrogen';

/**
 * Route env for the intake triage client (stage `triage`).
 *
 * A Gemini route that would call {@link RETIRED_INTAKE_GEMINI_MODEL} — the
 * Preview default, an unset Gemini model id, or an explicit pin — moves to
 * {@link INTAKE_TRIAGE_MODEL}. Bedrock and any other provider stay as configured.
 */
export function intakeTriageEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  let provider: string;
  let model: string | null;
  try {
    const route = resolveTaskRoute('background_classify_extract', base, 'runtime');
    provider = route.provider;
    model = route.model;
  } catch {
    return base;
  }
  if (provider !== 'gemini') return base;
  const resolved = model ?? RETIRED_INTAKE_GEMINI_MODEL;
  if (resolved !== RETIRED_INTAKE_GEMINI_MODEL) return base;
  return {
    ...base,
    MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: `gemini:${INTAKE_TRIAGE_MODEL}`,
  };
}

/**
 * Bedrock model for the intake friend composer when Gemini returns a cap
 * error (HTTP 429, RESOURCE_EXHAUSTED). Opus does not finish in the time the
 * turn has left, and Bedrock rejects Claude 5.5. Haiku 4.5 is the fast model
 * this account can invoke. The shared triage client keeps its own failover.
 */
const INTAKE_FRIEND_BEDROCK_MODEL = 'claude-haiku-4-5' satisfies keyof typeof BEDROCK_MODELS;

/**
 * Route env for the friend composer only. A Gemini primary fails a 429 over
 * to {@link INTAKE_FRIEND_BEDROCK_MODEL} inside the same call, so the short
 * retry spends the leftover turn budget on a reply. A non-Gemini primary is
 * left alone. This does not set `process.env`.
 */
export function intakeFriendRouteEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env = intakeTriageEnv(base);
  let provider: string;
  try {
    provider = resolveTaskRoute('background_classify_extract', env, 'runtime').provider;
  } catch {
    return env;
  }
  if (provider !== 'gemini') return env;
  return {
    ...env,
    MODEL_FALLBACK_BACKGROUND_CLASSIFY_EXTRACT: `bedrock:${INTAKE_FRIEND_BEDROCK_MODEL}`,
  };
}
