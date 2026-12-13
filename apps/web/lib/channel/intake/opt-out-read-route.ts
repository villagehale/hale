import { INTAKE_TRIAGE_MODEL } from './intake-triage-route';

/**
 * The opt-out reader. Haiku 5.5 is the skill's lane id and is not the model
 * this client calls. Gemini 4 Hydrogen on `background_classify_extract` thinks
 * at low.
 */
export const OPT_OUT_READ_MODEL = INTAKE_TRIAGE_MODEL;

/**
 * Route env for the opt-out reader (stage `inbound_screen`).
 *
 * Always pins this client to {@link OPT_OUT_READ_MODEL}. Other `inbound_screen`
 * callers keep their own route. A missing Gemini key fails the call by name.
 */
export function optOutReadEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return {
    ...base,
    MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: `gemini:${OPT_OUT_READ_MODEL}`,
  };
}
