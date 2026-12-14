import { resolveTaskRoute } from '@hale/agent';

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
 * Find capture, and the listing the parent reads. Hydrogen is the fast Gemini 4
 * tier. Carbon is the strong one and is slower. Not gemini-3.8-flash, and not
 * Claude. The listing compose uses this client so it can run while capture is
 * still in flight.
 */
export const FIND_CAPTURE_MODEL = 'gemini-4-hydrogen';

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

/** Route env for the find-capture client. Always gemini-4-hydrogen, never Claude. */
export function findCaptureEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return {
    ...base,
    MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: `gemini:${FIND_CAPTURE_MODEL}`,
  };
}
